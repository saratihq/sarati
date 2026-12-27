import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { SignJWT } from 'jose';

import { ShutdownDeadline } from '../common/shutdown-deadline';
import {
  runApplyOps,
  runAskUser,
  runConnectionsStatus,
  runListVariables,
  runGetActionSchema,
  runListRuns,
  runNoteAssumption,
  runOfferSave,
  runPostBrief,
  runFillParams,
  runNeedConnection,
  runFindTrigger,
  runReadRun,
  runRunDraft,
  runTestStep,
  type ToolContext,
} from './agent-tools';
import {
  ComposerAuthGuard,
  callerSubOf,
  callerTokenOf,
  LOCAL_ISSUER,
  MOCK_USER_KEY,
} from './composer-auth.guard';
import { PlatformKeysClient } from '../config/platform-keys.client';
import { NO_SDK_HOME } from '../testing/transcripts';
import { ComposerService, QUERY_FN, type QueryFn } from './composer.service';
import { EventChannel } from './event-channel';
import { PendingAnswers } from './pending-answers';
import type { AttachEvent, ComposeOp, ComposerEvent, SequencedComposerEvent, WorkflowIr } from './protocol';
import { emitToSession, SessionStore, type ComposerSession } from './sessions';
import { SDK_HOME } from './sdk-home';
import { ThreadStore, type ThreadRecord } from './thread-store';
import { WorkflowServiceClient } from './workflow-client';

/**
 * The mapping is the risky part: SDK messages + tool-side emissions → the
 * sequenced protocol the canvas consumes, plus the attach/replay path and
 * the caller-auth guard. The SDK itself is scripted; the live loop is
 * exercised by the proof script (see README).
 */

const ENV = {
  environment: 'test',
  port: 8010,
  corsOriginList: ['http://localhost:3100'],
  workflowServiceUrl: 'http://localhost:8001',
  workflowServiceApiKey: 'ork_test',
  composerModel: 'claude-opus-4-8',
  paramModel: null,
  mockAuth: false,
  serviceSharedSecret: null as string | null,
};

function scriptedQuery(messages: Array<Record<string, unknown>>, thenThrow?: Error): QueryFn {
  const fn = (): AsyncGenerator<Record<string, unknown>> & { close: () => void } => {
    const gen = (async function* () {
      await Promise.resolve();
      for (const m of messages) yield m;
      if (thenThrow) throw thenThrow;
    })() as AsyncGenerator<Record<string, unknown>> & { close: () => void };
    gen.close = () => undefined;
    return gen;
  };
  return fn as unknown as QueryFn;
}

async function collect(events: AsyncGenerator<AttachEvent>): Promise<AttachEvent[]> {
  const out: AttachEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

async function makeService(
  queryFn: QueryFn,
  client: Partial<WorkflowServiceClient> = {},
  threads: ThreadStore = new ThreadStore(null, NO_SDK_HOME, new ShutdownDeadline()), // default: persistence off — the memory-only baseline
): Promise<{ service: ComposerService; sessions: SessionStore; answers: PendingAnswers }> {
  const moduleRef = await Test.createTestingModule({
    providers: [
      ComposerService,
      SessionStore,
      ShutdownDeadline,
      PendingAnswers,
      { provide: ConfigService, useValue: { get: () => ENV } },
      { provide: WorkflowServiceClient, useValue: client },
      { provide: ThreadStore, useValue: threads },
      { provide: QUERY_FN, useValue: queryFn },
      { provide: SDK_HOME, useValue: '/the-agents-own/composer' },
      // The key comes from workflow-service's store now, not this process's env.
      {
        provide: PlatformKeysClient,
        useValue: {
          readAnthropicKey: () =>
            Promise.resolve({ key: 'sk-test', rateLimited: false, callerRefused: false }),
        },
      },
    ],
  }).compile();
  return {
    service: moduleRef.get(ComposerService),
    sessions: moduleRef.get(SessionStore),
    answers: moduleRef.get(PendingAnswers),
  };
}

/** A scripted ThreadStore double — enabled, with every DB call observable. */
function fakeThreads(thread: Partial<ThreadRecord> = {}): ThreadStore & {
  find: jest.Mock;
  resolve: jest.Mock;
  append: jest.Mock;
  recordSdkSession: jest.Mock;
  rekey: jest.Mock;
  loadEvents: jest.Mock;
  transcriptExists: jest.Mock;
} {
  const record: ThreadRecord = {
    id: 'thread-1',
    userKey: 'user_1',
    workflowId: null,
    sdkSessionId: null,
    lastSeq: 0,
    ...thread,
  };
  // As the database has it: a row is there once somebody wrote.
  let made = record.lastSeq > 0 || record.sdkSessionId !== null;
  return {
    enabled: true,
    find: jest.fn(() => Promise.resolve(made ? record : null)),
    resolve: jest.fn(() => {
      made = true;
      return Promise.resolve(record);
    }),
    append: jest.fn(),
    recordSdkSession: jest.fn(),
    rekey: jest.fn().mockResolvedValue(true),
    loadEvents: jest.fn().mockResolvedValue([]),
    transcriptExists: jest.fn().mockReturnValue(false),
  } as unknown as ThreadStore & {
    find: jest.Mock;
    resolve: jest.Mock;
    append: jest.Mock;
    recordSdkSession: jest.Mock;
    rekey: jest.Mock;
    loadEvents: jest.Mock;
    transcriptExists: jest.Mock;
  };
}

const sessionIdOf = (events: AttachEvent[]): string => (events[0]!.data as { session_id: string }).session_id;
const never = new AbortController().signal;
const NO_CALLER = { token: null };
/** The caller `makeCtx`'s session runs its tool calls as. */
const SESSION_CALLER = { token: 'caller-jwt', orgId: null, address: null };

/** A full session + emit-capturing ToolContext for direct handler tests. */
function makeCtx(
  client: Partial<WorkflowServiceClient> = {},
  draftNodes: Array<Record<string, unknown>> = [],
): {
  context: ToolContext;
  emitted: ComposerEvent[];
  answers: PendingAnswers;
  session: ComposerSession;
} {
  const session: ComposerSession = {
    id: crypto.randomUUID(),
    sdkSessionId: null,
    workflowId: null,
    draftId: null,
    threadId: null,
    userKey: null,
    callerOrgId: null,
    persist: null,
    draftIr: { nodes: draftNodes, edges: [] },
    turnBaseIr: null,
    turnKnown: null,
    canvasBranch: null,
    draftSteps: null,
    busy: true,
    lastUsedAt: Date.now(),
    seq: 0,
    buffer: [],
    subscribers: new Set(),
    callerToken: 'caller-jwt',
    callerAddress: null,
    ownerSub: null,
    turnAbort: null,
    orphanTimer: null,
    snapshot: {
      brief: null,
      questions: new Map(),
      assumptions: [],
      stepResults: new Map(),
      connectionNeeds: new Map(),
      offerPending: false,
    },
    fixAttempts: new Map(),
    wrongFills: new Map(),
    lastFailedNodeId: null,
  };
  const emitted: ComposerEvent[] = [];
  const answers = new PendingAnswers();
  const context: ToolContext = {
    session,
    answers,
    client: client as WorkflowServiceClient,
    emit: (event) => {
      emitted.push(event);
      emitToSession(session, event);
    },
    paramCompleter: null,
  };
  return { context, emitted, answers, session };
}

describe('ComposerService.stream', () => {
  it('maps a scripted SDK turn to session → sequenced assistant_text deltas → done', async () => {
    const { service } = await makeService(
      scriptedQuery([
        { type: 'system', subtype: 'init', session_id: 'sdk-123' },
        {
          type: 'stream_event',
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello ' } },
        },
        {
          type: 'stream_event',
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'there' } },
        },
        { type: 'result', subtype: 'success', num_turns: 2, total_cost_usd: 0.01 },
      ]),
    );

    const events = await collect(service.stream({ message: 'build it' }, never, { token: 'jwt-1' }));
    expect(events[0]!.event).toBe('session');
    expect(events.slice(1, 3).map((e) => ({ event: e.event, data: e.data }))).toEqual([
      { event: 'assistant_text', data: { text: 'Hello ' } },
      { event: 'assistant_text', data: { text: 'there' } },
    ]);
    // Sequenced, strictly increasing (the replay key).
    const seqs = events.slice(1).map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    const done = events.at(-1)!;
    expect(done.event).toBe('done');
    expect((done.data as { num_turns?: number }).num_turns).toBe(2);
  });

  it('inserts a paragraph break between text blocks, but not before the first', async () => {
    const { service } = await makeService(
      scriptedQuery([
        { type: 'system', subtype: 'init', session_id: 's' },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        },
        {
          type: 'stream_event',
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'First.' } },
        },
        {
          type: 'stream_event',
          event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
        },
        {
          type: 'stream_event',
          event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Second.' } },
        },
        { type: 'result', subtype: 'success' },
      ]),
    );
    const events = await collect(service.stream({ message: 'x' }, never, NO_CALLER));
    const texts = events.filter((e) => e.event === 'assistant_text').map((e) => e.data.text);
    expect(texts).toEqual(['First.', '\n\n', 'Second.']);
  });

  it('captures the SDK session id, resumes with it, and passes a minimal subprocess env', async () => {
    const seenOptions: Array<Record<string, unknown>> = [];
    const base = scriptedQuery([
      { type: 'system', subtype: 'init', session_id: 'sdk-abc' },
      { type: 'result', subtype: 'success' },
    ]);
    const spying: QueryFn = ((args: { options?: Record<string, unknown> }) => {
      seenOptions.push(args.options ?? {});
      return (base as unknown as (a: unknown) => unknown)(args);
    }) as unknown as QueryFn;

    const { service } = await makeService(spying);
    const first = await collect(service.stream({ message: 'one' }, never, NO_CALLER));
    const sessionId = (first[0]!.data as { session_id: string }).session_id;
    await collect(service.stream({ message: 'two', session_id: sessionId }, never, NO_CALLER));

    expect(seenOptions[0]!.resume).toBeUndefined();
    expect(seenOptions[1]!.resume).toBe('sdk-abc');
    expect(seenOptions[0]!.tools).toEqual([]);
    expect(seenOptions[0]!.allowedTools).toEqual([
      'mcp__composer__search_catalog',
      'mcp__composer__read_workflow',
      'mcp__composer__get_action_schema',
      'mcp__composer__apply_ops',
      'mcp__composer__post_brief',
      'mcp__composer__ask_user',
      'mcp__composer__note_assumption',
      'mcp__composer__test_step',
      'mcp__composer__get_samples',
      'mcp__composer__run_draft',
      'mcp__composer__read_run',
      'mcp__composer__list_runs',
      'mcp__composer__connections_status',
      'mcp__composer__list_variables',
      'mcp__composer__offer_save',
      'mcp__composer__find_trigger',
      'mcp__composer__need_connection',
      'mcp__composer__fill_params',
    ]);
    const subprocessEnv = seenOptions[0]!.env as Record<string, string | undefined>;
    expect(Object.keys(subprocessEnv).sort()).toEqual([
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_BASE_URL',
      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
      'CLAUDE_CONFIG_DIR',
      'HOME',
      'MCP_TIMEOUT',
      'MCP_TOOL_TIMEOUT',
      'PATH',
      'TMPDIR',
    ]);
    expect(subprocessEnv.ANTHROPIC_API_KEY).toBe('sk-test');
    expect(subprocessEnv.CLAUDE_CONFIG_DIR).toBe('/the-agents-own/composer');
    expect(seenOptions[0]!.settingSources).toEqual([]);
  });

  it('runs the SDK with its usage and error reporting off, so the composer sends Anthropic nothing but the turn', async () => {
    const seenOptions: Array<Record<string, unknown>> = [];
    const base = scriptedQuery([{ type: 'result', subtype: 'success' }]);
    const spying: QueryFn = ((args: { options?: Record<string, unknown> }) => {
      seenOptions.push(args.options ?? {});
      return (base as unknown as (a: unknown) => unknown)(args);
    }) as unknown as QueryFn;

    const { service } = await makeService(spying);
    await collect(service.stream({ message: 'one' }, never, NO_CALLER));

    const subprocessEnv = seenOptions[0]!.env as Record<string, string | undefined>;
    expect(subprocessEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
  });

  it('stores the freshest caller token on the session (tool calls run AS the user)', async () => {
    const { service, sessions, answers } = await makeService(
      scriptedQuery([{ type: 'result', subtype: 'success' }]),
    );
    const first = await collect(service.stream({ message: 'a' }, never, { token: 'jwt-old' }));
    const id = (first[0]!.data as { session_id: string }).session_id;
    expect(sessions.get(id)!.callerToken).toBe('jwt-old');
    await collect(service.stream({ message: 'b', session_id: id }, never, { token: 'jwt-new' }));
    expect(sessions.get(id)!.callerToken).toBe('jwt-new');
    // An accepted answer refreshes it too (long pauses outlive access tokens); one nobody asked for does not.
    expect(service.answerQuestion(id, crypto.randomUUID(), 'x', { token: 'jwt-stray' })).toBe(false);
    expect(sessions.get(id)!.callerToken).toBe('jwt-new');
    const { questionId, outcome } = answers.create(id, 1000);
    expect(service.answerQuestion(id, questionId, 'x', { token: 'jwt-answer' })).toBe(true);
    await outcome;
    expect(sessions.get(id)!.callerToken).toBe('jwt-answer');
  });

  it('a throwing SDK stream yields error + done, and the session is reusable after', async () => {
    const failing: QueryFn = (() => {
      const gen = (async function* () {
        await Promise.resolve();
        yield { type: 'system', subtype: 'init', session_id: 's' };
        throw new Error('subprocess died');
      })() as unknown as AsyncGenerator<Record<string, unknown>> & { close: () => void };
      gen.close = () => undefined;
      return gen;
    }) as unknown as QueryFn;

    const { service, sessions } = await makeService(failing);
    const events = await collect(service.stream({ message: 'x' }, never, NO_CALLER));
    expect(events.map((e) => e.event)).toEqual(['session', 'error', 'done']);
    const sessionId = (events[0]!.data as { session_id: string }).session_id;
    expect(sessions.get(sessionId)!.busy).toBe(false);
  });

  // The order the SDK delivers a rejected key in, captured live: the refusal, an error result, then a throw.
  it('a key Anthropic rejects is reported once, with where to replace it', async () => {
    const refused = 'Invalid API key · Fix external API key';
    const { service } = await makeService(
      scriptedQuery(
        [
          { type: 'system', subtype: 'init', session_id: 's' },
          {
            type: 'assistant',
            error: 'authentication_failed',
            message: { content: [{ type: 'text', text: refused }] },
          },
          { type: 'result', subtype: 'success', is_error: true, result: refused },
        ],
        new Error(`Claude Code returned an error result: ${refused}`),
      ),
    );

    const events = await collect(service.stream({ message: 'x' }, never, NO_CALLER));
    expect(events.map((e) => e.event)).toEqual(['session', 'error', 'done']);
    expect((events[1]!.data as { message: string }).message).toMatch(
      /Anthropic rejected the API key.*under Provider keys in Settings/,
    );
  });

  it('a refusal with no result still ends the turn with its reason', async () => {
    const { service } = await makeService(
      scriptedQuery(
        [
          { type: 'system', subtype: 'init', session_id: 's' },
          { type: 'assistant', error: 'rate_limit', message: { content: [] } },
        ],
        new Error('subprocess died'),
      ),
    );

    const events = await collect(service.stream({ message: 'x' }, never, NO_CALLER));
    expect(events.map((e) => e.event)).toEqual(['session', 'error', 'done']);
    expect((events[1]!.data as { message: string }).message).toMatch(/rate-limiting/);
  });

  it('rejects an unknown session and a busy session with error events', async () => {
    const { service, sessions } = await makeService(scriptedQuery([{ type: 'result', subtype: 'success' }]));
    const unknown = await collect(
      service.stream({ message: 'x', session_id: crypto.randomUUID() }, never, NO_CALLER),
    );
    expect(unknown[0]!.event).toBe('error');

    const s = sessions.create(null, null);
    s.busy = true;
    const busy = await collect(service.stream({ message: 'x', session_id: s.id }, never, NO_CALLER));
    expect(busy[0]!.event).toBe('error');
  });

  it('refreshes the session draft from the message ir (user edits between turns win)', async () => {
    const { service, sessions } = await makeService(scriptedQuery([{ type: 'result', subtype: 'success' }]));
    const first = await collect(
      service.stream({ message: 'a', ir: { nodes: [], edges: [] } }, never, NO_CALLER),
    );
    const id = (first[0]!.data as { session_id: string }).session_id;
    const edited = { nodes: [{ id: 'n1' }], edges: [] };
    await collect(service.stream({ message: 'b', session_id: id, ir: edited }, never, NO_CALLER));
    expect(sessions.get(id)!.draftIr).toEqual(edited);
  });
});

describe('ComposerService on any canvas', () => {
  const promptOf = (query: jest.Mock): string => (query.mock.calls.at(-1)![0] as { prompt: string }).prompt;

  it("tells the agent a branch canvas's saves change nothing that runs, and says nothing of the kind on main", async () => {
    const query = jest.fn(scriptedQuery([{ type: 'result', subtype: 'success' }]));
    const { service } = await makeService(query);
    const ir = { nodes: [{ id: 'trigger' }], edges: [] };

    await collect(service.stream({ message: 'tweak it', ir, branch: 'lane' }, never, NO_CALLER));
    expect(promptOf(query)).toContain(
      '<canvas_branch>lane — not main: its versions reach what runs only through a merge into main and a publish, or a promotion.</canvas_branch>',
    );

    await collect(service.stream({ message: 'tweak it', ir, branch: 'main' }, never, NO_CALLER));
    expect(promptOf(query)).not.toContain('<canvas_branch>');
  });

  it("works from the canvas it is sent, and never reads main's version in its place", async () => {
    const readWorkflow = jest.fn();
    const query = jest.fn(scriptedQuery([{ type: 'result', subtype: 'success' }]));
    const { service } = await makeService(query, { readWorkflow });

    await collect(service.stream({ message: 'hello', workflow_id: 'wf-1' }, never, NO_CALLER));

    expect(readWorkflow).not.toHaveBeenCalled();
    expect(promptOf(query)).toContain('<canvas_state>empty — no steps yet</canvas_state>');
  });
});

describe('the canvas note: steps of the last draft that are not on the canvas now', () => {
  const promptOf = (query: jest.Mock): string => (query.mock.calls.at(-1)![0] as { prompt: string }).prompt;
  const node = (id: string, name: string, nodeType: string): Record<string, unknown> => ({
    id,
    name,
    node_type: nodeType,
    parameters: {},
  });
  const trigger = node('trigger', 'Trigger', 'orchestr:trigger');
  const digest = node('build_digest', 'Build the digest', 'orchestr:code');
  const report = node('send_report', 'Email me the report', 'gmail.send_email');
  const canvas = (...nodes: Array<Record<string, unknown>>): Record<string, unknown> => ({
    nodes,
    edges: [],
  });
  const REPORT_GONE =
    '<canvas_changes>Not on the canvas now: "Email me the report" (send_report).</canvas_changes>';

  // The build turn on the compose page: a message on [trigger], then the composer's batch adding the digest and the report.
  async function built(threads?: ThreadStore): Promise<{
    query: jest.Mock;
    service: ComposerService;
    id: string;
  }> {
    const query = jest.fn(scriptedQuery([{ type: 'result', subtype: 'success' }]));
    const { service, sessions } = await makeService(query, {}, threads);
    const first = await collect(
      service.stream(
        { message: 'Email me a daily digest', ir: canvas(trigger), branch: 'main' },
        never,
        NO_CALLER,
        'user_1',
      ),
    );
    const id = sessionIdOf(first);
    emitToSession(sessions.get(id)!, {
      event: 'op_applied',
      data: { ops: [], ir: canvas(trigger, digest, report) },
    });
    return { query, service, id };
  }

  const say = (
    service: ComposerService,
    message: string,
    ir: Record<string, unknown>,
    branch: string,
    extra: { session_id?: string; workflow_id?: string } = {},
  ): Promise<AttachEvent[]> =>
    collect(service.stream({ message, ir, branch, ...extra }, never, NO_CALLER, 'user_1'));

  it('names a step of its last draft the canvas lacks, on the same branch, and only once', async () => {
    const { query, service, id } = await built();

    await say(service, 'Created it.', canvas(trigger, digest), 'main', {
      session_id: id,
      workflow_id: 'wf-1',
    });
    expect(promptOf(query)).toContain(REPORT_GONE);

    await say(service, 'Add a filter', canvas(trigger, digest), 'main', { session_id: id });
    expect(promptOf(query)).not.toContain('<canvas_changes>');
  });

  it('names it after the header Save too: the editor rejoins the scratch session and messages from main', async () => {
    const { query, service, id } = await built();
    await collect(service.attach({ sessionId: id, workflowId: 'wf-1', lastSeq: 0 }, never, 'user_1'));

    await say(service, 'Add a filter', canvas(trigger, digest), 'main', {
      session_id: id,
      workflow_id: 'wf-1',
    });
    expect(promptOf(query)).toContain(REPORT_GONE);
  });

  it('a message with no session id takes the session already live on its thread', async () => {
    const { query, service, id } = await built(fakeThreads());

    const events = await say(service, 'Add a filter', canvas(trigger, digest), 'main');
    expect(sessionIdOf(events)).toBe(id);
    expect(promptOf(query)).toContain(REPORT_GONE);
  });

  it('says nothing when the canvas holds every step of its last draft', async () => {
    const { query, service, id } = await built();
    await say(service, 'Looks good', canvas(trigger, digest, report), 'main', { session_id: id });
    expect(promptOf(query)).not.toContain('<canvas_changes>');
  });

  it('says nothing on a branch switch, then judges that branch by its own last canvas', async () => {
    const { query, service, id } = await built();

    await say(service, 'Tweak it', canvas(trigger, digest), 'older', { session_id: id });
    expect(promptOf(query)).not.toContain('<canvas_changes>');

    await say(service, 'And now?', canvas(trigger), 'older', { session_id: id });
    expect(promptOf(query)).toContain(
      '<canvas_changes>Not on the canvas now: "Build the digest" (build_digest).</canvas_changes>',
    );
  });

  describe('in a session rebuilt from the durable log', () => {
    // What a live service wrote to its thread, through JSON as the database stores it.
    const writtenTo = (threads: ReturnType<typeof fakeThreads>): SequencedComposerEvent[] =>
      JSON.parse(
        JSON.stringify(threads.append.mock.calls.map((call) => call[1] as SequencedComposerEvent)),
      ) as SequencedComposerEvent[];

    // A restart: a fresh service whose session is rebuilt from the thread's log.
    async function restarted(
      log: SequencedComposerEvent[],
    ): Promise<{ query: jest.Mock; service: ComposerService }> {
      const threads = fakeThreads({ id: 'thread-1', workflowId: 'wf-1', lastSeq: log.at(-1)!.seq });
      threads.loadEvents.mockResolvedValue(log);
      const query = jest.fn(scriptedQuery([{ type: 'result', subtype: 'success' }]));
      const { service } = await makeService(query, {}, threads);
      await collect(service.attach({ workflowId: 'wf-1', lastSeq: 0 }, never, 'user_1'));
      return { query, service };
    }
    const sessionIdAfter = async (service: ComposerService): Promise<string> =>
      sessionIdOf(await collect(service.attach({ workflowId: 'wf-1', lastSeq: 0 }, never, 'user_1')));

    it('records the branch and the steps of the canvas each message carried', async () => {
      const threads = fakeThreads();
      await built(threads);
      expect(writtenTo(threads)[0]).toMatchObject({
        event: 'user_message',
        data: {
          text: 'Email me a daily digest',
          branch: 'main',
          steps: [{ id: 'trigger', name: 'Trigger' }],
        },
      });
    });

    it('names a step the canvas lacks, as the live session would have', async () => {
      const threads = fakeThreads();
      await built(threads);

      const { query, service } = await restarted(writtenTo(threads));
      await say(service, 'Created it.', canvas(trigger, digest), 'main', {
        session_id: await sessionIdAfter(service),
      });
      expect(promptOf(query)).toContain(REPORT_GONE);
    });

    it('never names it again once a message showed the canvas without it', async () => {
      const threads = fakeThreads();
      const { service, id } = await built(threads);
      await say(service, 'Created it.', canvas(trigger, digest), 'main', {
        session_id: id,
        workflow_id: 'wf-1',
      });

      const after = await restarted(writtenTo(threads));
      await say(after.service, 'Add a filter', canvas(trigger, digest), 'main', {
        session_id: await sessionIdAfter(after.service),
      });
      expect(promptOf(after.query)).not.toContain('<canvas_changes>');
    });

    it('says nothing when the canvas is now another branch', async () => {
      const threads = fakeThreads();
      await built(threads);

      const { query, service } = await restarted(writtenTo(threads));
      await say(service, 'Tweak it', canvas(trigger, digest), 'older', {
        session_id: await sessionIdAfter(service),
      });
      expect(promptOf(query)).not.toContain('<canvas_changes>');
    });

    it('says nothing on a thread recorded before messages carried their branch', async () => {
      const { query, service } = await restarted([
        { event: 'user_message', data: { text: 'Email me a daily digest' }, seq: 1 },
        { event: 'op_applied', data: { ops: [], ir: canvas(trigger, digest, report) }, seq: 2 },
      ]);
      await say(service, 'Created it.', canvas(trigger, digest), 'main', {
        session_id: await sessionIdAfter(service),
      });
      expect(promptOf(query)).not.toContain('<canvas_changes>');
    });
  });
});

describe('ComposerService.attach (refresh replay)', () => {
  it('gap-free lastSeq → tail replay; fresh attach (lastSeq 0) → ONE snapshot instead', async () => {
    const { service, sessions } = await makeService(scriptedQuery([]));
    const session = sessions.create(null, null);
    emitToSession(session, { event: 'assistant_text', data: { text: 'one' } }); // seq 1
    emitToSession(session, {
      event: 'brief',
      data: { name: 'n', goal: 'g', trigger: 't', steps: ['s'], needs: [] },
    }); // 2
    emitToSession(session, { event: 'done', data: { session_id: session.id, duration_ms: 1 } }); // 3

    // Fresh page: state snapshot, not history.
    const fresh = await collect(service.attach({ sessionId: session.id, lastSeq: 0 }, never));
    expect(fresh.map((e) => e.event)).toEqual(['session', 'snapshot', 'replayed']);
    const snap = fresh[1]!.data as { brief: { goal: string } | null; busy: boolean };
    expect(snap.brief?.goal).toBe('g');
    expect(snap.busy).toBe(false);

    // Brief blip with a still-buffered seq: just the missed tail.
    const partial = await collect(service.attach({ sessionId: session.id, lastSeq: 2 }, never));
    expect(partial.map((e) => e.event)).toEqual(['session', 'done', 'replayed']);
    expect(partial[1]!.seq).toBe(3);
  });

  it('the ring buffer rolling past lastSeq forces the snapshot path (long sessions reattach correctly)', async () => {
    const { service, sessions } = await makeService(scriptedQuery([]));
    const session = sessions.create(null, null);
    // Simulate a rolled buffer: events 1..3 fell off, only seq 4+ remain.
    emitToSession(session, { event: 'assistant_text', data: { text: 'old' } });
    emitToSession(session, {
      event: 'question',
      data: { question_id: 'q9', question: 'Which?', options: ['a', 'b'] },
    });
    session.buffer.splice(0, 1); // seq 1 gone
    emitToSession(session, { event: 'done', data: { session_id: session.id, duration_ms: 1 } });

    const events = await collect(service.attach({ sessionId: session.id, lastSeq: 1 }, never)); // lastSeq 1 < oldest buffered - 1? oldest=2 → gapFree… use 0-style gap
    // lastSeq 1 with oldest buffered seq 2 is still gap-free; force the gap:
    session.buffer.splice(0, 1); // seq 2 gone too — only seq 3 remains
    const gapped = await collect(service.attach({ sessionId: session.id, lastSeq: 1 }, never));
    expect(gapped.map((e) => e.event)).toEqual(['session', 'snapshot', 'replayed']);
    const snap = gapped[1]!.data as { questions: Array<{ question_id: string }> };
    expect(snap.questions.map((q) => q.question_id)).toContain('q9');
    void events;
  });

  it('continues a LIVE turn after replay (unanswered question chips re-render, then resolve)', async () => {
    const { service, sessions } = await makeService(scriptedQuery([]));
    const session = sessions.create(null, null);
    session.busy = true; // a paused turn is live server-side
    emitToSession(session, {
      event: 'question',
      data: { question_id: 'q1', question: 'Which channel?', options: ['#a', '#b'] },
    });

    const received: AttachEvent[] = [];
    const consumer = (async () => {
      for await (const e of service.attach({ sessionId: session.id, lastSeq: 0 }, never)) {
        received.push(e);
        if (e.event === 'done') break;
      }
    })();
    await new Promise((r) => setTimeout(r, 20));
    // The snapshot carries the pending question; the live turn then continues.
    emitToSession(session, { event: 'question_resolved', data: { question_id: 'q1', answer: '#a' } });
    emitToSession(session, { event: 'done', data: { session_id: session.id, duration_ms: 1 } });
    await consumer;

    expect(received.map((e) => e.event)).toEqual([
      'session',
      'snapshot',
      'replayed',
      'question_resolved',
      'done',
    ]);
    const snap = received[1]!.data as { questions: Array<{ question_id: string; answer?: string }> };
    expect(snap.questions[0]).toMatchObject({ question_id: 'q1' });
    expect(snap.questions[0]!.answer).toBeUndefined();
  });

  it('joining a running turn names the canvas that turn started from; a finished turn names none', async () => {
    let finish = (): void => undefined;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const query = (() => {
      const gen = (async function* () {
        await held;
        yield { type: 'result', subtype: 'success' };
      })() as AsyncGenerator<Record<string, unknown>> & { close: () => void };
      gen.close = () => undefined;
      return gen;
    }) as unknown as QueryFn;
    const { service } = await makeService(query);
    const started = { nodes: [{ id: 'trigger', name: 'Trigger' }], edges: [] };
    const turn = service.stream({ message: 'Add a summary', ir: started, branch: 'main' }, never, NO_CALLER);
    const id = ((await turn.next()).value as { data: { session_id: string } }).data.session_id;
    const rest = collect(turn);
    await new Promise((r) => setTimeout(r, 10));

    const joined: AttachEvent[] = [];
    for await (const e of service.attach({ sessionId: id, lastSeq: 0 }, never)) {
      joined.push(e);
      if (e.event === 'replayed') finish();
    }
    await rest;
    expect(joined.find((e) => e.event === 'replayed')!.data).toEqual({ turn_base: started });
    expect(joined.at(-1)!.event).toBe('done');

    const after = await collect(service.attach({ sessionId: id, lastSeq: 0 }, never));
    expect(after.at(-1)).toMatchObject({ event: 'replayed', data: {} });
  });

  it('an attach to an unknown session errors', async () => {
    const { service } = await makeService(scriptedQuery([]));
    const unknown = await collect(service.attach({ sessionId: crypto.randomUUID(), lastSeq: 0 }, never));
    expect(unknown).toEqual([expect.objectContaining({ event: 'error', seq: 0 })]);
  });
});

describe('one answer open in several tabs', () => {
  const tick = () => new Promise((r) => setTimeout(r, 20));
  const words = (text: string) => ({
    type: 'stream_event',
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  });

  /** A turn that says `one`, waits for `go()`, says `two` and ends. */
  async function twoWordTurn() {
    let go: () => void = () => undefined;
    const held = new Promise<void>((r) => (go = r));
    const query = (() => {
      const turn = (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'sdk-tabs' };
        yield words('one');
        await held;
        yield words('two');
        yield { type: 'result', subtype: 'success' };
      })();
      return Object.assign(turn, { close: () => undefined });
    }) as unknown as QueryFn;
    const { service, sessions } = await makeService(query);
    const session = sessions.create(null, null);
    const tab = (events: AsyncGenerator<AttachEvent>) => {
      const seen: AttachEvent[] = [];
      const over = (async () => {
        for await (const event of events) seen.push(event);
      })();
      const said = () => seen.flatMap((e) => (e.event === 'assistant_text' ? [e.data.text] : []));
      return { seen, over, said };
    };
    const send = (gone = never) =>
      tab(service.stream({ message: 'hi', session_id: session.id }, gone, NO_CALLER));
    const open = (gone = never, lastSeq = 1) => tab(service.attach({ sessionId: session.id, lastSeq }, gone));
    return { service, session, go, send, open, tab };
  }

  it.each([1, 3])('all %i tabs hear each event once, to the end, and leave nothing behind', async (count) => {
    const { session, go, send, open } = await twoWordTurn();
    const tabs = [send()];
    await tick();
    while (tabs.length < count) {
      tabs.push(open());
      await tick();
    }
    go();
    await Promise.all(tabs.map((tab) => tab.over));

    for (const tab of tabs) {
      expect(tab.said()).toEqual(['one', 'two']);
      expect(tab.seen.at(-1)!.event).toBe('done');
    }
    expect(session.subscribers.size).toBe(0);
    expect(session.orphanTimer).toBeNull();
  });

  it('a tab that closes takes neither the answer from the other nor starts the wait for a reader; the last one does', async () => {
    const { session, go, send, open } = await twoWordTurn();
    const [first, second] = [new AbortController(), new AbortController()];
    send(first.signal);
    await tick();
    const other = open(second.signal);
    await tick();
    first.abort();
    await tick();
    expect(session.orphanTimer).toBeNull();
    expect(session.subscribers.size).toBe(1);

    second.abort();
    await tick();
    expect(session.orphanTimer).not.toBeNull();
    const back = open(never, other.seen.at(-1)!.seq);
    await tick();
    expect(session.orphanTimer).toBeNull();
    go();
    await back.over;
    expect(back.said()).toEqual(['two']);
    expect(back.seen.at(-1)!.event).toBe('done');
  });

  it('a reader that was gone before it joined counts as none', async () => {
    const { session, go, send } = await twoWordTurn();
    const { over } = send(AbortSignal.abort());
    await tick();
    expect(session.subscribers.size).toBe(0);
    expect(session.orphanTimer).not.toBeNull();
    go();
    await over;
  });

  it('a tab still reading the history as another sends hears the message too, and its sender does not', async () => {
    const { service, session, go, send, tab } = await twoWordTurn();
    const history = service.attach({ sessionId: session.id, lastSeq: 0 }, never);
    expect([(await history.next()).value, (await history.next()).value]).toMatchObject([
      { event: 'session' },
      { event: 'snapshot' },
    ]);
    const sender = send();
    await tick();
    const reading = tab(history);
    await tick();
    go();
    await Promise.all([reading.over, sender.over]);
    expect(reading.seen.filter((e) => e.event === 'user_message')).toHaveLength(1);
    expect(reading.said()).toEqual(['one', 'two']);
    expect(sender.seen.map((e) => e.event)).not.toContain('user_message');
  });
});

describe('ComposerService orphan grace (disconnect ≠ abort)', () => {
  it('a dropped stream leaves the turn alive; a reattach receives its later events', async () => {
    let releaseTurn: () => void = () => undefined;
    const gated: QueryFn = (() => {
      const gen = (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'sdk-g' };
        await new Promise<void>((r) => {
          releaseTurn = r;
        });
        yield {
          type: 'stream_event',
          event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'late' } },
        };
        yield { type: 'result', subtype: 'success' };
      })() as unknown as AsyncGenerator<Record<string, unknown>> & { close: () => void };
      gen.close = () => undefined;
      return gen;
    }) as unknown as QueryFn;

    const { service, sessions } = await makeService(gated);
    const gone = new AbortController();
    const received: string[] = [];
    const streamDone = (async () => {
      for await (const e of service.stream({ message: 'x' }, gone.signal, NO_CALLER)) {
        received.push(e.event);
      }
    })();
    await new Promise((r) => setTimeout(r, 30));

    // The tab disconnects mid-turn…
    gone.abort();
    await new Promise((r) => setTimeout(r, 30));
    const session = [
      ...(sessions as unknown as { sessions: Map<string, ComposerSession> }).sessions.values(),
    ][0]!;
    expect(session.busy).toBe(true); // turn survives (orphan grace, not instant abort)
    expect(session.turnAbort?.signal.aborted).toBeFalsy();

    // …and a refreshed tab reattaches and receives the rest of the turn.
    const attached = collect(service.attach({ sessionId: session.id, lastSeq: 0 }, never));
    await new Promise((r) => setTimeout(r, 30));
    releaseTurn();
    const events = await attached;
    await streamDone;
    expect(events.map((e) => e.event)).toContain('assistant_text');
    expect(events.at(-1)!.event).toBe('done');
    expect(session.busy).toBe(false);
  });
});

describe('tool handlers (workflow-service wrappers)', () => {
  it('runApplyOps: landed batch updates the draft, emits op_applied, forwards the caller token', async () => {
    const ir = { nodes: [{ id: 'trigger', node_type: 'orchestr:trigger' }], edges: [] };
    const applied = ['added node "trigger" (orchestr:trigger)'];
    const applyOps = jest.fn().mockResolvedValue({
      ok: true,
      ir,
      applied,
      warnings: [],
      valueWarnings: [],
      refusals: [],
      known: { about: [] },
    });
    const { context, session, emitted } = makeCtx({ applyOps });
    const ops = [{ op: 'add_node', node: { id: 'trigger', node_type: 'orchestr:trigger' } }];

    const result = await runApplyOps(context, ops);
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      {
        type: 'text',
        text: 'Applied. Canvas now has 1 step(s): trigger (orchestr:trigger)\nadded node "trigger" (orchestr:trigger)',
      },
    ]);
    expect(session.draftIr).toBe(ir);
    expect(emitted).toEqual([{ event: 'op_applied', data: { ops, ir } }]);
    const against = { workflowId: null, known: null };
    expect(applyOps).toHaveBeenCalledWith(expect.anything(), ops, against, SESSION_CALLER);
    await runApplyOps(context, ops);
    expect(applyOps).toHaveBeenLastCalledWith(ir, ops, { ...against, known: { about: [] } }, SESSION_CALLER);
  });

  it.each([
    [false, "Saving would now warn of this, and didn't when their message came in:"],
    [
      true,
      "Saving would warn of this. The draft couldn't be checked when their message came in, so some of it may be older than your changes:",
    ],
  ])(
    'runApplyOps: what saving would warn of ends the answer (older ones among it: %s)',
    async (mayBeOlder, lead) => {
      const ir = { nodes: [], edges: [] };
      const warnings = ['Visitors get no reply', 'No step "gone" exists'];
      const applyOps = jest.fn().mockResolvedValue({
        ok: true,
        ir,
        applied: ['did it'],
        warnings,
        mayBeOlder,
        refusals: ['A circle'],
      });
      const result = await runApplyOps(makeCtx({ applyOps }).context, [{ op: 'set_meta', name: 'x' }]);
      expect(result.isError).toBeUndefined();
      expect(result.content[0]!.text.split('\n').slice(1)).toEqual([
        'did it',
        lead,
        '- Visitors get no reply',
        '- No step "gone" exists',
        "It can't be saved yet:",
        '- A circle',
      ]);
    },
  );

  /**
   * The composer hears "#social" and must store the channel ID, or the editor's picker shows the
   * stored label beside the real option and a human cannot tell them apart.
   */
  it('runApplyOps: a dropdown LABEL the agent wrote is stored as the option value', async () => {
    const applyOps = jest.fn().mockResolvedValue({
      ok: true,
      ir: { nodes: [], edges: [] },
      applied: [],
      warnings: [],
      valueWarnings: [],
      refusals: [],
    });
    const { context } = makeCtx({
      applyOps,
      getActionSchema: jest.fn().mockResolvedValue({
        type: 'slack.send_channel_message',
        parameters: { channel: { type: 'DROPDOWN' }, text: { type: 'LONG_TEXT' } },
      }),
      runAs: jest
        .fn()
        .mockResolvedValue([{ node_id: 'step', state: 'only', connection_id: 'conn-1', message: null }]),
      loadOptions: jest.fn().mockResolvedValue([{ label: '#social', value: 'C0BFN9NKRUH' }]),
    });

    const result = await runApplyOps(context, [
      {
        op: 'add_node',
        node: {
          id: 'post_story',
          node_type: 'slack.send_channel_message',
          parameters: { channel: '#social', text: 'hi' },
        },
      },
    ]);

    expect(result.isError).toBeUndefined();
    const [, sentOps] = applyOps.mock.calls[0] as [unknown, Array<Record<string, unknown>>];
    expect((sentOps[0]!.node as Record<string, unknown>).parameters).toEqual({
      channel: 'C0BFN9NKRUH',
      text: 'hi',
    });
    // The step's own account is absent, so the picker is loaded as the account a run would use.
    expect(context.client.loadOptions).toHaveBeenCalledWith(
      'slack.send_channel_message',
      'channel',
      'conn-1',
      SESSION_CALLER,
    );
    expect(context.client.runAs).toHaveBeenCalledWith(
      {
        nodes: [
          {
            id: 'step',
            name: 'step',
            node_type: 'slack.send_channel_message',
            parameters: { connectionId: undefined },
          },
        ],
        edges: [],
      },
      SESSION_CALLER,
    );
  });

  it('runApplyOps: with several accounts for the app, options load as none of them — never a guess', async () => {
    const loadOptions = jest.fn().mockResolvedValue([]);
    const { context } = makeCtx({
      applyOps: jest.fn().mockResolvedValue({
        ok: true,
        ir: { nodes: [], edges: [] },
        applied: [],
        warnings: [],
        valueWarnings: [],
        refusals: [],
      }),
      getActionSchema: jest.fn().mockResolvedValue({
        type: 'slack.send_channel_message',
        parameters: { channel: { type: 'DROPDOWN' } },
      }),
      runAs: jest
        .fn()
        .mockResolvedValue([
          { node_id: 'step', state: 'several', connection_id: null, message: 'you have 2 slack accounts' },
        ]),
      loadOptions,
    });

    await runApplyOps(context, [
      {
        op: 'add_node',
        node: { id: 'post', node_type: 'slack.send_channel_message', parameters: { channel: '#social' } },
      },
    ]);

    expect(loadOptions).toHaveBeenCalledWith('slack.send_channel_message', 'channel', null, SESSION_CALLER);
  });

  it('runApplyOps: changing one field of a step that chose an account loads its options as that account', async () => {
    const applyOps = jest.fn().mockResolvedValue({
      ok: true,
      ir: { nodes: [], edges: [] },
      applied: [],
      warnings: [],
      valueWarnings: [],
      refusals: [],
    });
    const accounts = ['conn-work', 'conn-personal'];
    const runAs = jest.fn((document: WorkflowIr) => {
      const [node] = document.nodes as Array<{ parameters: { connectionId?: unknown } }>;
      return Promise.resolve(
        node!.parameters.connectionId === 'conn-work'
          ? [{ node_id: 'step', state: 'chosen', connection_id: 'conn-work', accounts, message: null }]
          : [
              {
                node_id: 'step',
                state: 'several',
                connection_id: null,
                accounts,
                message: 'you have 2 accounts',
              },
            ],
      );
    });
    const loadOptions = jest.fn((_type: string, _prop: string, connectionId: string | null) =>
      Promise.resolve(connectionId === 'conn-work' ? [{ label: 'Backend', value: 'team-42' }] : null),
    );
    const { context } = makeCtx(
      {
        applyOps,
        runAs,
        loadOptions,
        getActionSchema: jest.fn().mockResolvedValue({
          type: 'linear.create_issue',
          parameters: { teamId: { type: 'DROPDOWN' }, title: { type: 'SHORT_TEXT' } },
        }),
      },
      [
        {
          id: 'file_issue',
          node_type: 'linear.create_issue',
          parameters: { connectionId: 'conn-work', title: 'Bug' },
        },
      ],
    );

    await runApplyOps(context, [
      { op: 'update_node', node_id: 'file_issue', parameters: { teamId: 'Backend' } },
    ]);

    expect(loadOptions).toHaveBeenCalledWith('linear.create_issue', 'teamId', 'conn-work', SESSION_CALLER);
    const [, sentOps] = applyOps.mock.calls[0] as [unknown, Array<Record<string, unknown>>];
    expect(sentOps[0]!.parameters).toEqual({ teamId: 'team-42' });
  });

  it("runApplyOps: a trigger's options load as the account it names, else the caller's first active one for its app — never as a step's", async () => {
    const applyOps = jest.fn().mockResolvedValue({
      ok: true,
      ir: { nodes: [], edges: [] },
      applied: [],
      warnings: [],
      valueWarnings: [],
      refusals: [],
    });
    const runAs = jest.fn();
    const loadOptions = jest.fn((_type: string, _prop: string, connectionId: string | null) =>
      Promise.resolve(connectionId === 'asana-work' ? [{ label: 'Marketing', value: '1201' }] : null),
    );
    const { context } = makeCtx(
      {
        applyOps,
        runAs,
        loadOptions,
        listConnections: jest.fn().mockResolvedValue([
          {
            id: 'slack-1',
            provider: 'slack',
            status: 'active',
            display_name: null,
            one_click: false,
            account: null,
          },
          {
            id: 'asana-old',
            provider: 'asana',
            status: 'expired',
            display_name: null,
            one_click: false,
            account: null,
          },
          {
            id: 'asana-work',
            provider: 'asana',
            status: 'active',
            display_name: null,
            one_click: false,
            account: null,
          },
        ]),
        getActionSchema: jest.fn().mockResolvedValue({
          type: 'asana.new_task',
          kind: 'trigger',
          parameters: { project: { type: 'DROPDOWN' } },
        }),
      },
      [{ id: 'trigger', node_type: 'orchestr:trigger', metadata: { trigger: true } }],
    );
    const retype = (parameters: Record<string, unknown>): ComposeOp[] => [
      { op: 'update_node', node_id: 'trigger', node_type: 'asana.new_task', parameters },
    ];

    await runApplyOps(context, retype({ project: 'Marketing' }));
    await runApplyOps(context, retype({ project: 'Marketing', connectionId: 'asana-named' }));

    expect(loadOptions.mock.calls.map((call) => call[2])).toEqual(['asana-work', 'asana-named']);
    expect(runAs).not.toHaveBeenCalled();
    const [, sent] = applyOps.mock.calls[0] as [unknown, Array<Record<string, unknown>>];
    expect(sent[0]!.parameters).toEqual({ project: '1201' });
  });

  it('runApplyOps: rejection → isError with detail, draft untouched, nothing emitted', async () => {
    const { context, session, emitted } = makeCtx({
      applyOps: () =>
        Promise.resolve({ ok: false as const, detail: 'ops[0] add_node "x": unknown action type "nope"' }),
    });
    const before = session.draftIr;
    const result = await runApplyOps(context, [{ op: 'add_node' }]);
    expect(result.isError).toBe(true);
    expect(session.draftIr).toBe(before);
    expect(emitted).toEqual([]);
  });

  it('runTestStep: pass and fail both drop a bead; failure text reaches the agent un-errored', async () => {
    const testStep = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, outputs: { fetch: { status: 200 } } })
      .mockResolvedValueOnce({ ok: false, detail: 'Run x failed: Invalid URL' });
    const { context, emitted } = makeCtx({ testStep }, [
      { id: 'fetch', node_type: 'http.send_request', parameters: { url: 'x' } },
    ]);

    const pass = await runTestStep(context, 'fetch', { trigger: { amount: 1 } });
    expect(pass.isError).toBeUndefined();
    expect(pass.content[0]!.text).toContain('passed');
    expect(emitted[0]).toEqual({ event: 'step_result', data: { node_id: 'fetch', status: 'passed' } });
    expect(testStep).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'fetch', node_type: 'http.send_request' }),
      { trigger: { amount: 1 } },
      SESSION_CALLER,
    );

    const fail = await runTestStep(context, 'fetch', {});
    expect(fail.isError).toBeUndefined(); // a failed TEST is information, not a broken tool
    expect(fail.content[0]!.text).toContain('Invalid URL');
    expect(emitted[1]!.event).toBe('step_result');
    expect((emitted[1]!.data as { status: string }).status).toBe('failed');

    const unknown = await runTestStep(context, 'ghost', {});
    expect(unknown.isError).toBe(true);
  });

  it('runRunDraft success: a passed bead per step + run_result passed', async () => {
    const runFromIr = jest
      .fn()
      .mockResolvedValue({ ok: true, outputs: { trigger: {}, check: {}, notify: {} } });
    const { context, emitted } = makeCtx({ runFromIr }, [{ id: 'check', node_type: 'orchestr:if' }]);

    const result = await runRunDraft(context, { amount: 700 });
    expect(result.content[0]!.text).toContain('ran clean');
    const beads = emitted.filter((e) => e.event === 'step_result');
    expect(beads.map((b) => (b.data as { node_id: string }).node_id).sort()).toEqual(['check', 'notify']);
    expect(beads.every((b) => (b.data as { status: string }).status === 'passed')).toBe(true);
    const run = emitted.find((e) => e.event === 'run_result')!;
    expect((run.data as { status: string }).status).toBe('passed');
    expect(runFromIr).toHaveBeenCalledWith(
      expect.objectContaining({ triggerPayload: { amount: 700 } }),
      SESSION_CALLER,
    );
  });

  it('cuts the summary of a failure before an emoji, never inside it', async () => {
    const error = `${'x'.repeat(199)}😀 broke`;
    const failed = { ok: false as const, detail: error };
    const steps = [{ node_id: 'fetch', status: 'error', error }];
    const { context, emitted } = makeCtx(
      {
        testStep: () => Promise.resolve(failed),
        runFromIr: () => Promise.resolve(failed),
        readRun: () => Promise.resolve({ run_id: 'r1', status: 'error', error, steps }),
      },
      [{ id: 'fetch', node_type: 'http.send_request' }],
    );

    await runTestStep(context, 'fetch', {});
    await runRunDraft(context, {});
    const bead = { node_id: 'fetch', status: 'failed', summary: 'x'.repeat(199) };
    expect(emitted.filter((e) => e.event === 'step_result').map((e) => e.data)).toEqual([bead, bead]);
  });

  it('runRunDraft failure: per-step beads from the record, failed_node_id on run_result', async () => {
    const { context, emitted } = makeCtx(
      {
        runFromIr: () => Promise.resolve({ ok: false as const, detail: 'Run r1 failed: Invalid URL' }),
        readRun: () =>
          Promise.resolve({
            run_id: 'r1',
            status: 'error',
            error: 'Invalid URL',
            steps: [
              { node_id: 'check', status: 'completed', error: null },
              { node_id: 'fetch', status: 'error', error: 'Invalid URL' },
            ],
          }),
      },
      [{ id: 'fetch', node_type: 'http.send_request' }],
    );

    const result = await runRunDraft(context, {});
    expect(result.content[0]!.text).toContain('Invalid URL');
    const beads = emitted.filter((e) => e.event === 'step_result');
    expect(beads.map((b) => b.data)).toEqual([
      { node_id: 'check', status: 'passed' },
      { node_id: 'fetch', status: 'failed', summary: 'Invalid URL' },
    ]);
    const run = emitted.find((e) => e.event === 'run_result')!;
    expect(run.data).toEqual({ status: 'failed', run_id: expect.any(String), failed_node_id: 'fetch' });
  });

  it('runReadRun formats the per-step record for the fix loop', async () => {
    const { context } = makeCtx({
      readRun: () =>
        Promise.resolve({
          run_id: 'r9',
          status: 'error',
          error: 'Run failed',
          steps: [{ node_id: 'fetch', status: 'error', error: 'ECONNREFUSED' }],
        }),
    });
    const result = await runReadRun(context, 'r9');
    expect(result.content[0]!.text).toContain('r9: error');
    expect(result.content[0]!.text).toContain('fetch: error — ECONNREFUSED');
  });
});

describe('A3 accept + evolve tools and bounds', () => {
  it('offer_save emits the offer event and marks the snapshot pending', () => {
    const { context, emitted, session } = makeCtx();
    const result = runOfferSave(context);
    expect(emitted[0]!.event).toBe('offer');
    expect(session.snapshot.offerPending).toBe(true);
    expect(result.content[0]!.text).toContain('end your turn');
  });

  it('one question at a time is CODE-enforced: a concurrent ask_user bounces', async () => {
    const { context, answers, session } = makeCtx();
    const first = runAskUser(context, { question: 'One?', options: ['a', 'b'] });
    await new Promise((r) => setImmediate(r));
    const second = await runAskUser(context, { question: 'Two?', options: ['c', 'd'] });
    expect(second.isError).toBe(true);
    expect(second.content[0]!.text).toContain('already waiting for an answer');
    // Resolve the first so the turn isn't left hanging.
    const qid = [...session.snapshot.questions.keys()][0]!;
    answers.answer(session.id, qid, 'a');
    await first;
  });

  it('test_step refuses a third attempt on a twice-failed step (two-fix bound)', async () => {
    const testStep = jest.fn().mockResolvedValue({ ok: false, detail: 'still broken' });
    const { context } = makeCtx({ testStep }, [{ id: 'fetch', node_type: 'http.send_request' }]);
    const one = await runTestStep(context, 'fetch', {});
    expect(one.content[0]!.text).toContain('failed');
    const two = await runTestStep(context, 'fetch', {});
    expect(two.content[0]!.text).toContain('stop and tell them honestly');
    const three = await runTestStep(context, 'fetch', {});
    expect(three.isError).toBe(true);
    expect(three.content[0]!.text).toContain('stop here');
    expect(testStep).toHaveBeenCalledTimes(2); // the third never ran
  });

  it('run_draft refuses re-running a twice-failed node and clears on success', async () => {
    const { context, session } = makeCtx(
      {
        runFromIr: jest.fn().mockResolvedValue({ ok: false, detail: 'Run failed: boom' }),
        readRun: () =>
          Promise.resolve({
            run_id: 'r',
            status: 'error',
            error: 'boom',
            steps: [{ node_id: 'fetch', status: 'error', error: 'boom' }],
          }),
      },
      [{ id: 'fetch', node_type: 'http.send_request' }],
    );
    await runRunDraft(context, {});
    await runRunDraft(context, {});
    expect(session.fixAttempts.get('fetch')).toBe(2);
    const third = await runRunDraft(context, {});
    expect(third.isError).toBe(true);
    expect(third.content[0]!.text).toContain("don't run again");
  });

  it('list_runs formats workflow history; sessions without a workflow bounce', async () => {
    const { context, session } = makeCtx({
      listRuns: () =>
        Promise.resolve([
          { run_id: 'r2', status: 'error', error: 'Invalid URL', started_at: '2026-07-12T10:00:00Z' },
          { run_id: 'r1', status: 'completed', error: null, started_at: '2026-07-12T09:00:00Z' },
        ]),
    });
    const noWf = await runListRuns(context, 5);
    expect(noWf.isError).toBe(true);
    session.workflowId = 'wf-1';
    const result = await runListRuns(context, 5);
    expect(result.content[0]!.text).toContain('r2 · error');
    expect(result.content[0]!.text).toContain('Invalid URL');
  });

  it('connections_status lists providers read-only', async () => {
    const { context } = makeCtx({
      listConnections: () =>
        Promise.resolve([
          {
            id: 'conn-slack-1',
            provider: 'slack',
            status: 'active',
            display_name: null,
            one_click: true,
            account: { subject: 'workspace', name: 'orchestr', id: 'T0BFMNPDEQ2', email: null, handle: null },
          },
          {
            id: 'conn-sheets-1',
            provider: 'sheets',
            status: 'expired',
            display_name: 'Team sheet',
            one_click: false,
            account: null,
          },
          {
            id: 'conn-gmail-1',
            provider: 'gmail',
            status: 'active',
            display_name: null,
            one_click: false,
            account: { subject: 'user', name: null, id: 'me@e2e.local', email: 'me@e2e.local', handle: null },
          },
        ]),
    });
    const text = (await runConnectionsStatus(context)).content[0]!.text;
    expect(text).toContain(
      'slack: active, one-click [connection_id: conn-slack-1] — in the workspace orchestr (no person to address)',
    );
    expect(text).toContain('sheets (Team sheet): expired [connection_id: conn-sheets-1]\n');
    expect(text).toContain(
      'gmail: active [connection_id: conn-gmail-1] — signs in as email me@e2e.local, id me@e2e.local',
    );
    expect(text).toContain('{{$account.email}}');
  });

  it("list_variables gives each variable's reference and type, and says where it is not set", async () => {
    const { context } = makeCtx({
      listVariables: () =>
        Promise.resolve([
          { name: 'channel', type: 'text', set_in: ['Default', 'production'], not_set_in: ['staging'] },
          { name: 'limit', type: 'number', set_in: ['Default', 'production', 'staging'], not_set_in: [] },
          { name: 'team', type: 'text', set_in: [], not_set_in: ['Default', 'production', 'staging'] },
        ]),
    });
    const text = (await runListVariables(context)).content[0]!.text;
    expect(text.split('\n').slice(1, 4)).toEqual([
      '- {{$vars.channel}} (text): set in Default, production, not set in staging',
      '- {{$vars.limit}} (number): set in Default, production, staging',
      '- {{$vars.team}} (text): not set anywhere',
    ]);
  });

  it('list_variables says so when there is none, and who can add one', async () => {
    const { context } = makeCtx({ listVariables: () => Promise.resolve([]) });
    const text = (await runListVariables(context)).content[0]!.text;
    expect(text).toMatch(/^This workspace has no variables yet\. Only an owner or admin .* can add/);
  });
});

describe('A4 tools: find_trigger / need_connection / fill_params', () => {
  it('find_trigger returns matching app trigger types with the re-type instruction', async () => {
    const { context } = makeCtx({
      listTriggerCatalog: () =>
        Promise.resolve([
          { type: 'orchestr:webhook', name: 'Incoming webhook', description: '', parameters: {} },
          {
            type: 'gmail.new_email',
            name: 'New email',
            description: 'A new email arrives',
            parameters: { label: {} },
          },
        ]),
    });
    const result = await runFindTrigger(context, 'new email');
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain('gmail.new_email');
    expect(result.content[0]!.text).toContain('parameters: label');
    // Steers the agent to re-type the canvas trigger node — no separate trigger tool.
    expect(result.content[0]!.text).toContain('update_node');
    expect(result.content[0]!.text).toContain('"node_id":"trigger"');
    // Native kinds are not app triggers — they're used directly, not surfaced here.
    expect(result.content[0]!.text).not.toContain('orchestr:webhook');
  });

  it('find_trigger with no match steers to the two native kinds', async () => {
    const { context } = makeCtx({
      listTriggerCatalog: () =>
        Promise.resolve([{ type: 'gmail.new_email', name: 'New email', description: '', parameters: {} }]),
    });
    const result = await runFindTrigger(context, 'quantum teleport');
    expect(result.content[0]!.text).toContain('orchestr:schedule');
    expect(result.content[0]!.text).toContain('orchestr:webhook');
  });

  it('need_connection pins the chip, folds into the snapshot, and clears on a green re-test', async () => {
    const runAs = jest.fn().mockResolvedValue([
      {
        node_id: 'post_slack',
        state: 'none',
        connection_id: null,
        message: 'Step "Post" has no slack account',
      },
    ]);
    const { context, emitted, session } = makeCtx({ runAs }, [
      { id: 'post_slack', node_type: 'slack.send_channel_message' },
    ]);
    const missing = await runNeedConnection(context, {
      node_id: 'nope',
      provider: 'slack',
      provider_label: 'Slack',
    });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]!.text).toContain('post_slack');

    const result = await runNeedConnection(context, {
      node_id: 'post_slack',
      provider: ' Slack ',
      provider_label: 'Slack',
    });
    expect(result.isError).toBeUndefined();
    expect(emitted).toContainEqual({
      event: 'connection_needed',
      data: { node_id: 'post_slack', provider: 'slack', provider_label: 'Slack' },
    });
    expect([...session.snapshot.connectionNeeds.keys()]).toEqual(['post_slack']);

    expect(result.content[0]!.text).toContain('The Connect button is on the step');
    expect(runAs).toHaveBeenCalledWith(
      { nodes: [{ id: 'post_slack', node_type: 'slack.send_channel_message' }], edges: [] },
      SESSION_CALLER,
    );

    // A green re-test on that step clears the standing ask from the snapshot.
    emitToSession(session, { event: 'step_result', data: { node_id: 'post_slack', status: 'passed' } });
    expect(session.snapshot.connectionNeeds.size).toBe(0);
  });

  it.each([
    [
      'the step already runs as an account — an auth failure there is a new sign-in, not a Connect',
      { state: 'only', connection_id: 'conn-1', message: null },
      'already runs as their Gmail account. If it failed on authentication, that sign-in stopped working. Under Integrations, Reconnect shows only on an account marked as needing attention, and signs in again in place of it; one still marked active has none, and connecting Gmail again adds a second account beside it — have them remove the one that stopped working',
    ],
    [
      'the person has several accounts for it',
      {
        state: 'several',
        connection_id: null,
        message:
          'Step "Mail" has no gmail account chosen and you have 2 active gmail accounts — pick one on the step',
      },
      'you have 2 active gmail accounts — pick one on the step. Ask which with ask_user',
    ],
    [
      'its chosen account is not active, and they hold one that can run it',
      {
        state: 'inactive',
        connection_id: null,
        accounts: ['conn-a'],
        message:
          'Step "Mail" runs as a gmail account that isn\'t active — pick another of your gmail accounts on the step',
      },
      "isn't active — pick another of your gmail accounts on the step. Set the step's connectionId to null with update_node: with none chosen it runs as their only active Gmail account, decided when it runs — never write that account's id into the step.",
    ],
    [
      'its chosen account is gone, and they hold several that can run it',
      {
        state: 'stale',
        connection_id: null,
        accounts: ['conn-a', 'conn-b'],
        message: 'Step "Mail" runs as a gmail account that no longer exists or isn\'t yours',
      },
      "They have 2 active Gmail accounts it can run as: ask which with ask_user, then set the step's connectionId to that one with update_node.",
    ],
    [
      'it holds an own-credentials account and runs only on one-click ones, of which they have one',
      {
        state: 'needs_managed',
        connection_id: null,
        accounts: ['conn-one-click'],
        message:
          'Step "Mail" runs as an account that uses its own credentials, and it runs only on a one-click (managed) gmail account — pick one on the step, or connect one under Integrations',
      },
      "Set the step's connectionId to null with update_node: with none chosen it runs as their only one-click Gmail account, decided when it runs — never write that account's id into the step.",
    ],
    [
      'it holds an own-credentials account and runs only on one-click ones, which they lack',
      {
        state: 'needs_managed',
        connection_id: null,
        accounts: [],
        message: 'Step "Mail" runs as an account that uses its own credentials',
      },
      "They have no one-click Gmail account it can run as: set the step's connectionId to null with update_node, then call need_connection again so they can connect one.",
    ],
  ])(
    'need_connection places no Connect where %s, and says what to do instead',
    async (_case, answer, says) => {
      const runAs = jest.fn().mockResolvedValue([{ node_id: 'mail', ...answer }]);
      const { context, emitted } = makeCtx({ runAs }, [{ id: 'mail', node_type: 'gmail.send_email' }]);
      const result = await runNeedConnection(context, {
        node_id: 'mail',
        provider: 'gmail',
        provider_label: 'Gmail',
      });
      expect(result.isError).toBeUndefined();
      expect(result.content[0]!.text).toMatch(/^No Connect button was placed: /);
      expect(result.content[0]!.text).toContain(says);
      expect(result.content[0]!.text).not.toMatch(/to one of their (active|one-click) accounts/);
      expect(emitted).toEqual([]);
    },
  );

  it('need_connection puts Connect on an app trigger without asking what it runs as, and never on a step that uses none', async () => {
    const runAs = jest.fn().mockResolvedValue([]);
    const { context, emitted } = makeCtx({ runAs }, [
      { id: 'trigger', node_type: 'gmail.gmail_new_email_received', metadata: { trigger: true } },
      { id: 'join', node_type: 'text.concat' },
    ]);
    const trigger = await runNeedConnection(context, {
      node_id: 'trigger',
      provider: 'gmail',
      provider_label: 'Gmail',
    });
    expect(trigger.content[0]!.text).toContain('The Connect button is on the step');
    expect(emitted).toEqual([
      {
        event: 'connection_needed',
        data: { node_id: 'trigger', provider: 'gmail', provider_label: 'Gmail' },
      },
    ]);

    const join = await runNeedConnection(context, {
      node_id: 'join',
      provider: 'text',
      provider_label: 'Text',
    });
    expect(join.content[0]!.text).toBe(
      'No Connect button was placed: the step uses no account, so there is nothing to connect.',
    );
    expect(emitted).toHaveLength(1);
    expect(runAs).toHaveBeenCalledTimes(1);
  });

  it("need_connection that places nothing answers the step's standing ask", async () => {
    const runAs = jest
      .fn()
      .mockResolvedValue([
        { node_id: 'mail', state: 'only', connection_id: 'conn-1', accounts: ['conn-1'], message: null },
      ]);
    const { context, emitted, session } = makeCtx({ runAs }, [{ id: 'mail', node_type: 'gmail.send_email' }]);
    emitToSession(session, {
      event: 'connection_needed',
      data: { node_id: 'mail', provider: 'gmail', provider_label: 'Gmail' },
    });

    const result = await runNeedConnection(context, {
      node_id: 'mail',
      provider: 'gmail',
      provider_label: 'Gmail',
    });

    expect(result.content[0]!.text).toMatch(
      /^No Connect button was placed: the step already runs as their Gmail account/,
    );
    expect(emitted).toEqual([{ event: 'connection_resolved', data: { node_id: 'mail' } }]);
    expect(session.snapshot.connectionNeeds.size).toBe(0);
  });

  it('need_connection places the Connect when the account check fails, as the canvas shows it, and says the check failed', async () => {
    const runAs = jest.fn().mockRejectedValue(new Error('check accounts failed: 503'));
    const { context, emitted } = makeCtx({ runAs }, [{ id: 'mail', node_type: 'gmail.send_email' }]);
    const result = await runNeedConnection(context, {
      node_id: 'mail',
      provider: 'gmail',
      provider_label: 'Gmail',
    });
    expect(result.isError).toBeUndefined();
    expect(emitted).toEqual([
      { event: 'connection_needed', data: { node_id: 'mail', provider: 'gmail', provider_label: 'Gmail' } },
    ]);
    expect(result.content[0]!.text).toBe(
      "Sarati couldn't check which account the step runs as (check accounts failed: 503), so the Connect button is on the step. Say in one sentence which account and why, keep going with what you can, and re-test that step when a note says the connection landed.",
    );
  });

  it('fill_params is a hard error when PARAM_MODEL is unset and for control steps', async () => {
    const { context } = makeCtx({}, [{ id: 'check', node_type: 'orchestr:if' }]);
    const disabled = await runFillParams(context, 'check', 'compare amounts');
    expect(disabled.isError).toBe(true);
    expect(disabled.content[0]!.text).toContain('not enabled');

    const withCompleter = { ...context, paramCompleter: () => Promise.resolve('{}') };
    const control = await runFillParams(withCompleter, 'check', 'compare amounts');
    expect(control.isError).toBe(true);
    expect(control.content[0]!.text).toContain('control step');
  });

  it('fill_params fills from the real schema, applies via apply_ops, and updates the canvas', async () => {
    const applyOps = jest.fn().mockResolvedValue({
      ok: true,
      ir: { nodes: [{ id: 'post_slack', node_type: 'slack.send_channel_message' }], edges: [] },
      applied: [],
      warnings: [],
      valueWarnings: [],
      refusals: [],
    });
    const { context, emitted } = makeCtx(
      {
        applyOps,
        getActionSchema: () =>
          Promise.resolve({
            type: 'slack.send_channel_message',
            name: 'Send message to channel',
            category: 'communication',
            description: '',
            auth: 'oauth2',
            parameters: {
              channel: { type: 'SHORT_TEXT', required: true },
              text: { type: 'LONG_TEXT', required: true },
            },
          }),
      },
      [{ id: 'post_slack', node_type: 'slack.send_channel_message', parameters: {} }],
    );
    const completer = jest
      .fn()
      .mockResolvedValue(
        '```json\n{"channel": "#expense-review", "text": "Expense: {{trigger.amount}}"}\n```',
      );
    const result = await runFillParams(
      { ...context, paramCompleter: completer },
      'post_slack',
      'announce the expense',
    );
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain('#expense-review');
    expect(applyOps.mock.calls[0]![1]).toEqual([
      {
        op: 'update_node',
        node_id: 'post_slack',
        parameters: { channel: '#expense-review', text: 'Expense: {{trigger.amount}}' },
      },
    ]);
    expect(emitted.some((e) => e.event === 'op_applied')).toBe(true);
  });

  it('fill_params hands a variable on as it is written, to the filler and into the step', async () => {
    const applyOps = jest
      .fn()
      .mockResolvedValue({ ok: true, ir: {}, applied: [], warnings: [], valueWarnings: [], refusals: [] });
    const entry = {
      type: 'slack.send_channel_message',
      name: 'Send message to channel',
      category: 'communication',
      description: '',
      auth: 'oauth2',
      parameters: { channel: { type: 'SHORT_TEXT', required: true } },
    };
    const { context } = makeCtx({ applyOps, getActionSchema: () => Promise.resolve(entry) }, [
      { id: 'post_slack', node_type: entry.type, parameters: {} },
    ]);
    const intent = 'post to {{$vars.channel}} that {{trigger.name}} signed up';
    const completer = jest.fn((_system: string, ask: string) =>
      Promise.resolve(JSON.stringify({ channel: /post to (\S+) that/.exec(ask)?.[1] })),
    );
    await runFillParams({ ...context, paramCompleter: completer }, 'post_slack', intent);
    expect(completer.mock.calls[0]![1]).toContain(`The step should: ${intent}`);
    expect(applyOps.mock.calls[0]![1]).toEqual([
      { op: 'update_node', node_id: 'post_slack', parameters: { channel: '{{$vars.channel}}' } },
    ]);
  });

  describe('fill_params: what its answer ends with, and when to stop', () => {
    const type = 'slack.send_channel_message';
    const parameters = { channel: { type: 'DROPDOWN', required: true } };
    const entry = { type, name: 'Send', category: '', description: '', auth: 'none', parameters };

    /** Fills a step in with each of `channels` in turn, saving warning of `values` and of `others`. */
    async function fills(
      channels: string[],
      {
        name = 'Post',
        values = [],
        others = [],
      }: { name?: string; values?: string[]; others?: string[] } = {},
    ): Promise<string[]> {
      const nodes = [{ id: 'post', name, node_type: type, parameters: {} }];
      const landed = {
        ok: true,
        ir: { nodes, edges: [] },
        applied: ['updated post'],
        warnings: [...others, ...values],
        valueWarnings: values,
        refusals: [],
      };
      const { context } = makeCtx(
        {
          applyOps: () => Promise.resolve(landed as never),
          getActionSchema: () => Promise.resolve(entry),
          runAs: () => Promise.resolve([]),
          loadOptions: () => Promise.resolve([{ label: '#social', value: 'C1' }]),
        },
        nodes,
      );
      const answers: string[] = [];
      for (const channel of channels) {
        const paramCompleter = () => Promise.resolve(JSON.stringify({ channel }));
        const { content } = await runFillParams({ ...context, paramCompleter }, 'post', 'post it');
        answers.push(content[0]!.text);
      }
      return answers;
    }
    const set = (channel: string) => `Parameters set on "post": {"channel":"${channel}"}`;
    const stopped = expect.stringContaining('stop here') as string;

    it('only the values when there is nothing to say, however often', async () => {
      expect(await fills(['C1', 'C1', 'C1'])).toEqual([set('C1'), set('C1'), set('C1')]);
    });

    it('what became of a dropdown value, and to stop after two that are no option', async () => {
      const stored = 'channel: "#social" is the label of "C1" — stored the value.';
      const none = (channel: string) => `channel: "${channel}" is not one of the options (#social).`;
      const right = `${set('#social')}\n${stored}`;
      expect(await fills(['#social', '#social', '#social'])).toEqual([right, right, right]);

      const answers = await fills(['#a', '#social', '#b', '#c', '#social']);
      expect(answers.slice(0, 3)).toEqual([
        `${set('#a')}\n${none('#a')}`,
        right,
        `${set('#b')}\n${none('#b')}`,
      ]);
      expect(answers[3]!.split('\n')).toEqual([set('#c'), none('#c'), stopped]);
      expect(answers[4]).toEqual(stopped);
    });

    it.each([
      ['a value in another step', { values: ['"Post it" references its own output'] }],
      ['a wire to the step', { others: ['"Post" doesn\'t run when "Get price" fails: …'] }],
    ])('a warning about %s is told too, and is no reason to stop', async (_about, saying) => {
      const [first, , third] = await fills(['C1', 'C1', 'C1'], saying);
      expect(first).toContain(`- ${Object.values(saying)[0]![0]}`);
      expect(third).toBe(first);
    });

    it.each([
      ['whole', 80, 'n'.repeat(80)],
      ['cut', 81, `${'n'.repeat(79)}…`],
      ['whole, though long', 81, 'n'.repeat(81)],
    ])('to stop, where the warning says the name %s', async (_how, length, said) => {
      const values = [`"${said}" references its own output`];
      const [, second] = await fills(['C1', 'C1'], { name: 'n'.repeat(length), values });
      expect(second!.split('\n').at(-1)).toEqual(stopped);
    });
  });

  it('fill_params surfaces validation failure after the bounded retry, canvas untouched', async () => {
    const applyOps = jest.fn();
    const { context } = makeCtx(
      {
        applyOps,
        getActionSchema: () =>
          Promise.resolve({
            type: 'slack.send_channel_message',
            name: 'Send message to channel',
            category: 'communication',
            description: '',
            auth: 'oauth2',
            parameters: { channel: { type: 'SHORT_TEXT', required: true } },
          }),
      },
      [{ id: 'post_slack', node_type: 'slack.send_channel_message' }],
    );
    const completer = jest.fn().mockResolvedValue('{"chanel": "#typo"}');
    const result = await runFillParams({ ...context, paramCompleter: completer }, 'post_slack', 'announce');
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('unknown parameter "chanel"');
    expect(completer).toHaveBeenCalledTimes(2); // the retry carried the rejection
    expect(completer.mock.calls[1]![1]).toContain('unknown parameter "chanel"');
    expect(applyOps).not.toHaveBeenCalled();
  });
});

describe('workflow binding adoption (composer-first new build)', () => {
  it('an unbound session adopts the first workflow_id it sees and never rebinds', async () => {
    const { service, sessions } = await makeService(scriptedQuery([{ type: 'result', subtype: 'success' }]), {
      readWorkflow: () => Promise.reject(new Error('not seeded in this test')),
    });
    const session = sessions.create(null, { nodes: [], edges: [] });
    await collect(service.stream({ message: 'x', session_id: session.id }, never, NO_CALLER));
    expect(session.workflowId).toBeNull();
    await collect(
      service.stream(
        { message: 'Saved and turned on.', session_id: session.id, workflow_id: 'wf-9' },
        never,
        NO_CALLER,
      ),
    );
    expect(session.workflowId).toBe('wf-9');
    await collect(
      service.stream({ message: 'y', session_id: session.id, workflow_id: 'wf-other' }, never, NO_CALLER),
    );
    expect(session.workflowId).toBe('wf-9');
  });
});

describe('ComposerService.refreshToken (long-turn rotation)', () => {
  it('updates the session token; unknown sessions 404 at the caller', async () => {
    const { service, sessions } = await makeService(scriptedQuery([]));
    expect(service.refreshToken(crypto.randomUUID(), { token: 'jwt-x' })).toBe(false);
    const session = sessions.create(null, null);
    expect(service.refreshToken(session.id, { token: 'jwt-rotated' })).toBe(true);
    expect(session.callerToken).toBe('jwt-rotated');
  });
});

describe('a composer session belongs to the user who started it', () => {
  async function ownedSession() {
    const { service, sessions, answers } = await makeService(
      scriptedQuery([{ type: 'result', subtype: 'success' }]),
    );
    const first = await collect(
      service.stream({ message: 'x' }, never, { token: 'jwt-owner', address: '203.0.113.1' }, 'user_owner'),
    );
    const session = sessions.get((first[0]!.data as { session_id: string }).session_id)!;
    return { service, session, answers };
  }
  const intruder = { token: 'jwt-intruder', address: '198.51.100.9' };

  it("refuses another user's stream, token refresh and attach on that session id, changing nothing", async () => {
    const { service, session } = await ownedSession();
    const streamed = await collect(
      service.stream({ message: 'y', session_id: session.id }, never, intruder, 'user_b'),
    );
    expect(streamed).toEqual([
      { event: 'error', data: { message: 'Unknown or expired session — start a new one.' }, seq: 0 },
    ]);
    expect(service.refreshToken(session.id, intruder, 'user_b')).toBe(false);
    const attached = await collect(service.attach({ sessionId: session.id, lastSeq: 0 }, never, 'user_b'));
    expect(attached).toEqual([
      { event: 'error', data: { message: 'Unknown or expired session — start a new one.' }, seq: 0 },
    ]);
    expect(session).toMatchObject({
      callerToken: 'jwt-owner',
      callerAddress: '203.0.113.1',
      ownerSub: 'user_owner',
    });
  });

  it("refuses another user's answer to the owner's real pending question, which stays pending for the owner", async () => {
    const { service, session, answers } = await ownedSession();
    const { questionId, outcome } = answers.create(session.id, 60_000);

    expect(service.answerQuestion(session.id, questionId, 'from B', intruder, 'user_b')).toBe(false);
    expect(answers.hasPending(session.id)).toBe(true);
    expect(session).toMatchObject({ callerToken: 'jwt-owner', callerAddress: '203.0.113.1' });

    const owner = { token: 'jwt-owner-2', address: '203.0.113.2' };
    expect(service.answerQuestion(session.id, questionId, 'from A', owner, 'user_owner')).toBe(true);
    await expect(outcome).resolves.toEqual({ kind: 'answered', answer: 'from A' });
    expect(session).toMatchObject({ callerToken: 'jwt-owner-2', callerAddress: '203.0.113.2' });
  });

  it("takes even the owner's caller only once an answer is accepted", async () => {
    const { service, session } = await ownedSession();
    const later = { token: 'jwt-later', address: '203.0.113.2' };
    expect(service.answerQuestion(session.id, crypto.randomUUID(), 'x', later, 'user_owner')).toBe(false);
    expect(session).toMatchObject({ callerToken: 'jwt-owner', callerAddress: '203.0.113.1' });
  });

  it('lets the owner keep going', async () => {
    const { service, session } = await ownedSession();
    expect(
      service.refreshToken(session.id, { token: 'jwt-rotated', address: '203.0.113.3' }, 'user_owner'),
    ).toBe(true);
    expect(session).toMatchObject({ callerToken: 'jwt-rotated', callerAddress: '203.0.113.3' });
  });
});

describe('A1 conversation tools', () => {
  it('post_brief emits the card and tells the agent to wait when needs are open', () => {
    const { context, emitted } = makeCtx();
    const brief = {
      name: 'Big expenses → Slack',
      goal: 'Route big expenses to Slack',
      trigger: 'A form is submitted',
      steps: ['Check the amount'],
      needs: ['Which channel?'],
    };
    const waiting = runPostBrief(context, brief);
    // The card carries the name the workflow saves under — the client's default until it is renamed.
    expect(emitted).toEqual([{ event: 'brief', data: brief }]);
    expect((emitted[0]!.data as { name: string }).name).toBe('Big expenses → Slack');
    expect(waiting.content[0]!.text).toContain('END your turn');
    const ready = runPostBrief(context, { ...brief, needs: [] });
    expect(ready.content[0]!.text).toContain('go ahead and build');
  });

  it('ask_user pauses until the answer arrives, then resolves both surfaces', async () => {
    const { context, emitted, answers, session } = makeCtx();
    const turn = runAskUser(context, {
      question: 'Which channel should approvals go to?',
      options: ['#finance', '#general'],
      node_id: 'post_slack',
    });
    await new Promise((r) => setImmediate(r));
    const q = emitted[0]!;
    expect(q.event).toBe('question');
    const qid = (q.data as { question_id: string }).question_id;
    expect(answers.answer(session.id, qid, '#finance')).toBe(true);
    const result = await turn;
    expect(result.content[0]!.text).toContain('"#finance"');
    expect(emitted[1]).toEqual({
      event: 'question_resolved',
      data: { question_id: qid, answer: '#finance' },
    });
    expect(answers.answer(session.id, qid, '#general')).toBe(false);
  });

  it('ask_user timeout proceeds with the fallback and flags it for note_assumption', async () => {
    const { context, emitted } = makeCtx();
    const result = await runAskUser(
      context,
      { question: 'Which sheet?', options: ['New sheet', 'Existing'], fallback: 'New sheet' },
      20,
    );
    expect(result.content[0]!.text).toContain('note_assumption');
    const resolved = emitted.find((e) => e.event === 'question_resolved')!;
    expect((resolved.data as { timed_out?: boolean }).timed_out).toBe(true);
  });

  it('a turn ending cancels its pending questions; late answers 404 cleanly', async () => {
    const { context, answers, session } = makeCtx();
    const turn = runAskUser(context, { question: 'Which?', options: ['a', 'b'] });
    await new Promise((r) => setImmediate(r));
    answers.cancelForSession(session.id);
    const result = await turn;
    expect(result.isError).toBe(true);
    expect(answers.answer(session.id, 'anything', 'x')).toBe(false);
  });

  it('note_assumption badges an existing step and rejects unknown ids with the survivors', () => {
    const { context, emitted } = makeCtx({}, [{ id: 'post_slack', node_type: 'slack.send_channel_message' }]);
    const ok = runNoteAssumption(context, { node_id: 'post_slack', text: 'assumed: #general' });
    expect(ok.isError).toBeUndefined();
    expect(emitted).toEqual([
      { event: 'assumption', data: { node_id: 'post_slack', text: 'assumed: #general' } },
    ]);
    const bad = runNoteAssumption(context, { node_id: 'ghost', text: 'assumed: x' });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toContain('post_slack');
  });

  it('get_action_schema returns the FULL schema; unknown types bounce to search_catalog', async () => {
    const { context } = makeCtx({
      getActionSchema: (type: string) =>
        type === 'slack.send_channel_message'
          ? Promise.resolve({
              name: 'Send message to a channel',
              type,
              category: 'slack',
              description: 'Post a message.',
              auth: 'connection',
              parameters: { channel: { type: 'DROPDOWN', required: true } },
            })
          : Promise.resolve(null),
    });
    const full = await runGetActionSchema(context, 'slack.send_channel_message');
    expect(full.content[0]!.text).toContain('DROPDOWN');
    const unknown = await runGetActionSchema(context, 'slack.summon_dragon');
    expect(unknown.isError).toBe(true);
  });
});

describe('WorkflowServiceClient credentials', () => {
  function clientWith(env: typeof ENV): WorkflowServiceClient {
    const config = { get: () => env } as unknown as ConstructorParameters<typeof WorkflowServiceClient>[0];
    return new WorkflowServiceClient(config);
  }

  it('with real auth a null caller token FAILS — never escalates to the ork_ service key', async () => {
    const client = clientWith({ ...ENV, mockAuth: false });
    await expect(client.searchCatalog('slack', 5, NO_CALLER)).rejects.toThrow(/no credentials/);
  });

  it('under MOCK_AUTH the ork_ fallback is used', async () => {
    const client = clientWith({ ...ENV, mockAuth: true });
    const seen: Array<string | undefined> = [];
    const realFetch = global.fetch;
    global.fetch = ((url: unknown, init?: { headers?: Record<string, string> }) => {
      seen.push(init?.headers?.Authorization);
      return Promise.resolve(new Response(JSON.stringify({ results: [] }), { status: 200 }));
    }) as unknown as typeof fetch;
    try {
      await client.searchCatalog('slack', 5, NO_CALLER);
    } finally {
      global.fetch = realFetch;
    }
    expect(seen).toEqual(['Bearer ork_test']);
  });

  async function headerOnEachCall(
    header: string,
    calls: (client: WorkflowServiceClient) => Promise<void>,
  ): Promise<Array<string | undefined>> {
    const seen: Array<string | undefined> = [];
    const service = createServer((req, res) => {
      seen.push(req.headers[header] as string | undefined);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results: [] }));
    });
    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
    const client = clientWith({
      ...ENV,
      mockAuth: false,
      workflowServiceUrl: `http://127.0.0.1:${(service.address() as AddressInfo).port}`,
    });
    try {
      await calls(client);
    } finally {
      await new Promise((resolve) => service.close(resolve));
    }
    return seen;
  }

  it("carries the visitor's address on every call, so the service counts their limits, not this process's", async () => {
    const seen = await headerOnEachCall('x-forwarded-for', async (client) => {
      await client.searchCatalog('slack', 5, { token: 'jwt', address: '203.0.113.9' });
      await client.listConnections({ token: 'jwt', address: '2001:db8:a:b::7' });
      await client.searchCatalog('slack', 5, { token: 'jwt' });
    });
    expect(seen).toEqual(['203.0.113.9', '2001:db8:a:b::7', undefined]);
  });

  it('names each listed run by the handle that opens it whoever started it, not by its bare run id', async () => {
    const realFetch = global.fetch;
    const asked: string[] = [];
    global.fetch = (url) => {
      asked.push(url as string);
      const run = {
        id: 'u-ada:nightly',
        run_id: 'nightly',
        status: 'error',
        error: 'boom',
        started_at: null,
      };
      const body = asked.length === 1 ? { runs: [run] } : { ...run, run_id: 'u-ada:nightly', steps: [] };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    };
    try {
      const client = clientWith({ ...ENV, mockAuth: true });
      const [listed] = await client.listRuns('wf-1', 5, NO_CALLER);
      expect(listed).toEqual({ run_id: 'u-ada:nightly', status: 'error', error: 'boom', started_at: null });
      await client.readRun('u-ada:nightly', NO_CALLER);
    } finally {
      global.fetch = realFetch;
    }
    expect(asked[1]).toMatch(/\/api\/runs\/u-ada%3Anightly$/);
  });

  it('hands on what each edit did and brought, and does without from a service that does not say', async () => {
    const realFetch = global.fetch;
    const ir = { nodes: [], edges: [] };
    const applied = ['The default is now output 3'];
    const warnings = [{ code: 'chat_waits_too_long', message: 'No reply' }];
    const known = { about: ['x'], complete: true };
    const errors = [{ code: 'cycle', message: 'A circle' }];
    const said = { applied, warnings, ref_warnings: ['No such step'], may_be_older: true, errors, known };
    const answers = [{ ir, ...said }, { ir }];
    const sent: unknown[] = [];
    global.fetch = (_url, init) => {
      sent.push(JSON.parse(init!.body as string));
      return Promise.resolve(new Response(JSON.stringify(answers.shift()), { status: 201 }));
    };
    try {
      const client = clientWith({ ...ENV, mockAuth: true });
      expect(await client.applyOps(null, [], { workflowId: 'w1', known }, NO_CALLER)).toEqual({
        ok: true,
        ir,
        applied,
        warnings: ['No reply', 'No such step'],
        valueWarnings: ['No such step'],
        mayBeOlder: true,
        refusals: ['A circle'],
        known,
      });
      const silent = {
        applied: [],
        warnings: [],
        valueWarnings: [],
        mayBeOlder: false,
        refusals: [],
        known: null,
      };
      const unknown = { workflowId: null, known: null };
      expect(await client.applyOps(null, [], unknown, NO_CALLER)).toEqual({ ok: true, ir, ...silent });
      expect(sent).toEqual([
        { ir: null, ops: [], workflow_id: 'w1', known },
        { ir: null, ops: [] },
      ]);
    } finally {
      global.fetch = realFetch;
    }
  });

  it("hands on a variable's name, type and where it is set, never a value, an empty one being set", async () => {
    const realFetch = global.fetch;
    const answers: Record<string, unknown> = {
      '/api/environments': {
        environments: [
          { id: 'e1', name: 'production' },
          { id: 'e2', name: 'staging' },
        ],
      },
      '/api/variables': {
        variables: [
          { name: 'channel', type: 'text', default_value: '', values: { e1: '#sales' } },
          { name: 'limit', type: 'number', default_value: null, values: { e1: 0, e2: 5 } },
        ],
      },
    };
    global.fetch = (url) =>
      Promise.resolve(
        new Response(JSON.stringify(answers[new URL(url as string).pathname]), { status: 200 }),
      );
    try {
      const listed = await clientWith({ ...ENV, mockAuth: true }).listVariables(NO_CALLER);
      expect(listed).toEqual([
        { name: 'channel', type: 'text', set_in: ['Default', 'production'], not_set_in: ['staging'] },
        { name: 'limit', type: 'number', set_in: ['production', 'staging'], not_set_in: ['Default'] },
      ]);
    } finally {
      global.fetch = realFetch;
    }
  });

  it("runs every call in the caller's workspace, and in their personal one when they name none", async () => {
    const seen = await headerOnEachCall('x-org-id', async (client) => {
      await client.searchCatalog('slack', 5, { token: 'jwt', orgId: 'org_team' });
      await client.listConnections({ token: 'jwt', orgId: 'org_team' });
      await client.searchCatalog('slack', 5, { token: 'jwt', orgId: null });
    });
    expect(seen).toEqual(['org_team', 'org_team', undefined]);
  });
});

describe('ComposerAuthGuard', () => {
  const SECRET = 'shared-secret';
  const SIGNED_IN = { ...ENV, serviceSharedSecret: SECRET };

  function guardWith(env: typeof ENV = SIGNED_IN): ComposerAuthGuard {
    const config = { get: () => env } as unknown as ConstructorParameters<typeof ComposerAuthGuard>[0];
    return new ComposerAuthGuard(config);
  }
  function httpContext(authorization?: string): { ctx: ExecutionContext; req: Record<string, unknown> } {
    const req: Record<string, unknown> = { headers: authorization ? { authorization } : {} };
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
    return { ctx, req };
  }
  const mint = (
    over: { secret?: string; issuer?: string; sub?: string | null; expiresAt?: number } = {},
  ): Promise<string> => {
    const jwt = new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(over.issuer ?? LOCAL_ISSUER)
      .setIssuedAt()
      .setExpirationTime(over.expiresAt ?? '1h');
    if (over.sub !== null) jwt.setSubject(over.sub ?? 'user_local_1');
    return jwt.sign(new TextEncoder().encode(over.secret ?? SECRET));
  };
  const refusal = async (guard: ComposerAuthGuard, authorization?: string): Promise<unknown> =>
    guard.canActivate(httpContext(authorization).ctx).then(
      () => 'accepted',
      (err: UnauthorizedException) => err.getResponse(),
    );

  it('MOCK_AUTH bypasses and attaches a null caller token + the shared mock user key', async () => {
    const { ctx, req } = httpContext();
    await expect(guardWith({ ...ENV, mockAuth: true }).canActivate(ctx)).resolves.toBe(true);
    expect(callerTokenOf(req as never)).toBeNull();
    expect(callerSubOf(req as never)).toBe(MOCK_USER_KEY);
  });

  it('attaches the raw session token and its sub, the durable thread key', async () => {
    const token = await mint();
    const { ctx, req } = httpContext(`Bearer ${token}`);
    await expect(guardWith().canActivate(ctx)).resolves.toBe(true);
    expect(callerTokenOf(req as never)).toBe(token);
    expect(callerSubOf(req as never)).toBe('user_local_1');
  });

  it('answers no token, a garbage one and a lapsed session 401, each saying which', async () => {
    const lapsed = await mint({ expiresAt: Math.floor(Date.now() / 1000) - 60 });
    expect([
      await refusal(guardWith()),
      await refusal(guardWith(), 'Bearer not-a-token'),
      await refusal(guardWith(), `Bearer ${lapsed}`),
    ]).toEqual([
      { message: 'Not authenticated' },
      { message: 'Invalid token' },
      { message: 'Token expired' },
    ]);
  });

  it('refuses a token signed with another secret, under another issuer, naming no one, or where the stack shares no secret', async () => {
    const refused = [
      await refusal(guardWith(), `Bearer ${await mint({ secret: 'another-secret' })}`),
      await refusal(guardWith(), `Bearer ${await mint({ issuer: 'https://issuer.example' })}`),
      await refusal(guardWith(), `Bearer ${await mint({ sub: null })}`),
      await refusal(guardWith(ENV), `Bearer ${await mint()}`),
    ];
    expect(refused).toEqual(Array(4).fill({ message: 'Invalid token' }));
  });
});

describe('durable threads (write-through + rehydrate)', () => {
  const turn = [
    { type: 'system', subtype: 'init', session_id: 'sdk-42' },
    {
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } },
    },
    { type: 'result', subtype: 'success' },
  ];

  it('stream binds the (user, workflow) thread and write-throughs the transcript in order', async () => {
    const threads = fakeThreads({ id: 'thread-9', workflowId: 'wf-1' });
    const { service } = await makeService(scriptedQuery(turn), {}, threads);
    await collect(service.stream({ message: 'build it', workflow_id: 'wf-1' }, never, NO_CALLER, 'user_1'));

    expect(threads.resolve).toHaveBeenCalledWith('user_1', { workflowId: 'wf-1', draftId: null });
    const appended = threads.append.mock.calls.map((c) => c[1] as SequencedComposerEvent);
    expect(appended.map((e) => e.event)).toEqual(['user_message', 'assistant_text', 'done']);
    expect(appended[0]).toMatchObject({ data: { text: 'build it' }, seq: 1 });
    expect(appended.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(threads.append.mock.calls.every((c) => c[0] === 'thread-9')).toBe(true);
    expect(threads.recordSdkSession).toHaveBeenCalledWith('thread-9', 'sdk-42');
  });

  it('a pre-existing thread sets the seq floor — new events continue the durable log', async () => {
    const threads = fakeThreads({ id: 'thread-9', lastSeq: 7 });
    const { service } = await makeService(scriptedQuery(turn), {}, threads);
    await collect(service.stream({ message: 'more' }, never, NO_CALLER, 'user_1'));
    const appended = threads.append.mock.calls.map((c) => c[1] as SequencedComposerEvent);
    expect(appended[0]).toMatchObject({ event: 'user_message', seq: 8 });
  });

  it('opening an unsaved workflow stores no chat until its first message, and two tabs on it share one', async () => {
    const threads = fakeThreads({ id: 'thread-scratch', workflowId: null });
    const { service, sessions } = await makeService(scriptedQuery(turn), {}, threads);
    const open = async (draftId: string, user = 'user_1'): Promise<string> =>
      sessionIdOf(await collect(service.attach({ scratch: true, draftId, lastSeq: 0 }, never, user)));

    const id = await open('draft-1');
    expect(await open('draft-1')).toBe(id);
    expect(await open('draft-2')).not.toBe(id);
    expect(await open('draft-1', 'user_2')).not.toBe(id);
    await collect(
      service.attach({ sessionId: id, scratch: true, draftId: 'draft-1', lastSeq: 0 }, never, 'user_1'),
    );
    expect(threads.resolve).not.toHaveBeenCalled();

    await collect(service.stream({ message: 'build it', session_id: id }, never, NO_CALLER, 'user_1'));
    expect(threads.resolve.mock.calls).toHaveLength(1);
    expect(threads.resolve.mock.calls[0]).toMatchObject(['user_1', { workflowId: null, draftId: 'draft-1' }]);
    expect(sessions.findByThread('thread-scratch')?.id).toBe(id);
    expect(await open('draft-1')).toBe(id);
  });

  it('an editor rejoining the chat of the draft it saved takes the thread along, with no message sent', async () => {
    const threads = fakeThreads({ id: 'thread-scratch', workflowId: null });
    const { service } = await makeService(
      scriptedQuery([{ type: 'result', subtype: 'success' }]),
      {},
      threads,
    );
    const [first] = await collect(
      service.stream({ message: 'draft it', draft_id: 'draft-1' }, never, NO_CALLER, 'user_1'),
    );
    const sessionId = (first!.data as { session_id: string }).session_id;
    for (let i = 0; i < 2; i += 1) {
      await collect(service.attach({ sessionId, workflowId: 'wf-new', lastSeq: 0 }, never, 'user_1'));
    }
    expect(threads.rekey.mock.calls).toEqual([['thread-scratch', 'wf-new']]);
  });

  it('the accept path re-keys the scratch thread to the created workflow', async () => {
    const threads = fakeThreads({ id: 'thread-scratch', workflowId: null });
    const { service } = await makeService(
      scriptedQuery([{ type: 'result', subtype: 'success' }]),
      {},
      threads,
    );
    const first = await collect(
      service.stream({ message: 'draft it', draft_id: 'draft-1' }, never, NO_CALLER, 'user_1'),
    );
    const sessionId = (first[0]!.data as { session_id: string }).session_id;
    expect(threads.resolve.mock.calls).toEqual([['user_1', { workflowId: null, draftId: 'draft-1' }]]);

    await collect(
      service.stream(
        { message: 'Saved and turned on.', session_id: sessionId, workflow_id: 'wf-new' },
        never,
        NO_CALLER,
        'user_1',
      ),
    );
    expect(threads.rekey).toHaveBeenCalledWith('thread-scratch', 'wf-new');
  });

  it('a re-key to a workflow deleted meanwhile leaves the session memory-only, writing nothing more to the dropped thread', async () => {
    const threads = fakeThreads({ id: 'thread-scratch', workflowId: null });
    threads.rekey.mockResolvedValue(false);
    const { service } = await makeService(
      scriptedQuery([{ type: 'result', subtype: 'success' }]),
      {},
      threads,
    );
    const first = await collect(service.stream({ message: 'draft it' }, never, NO_CALLER, 'user_1'));
    const sessionId = (first[0]!.data as { session_id: string }).session_id;
    threads.resolve.mockRejectedValue(
      new Error('violates foreign key constraint "composer_threads_workflow_id_fkey"'),
    );
    const written = threads.append.mock.calls.length;

    await collect(
      service.stream(
        { message: 'Saved and turned on.', session_id: sessionId, workflow_id: 'wf-gone' },
        never,
        NO_CALLER,
        'user_1',
      ),
    );

    expect(threads.rekey).toHaveBeenCalledWith('thread-scratch', 'wf-gone');
    expect(threads.append.mock.calls.length).toBe(written);
  });

  it('attach by identity REHYDRATES from the event log — full replay from seq 1, live shapes', async () => {
    const log: SequencedComposerEvent[] = [
      { event: 'user_message', data: { text: 'build it' }, seq: 1 },
      { event: 'assistant_text', data: { text: 'On it.' }, seq: 2 },
      { event: 'brief', data: { name: 'n', goal: 'g', trigger: 't', steps: ['s'], needs: [] }, seq: 3 },
      { event: 'op_applied', data: { ops: [], ir: { nodes: [{ id: 'n1' }], edges: [] } }, seq: 4 },
      { event: 'done', data: { session_id: 'old-session', duration_ms: 5 }, seq: 5 },
    ];
    const threads = fakeThreads({ id: 'thread-9', workflowId: 'wf-1', lastSeq: 5 });
    threads.loadEvents.mockResolvedValue(log);
    const { service, sessions } = await makeService(scriptedQuery([]), {}, threads);

    // No in-memory session at all (restart/TTL) — identity is the only key.
    const events = await collect(service.attach({ workflowId: 'wf-1', lastSeq: 0 }, never, 'user_1'));
    expect(events[0]!.event).toBe('session');
    expect(events.slice(1, -1)).toEqual(log); // the exact persisted transcript, in order
    expect(events.at(-1)).toEqual({ event: 'replayed', data: {}, seq: 5 });
    expect(threads.loadEvents).toHaveBeenCalledWith('thread-9', 0);

    // The rebuilt session is indistinguishable from one that lived the events.
    const rebuilt = sessions.findByThread('thread-9')!;
    expect(rebuilt.seq).toBe(5);
    expect(rebuilt.draftIr).toEqual({ nodes: [{ id: 'n1' }], edges: [] });
    expect(rebuilt.snapshot.brief?.goal).toBe('g');

    // A second identity attach reuses it — no duplicate session.
    const again = await collect(service.attach({ workflowId: 'wf-1', lastSeq: 0 }, never, 'user_1'));
    expect((again[0]!.data as { session_id: string }).session_id).toBe(rebuilt.id);
  });

  it('rehydration resumes the SDK session only while its transcript file survives', async () => {
    const withFile = fakeThreads({ id: 't1', workflowId: 'wf-1', sdkSessionId: 'sdk-old' });
    withFile.transcriptExists.mockReturnValue(true);
    const a = await makeService(scriptedQuery([]), {}, withFile);
    await collect(a.service.attach({ workflowId: 'wf-1', lastSeq: 0 }, never, 'user_1'));
    expect(a.sessions.findByThread('t1')!.sdkSessionId).toBe('sdk-old');

    const withoutFile = fakeThreads({ id: 't2', workflowId: 'wf-1', sdkSessionId: 'sdk-gone' });
    const b = await makeService(scriptedQuery([]), {}, withoutFile);
    await collect(b.service.attach({ workflowId: 'wf-1', lastSeq: 0 }, never, 'user_1'));
    expect(b.sessions.findByThread('t2')!.sdkSessionId).toBeNull(); // next turn starts fresh
  });

  it('attach on a live session replays the durable log plus the buffered tail the write-through has not landed', async () => {
    const threads = fakeThreads({ id: 'thread-9', workflowId: 'wf-1' });
    threads.loadEvents.mockResolvedValue([
      { event: 'user_message', data: { text: 'go' }, seq: 1 },
    ] as SequencedComposerEvent[]);
    const { service, sessions } = await makeService(scriptedQuery([]), {}, threads);
    const session = sessions.create('wf-1', null);
    session.threadId = 'thread-9';
    session.userKey = 'user_1';
    session.ownerSub = 'user_1';
    session.seq = 1;
    emitToSession(session, { event: 'assistant_text', data: { text: 'tail' } }); // seq 2, buffer only

    const events = await collect(service.attach({ sessionId: session.id, lastSeq: 0 }, never, 'user_1'));
    expect(events.map((e) => [e.event, e.seq])).toEqual([
      ['session', 2],
      ['user_message', 1],
      ['assistant_text', 2],
      ['replayed', 2],
    ]);
  });

  it('DATABASE_URL unset → memory-only exactly as before: identity attach has nothing to replay', async () => {
    const { service } = await makeService(scriptedQuery([]));
    const events = await collect(service.attach({ workflowId: 'wf-1', lastSeq: 0 }, never, 'user_1'));
    expect(events).toEqual([
      { event: 'error', data: { message: 'Unknown or expired session — start a new one.' }, seq: 0 },
    ]);
  });

  it('a failing thread database is fail-soft: the stream still runs, memory-only', async () => {
    const threads = fakeThreads();
    threads.find.mockRejectedValue(new Error('connection refused'));
    threads.resolve.mockRejectedValue(new Error('connection refused'));
    const { service, sessions } = await makeService(scriptedQuery(turn), {}, threads);
    const events = await collect(service.stream({ message: 'x' }, never, NO_CALLER, 'user_1'));
    expect(events.map((e) => e.event)).toEqual(['session', 'assistant_text', 'done']);
    const sessionId = (events[0]!.data as { session_id: string }).session_id;
    expect(sessions.get(sessionId)!.threadId).toBeNull();
    expect(threads.append).not.toHaveBeenCalled();
  });

  it('user_message is transcript-only: buffered and persisted, never pushed to the live stream', async () => {
    const threads = fakeThreads();
    const { service } = await makeService(scriptedQuery(turn), {}, threads);
    const events = await collect(service.stream({ message: 'hello' }, never, NO_CALLER, 'user_1'));
    expect(events.some((e) => e.event === 'user_message')).toBe(false);
    const appended = threads.append.mock.calls.map((c) => (c[1] as SequencedComposerEvent).event);
    expect(appended).toContain('user_message');
  });
});

describe('EventChannel', () => {
  it('delivers pushes in order across buffered and awaited consumption, then closes', async () => {
    const ch = new EventChannel<number>();
    ch.push(1);
    ch.push(2);
    const it = ch[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe(1);
    expect((await it.next()).value).toBe(2);
    const pending = it.next();
    ch.push(3);
    expect((await pending).value).toBe(3);
    ch.close();
    expect((await it.next()).done).toBe(true);
    expect(ch.push(4)).toBe(false);
  });
});
