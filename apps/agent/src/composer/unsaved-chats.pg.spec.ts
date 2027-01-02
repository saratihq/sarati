import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';

import type { ConfigService } from '@nestjs/config';
import { Client, Pool } from 'pg';

import { ShutdownDeadline } from '../common/shutdown-deadline';
import type { EnvConfig } from '../config/env.config';
import type { PlatformKeysClient } from '../config/platform-keys.client';
import { ADMIN_URL, createE2eDatabase } from '../../../service/test/support/test-db';
import { NO_SDK_HOME } from '../testing/transcripts';
import { ComposerService, type QueryFn } from './composer.service';
import { PendingAnswers } from './pending-answers';
import type { AttachEvent } from './protocol';
import { SessionStore } from './sessions';
import { ThreadStore } from './thread-store';
import { TranscriptSweeper } from './transcript-sweeper';
import type { WorkflowServiceClient } from './workflow-client';

const never = new AbortController().signal;
const silent: QueryFn = (() => {
  const messages = (async function* () {
    await Promise.resolve();
    yield { type: 'result', subtype: 'success' };
  })() as AsyncGenerator<unknown> & { close: () => void };
  messages.close = () => undefined;
  return messages;
}) as unknown as QueryFn;

/** What becomes of the chat about a workflow never saved: it goes with the workflow once that is saved, and goes by itself when unused. */
describe('chats about unsaved workflows (e2e, throwaway Postgres database)', () => {
  let url: string;
  let db: Client;
  let pool: Pool;
  const started: SessionStore[] = [];

  beforeAll(async () => {
    url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    pool = new Pool({ connectionString: url });
  }, 30_000);

  afterAll(async () => {
    for (const sessions of started) sessions.onApplicationShutdown();
    await pool.end();
    await db.end();
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
    await admin.end();
  });

  // An agent that has just started: it knows of no session, as after 30 idle minutes.
  const agent = () => {
    const deadline = new ShutdownDeadline();
    const threads = new ThreadStore(pool, NO_SDK_HOME, deadline);
    const sessions = new SessionStore();
    started.push(sessions);
    const service = new ComposerService(
      { get: () => ({ paramModel: null }) } as unknown as ConfigService<{ env: EnvConfig }, true>,
      sessions,
      threads,
      {} as WorkflowServiceClient,
      new PendingAnswers(),
      silent,
      {
        readAnthropicKey: () => Promise.resolve({ key: 'sk-test', rateLimited: false, callerRefused: false }),
      } as unknown as PlatformKeysClient,
      NO_SDK_HOME,
      deadline,
    );
    const all = async (events: AsyncGenerator<AttachEvent>): Promise<{ id: string; said: string[] }> => {
      let id = '';
      const said: string[] = [];
      for await (const event of events) {
        if (event.event === 'session') id = event.data.session_id;
        if (event.event === 'user_message') said.push(event.data.text);
      }
      await threads.flush();
      return { id, said };
    };
    type About = { workflowId?: string; draftId?: string; sessionId?: string };
    return {
      threads,
      sessions,
      open: ({ workflowId, draftId, sessionId }: About, user = 'ana') =>
        all(
          service.attach(
            { sessionId, workflowId, scratch: workflowId === undefined, draftId, lastSeq: 0 },
            never,
            user,
          ),
        ),
      say: (message: string, { workflowId, draftId, sessionId }: About, user = 'ana') =>
        all(
          service.stream(
            { message, session_id: sessionId, workflow_id: workflowId, draft_id: draftId },
            never,
            { token: null },
            user,
          ),
        ),
    };
  };

  const savedWorkflow = async (): Promise<string> => {
    const id = randomUUID();
    await db.query(`INSERT INTO workflows (id, name) VALUES ($1, 'saved')`, [id]);
    return id;
  };
  const chatsOf = async (column: 'workflow_id' | 'draft_id', id: string): Promise<number> =>
    (await db.query(`SELECT 1 FROM composer_threads WHERE ${column} = $1`, [id])).rows.length;

  it.each([
    [
      'opening its editor',
      (workflowId: string, draftId: string, sessionId: string) =>
        agent().open({ workflowId, draftId, sessionId }),
    ],
    [
      'opening it with no session known here',
      (workflowId: string, draftId: string) => agent().open({ workflowId, draftId }),
    ],
  ])('a saved draft takes its chat along though the agent forgot the session: %s', async (_, reopen) => {
    const [draftId, workflowId] = [randomUUID(), await savedWorkflow()];
    const { id } = await agent().say('build me a digest', { draftId });

    expect((await reopen(workflowId, draftId, id)).said).toEqual(['build me a digest']);
    expect([await chatsOf('workflow_id', workflowId), await chatsOf('draft_id', draftId)]).toEqual([1, 0]);
  });

  it('and so it does with the first message, where the editor was not opened before', async () => {
    const [draftId, workflowId] = [randomUUID(), await savedWorkflow()];
    await agent().say('build me a digest', { draftId });
    await agent().say('now add Slack', { workflowId, draftId });
    expect((await agent().open({ workflowId })).said).toEqual(['build me a digest', 'now add Slack']);
  });

  it("never takes somebody else's chat, nor puts one over the workflow's own", async () => {
    const [draftId, workflowId] = [randomUUID(), await savedWorkflow()];
    await agent().say('mine', { draftId });
    expect((await agent().open({ workflowId, draftId }, 'ben')).said).toEqual([]);
    expect(await chatsOf('draft_id', draftId)).toBe(1);

    await agent().say('about the workflow', { workflowId });
    expect((await agent().open({ workflowId, draftId })).said).toEqual(['about the workflow']);
    expect(await chatsOf('draft_id', draftId)).toBe(1);
  });

  it('a draft that two tabs saved as two workflows leaves each its own chat', async () => {
    const [draftId, first, second] = [randomUUID(), await savedWorkflow(), await savedWorkflow()];
    const one = agent();
    const { id } = await one.say('build me a digest', { draftId });
    await one.open({ workflowId: first, draftId, sessionId: id });

    const inSecond = await one.open({ workflowId: second, draftId, sessionId: id });
    expect([inSecond.said, inSecond.id === id]).toEqual([[], false]);
    await one.say('only for the second', { workflowId: second, draftId, sessionId: id });
    await one.say('still the draft', { draftId, sessionId: id });

    const later = agent();
    expect((await later.open({ workflowId: first })).said).toEqual(['build me a digest']);
    expect((await later.open({ workflowId: second })).said).toEqual(['only for the second']);
    expect((await later.open({ draftId })).said).toEqual(['still the draft']);
  });

  it('one nobody wrote in for 30 days goes, with its session here; a younger one and a saved workflow’s stay', async () => {
    const [old, young, workflowId] = [randomUUID(), randomUUID(), await savedWorkflow()];
    const here = agent();
    const { id } = await here.say('forgotten', { draftId: old });
    await here.say('last month', { draftId: young });
    await here.say('saved', { workflowId });
    const unusedFor = (days: number, column: string, about: string) =>
      db.query(
        `UPDATE composer_threads SET updated_at = now() - make_interval(days => $1) WHERE ${column} = $2`,
        [days, about],
      );
    await unusedFor(31, 'draft_id', old);
    await unusedFor(29, 'draft_id', young);
    await unusedFor(400, 'workflow_id', workflowId);

    await new TranscriptSweeper(here.threads, here.sessions, NO_SDK_HOME).sweep();

    expect([
      await chatsOf('draft_id', old),
      await chatsOf('draft_id', young),
      await chatsOf('workflow_id', workflowId),
    ]).toEqual([0, 1, 1]);
    expect(here.sessions.get(id)).toBeUndefined();
  });

  it('passes over a chat somebody holds, so it never waits with others in hand', async () => {
    const [held, free] = [randomUUID(), randomUUID()];
    const here = agent();
    for (const draftId of [held, free]) await here.say('forgotten', { draftId });
    await db.query(
      `UPDATE composer_threads SET updated_at = now() - interval '31 days' WHERE draft_id = ANY($1)`,
      [[held, free]],
    );
    await db.query('BEGIN');
    await db.query(`SELECT 1 FROM composer_threads WHERE draft_id = $1 FOR UPDATE`, [held]);
    const cleaned = here.threads.deleteUnsavedUnused(30);
    const first = await Promise.race([cleaned, setTimeout(3000, 'waited')]);
    await db.query('COMMIT');
    await cleaned;
    expect(first).toBe(1);
    expect([await chatsOf('draft_id', held), await chatsOf('draft_id', free)]).toEqual([1, 0]);
  });
});
