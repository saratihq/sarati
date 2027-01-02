import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import request from 'supertest';

import { TEAM_SCOPES } from '../src/auth/scopes';
import { NOT_RESUMED_STEP_ERROR } from '../src/runs/run-failure';
import { CANCELLED_STEP_ERROR } from '../src/runtime/run-recorder.service';
import { addMember, insertAccount, type Account } from './support/accounts';
import { insertAgent, insertAgentToken, insertApiKey } from './support/api-keys';
import { bootDeletionApp } from './support/deletion-harness';
import { callWithKey, type ToolAnswer } from './support/mcp-key';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'team-runs-e2e-secret-key-long-enough';
const ONLY_THEIRS =
  'Assistants in a team workspace see only the runs that your own assistants and keys started';
/** What a step returned that is not its workflow's answer, and what an app said as it failed. */
const HIDDEN = 'customer-4711';
const APP_TEXT = 'vendor-said-4712';

const node = (id: string, name: string, node_type: string, parameters: Record<string, unknown> = {}) => ({
  id,
  name,
  node_type,
  type_version: 1,
  parameters,
  position: { x: 0, y: 0 },
  metadata: {},
});
const say = (id: string, name: string, text: string) =>
  node(id, name, 'text.concat', { texts: [text], separator: '' });
const failing = (more: Record<string, unknown> = {}) =>
  node('invoice', 'Send invoice', 'orchestr:code', {
    language: 'js',
    code: `throw new Error('${APP_TEXT}');`,
    ...more,
  });
const calls = (id: string) => node('call', 'Call the other', 'orchestr:call_workflow', { workflow_id: id });

/** A workflow agents and other workflows may call: `steps`, one after the other. */
const callable = (name: string, ...steps: ReturnType<typeof node>[]): Record<string, unknown> => {
  const trigger = node('trigger', 'Start', 'orchestr:tool_trigger', {
    tool_name: name,
    description: `Runs ${name}`,
    inputs: [],
  });
  return {
    version: '1.0',
    name,
    description: '',
    nodes: [trigger, ...steps],
    edges: steps.map((step, i) => ({
      id: `e${i}`,
      source_node_id: i === 0 ? 'trigger' : steps[i - 1]!.id,
      source_port: 0,
      target_node_id: step.id,
      target_port: 0,
      port_type: 'main',
    })),
    settings: { execution_order: 'v1', extra: {} },
    metadata: { engine: 'orchestr' },
  };
};

/** What a key or agent of a team workspace sees of runs: section by section, for the list and for one run, over REST and MCP. */
describe('a team workspace’s keys and agents and its runs (e2e, real MCP client, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let baseUrl = '';
  let owner: Account;
  let colleague: Account;
  let team = '';
  /** Starts the runs, and may not use accounts. */
  let starter = '';
  /** Another key of the same person, which may only look. */
  let onlooker = '';
  /** Two more: one may call workflows too, the other may use accounts, which shows it another key's dry runs. */
  let caller = '';
  let reader = '';
  let agent = '';
  let agentId = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (bearer: string, r: request.Test): request.Test =>
    r.set('X-Org-Id', team).set('Authorization', `Bearer ${bearer}`);
  const deploy = async (doc: Record<string, unknown>): Promise<string> =>
    (await as(owner.session, http().post('/api/deploy')).send({ workflow_json: doc }).expect(201)).body
      .workflow_id as string;
  const invoke = (bearer: string, id: string): request.Test =>
    as(bearer, http().post(`/api/workflows/${id}/invoke`)).send({});
  const read = (bearer: string, runId: string): request.Test => as(bearer, http().get(`/api/runs/${runId}`));
  const stepOutput = (bearer: string, runId: string, stepKey: string): request.Test =>
    as(bearer, http().get(`/api/runs/${runId}/step-output`)).query({ step_key: stepKey });
  const loopRounds = (bearer: string, runId: string): request.Test =>
    as(bearer, http().post(`/api/runs/${runId}/loop-rounds`)).send({ loop: 'each', rounds: [0] });
  const readByTool = (bearer: string, runId: string): Promise<ToolAnswer> =>
    callWithKey(baseUrl, bearer, 'orchestr_get_run', { run_id: runId, include_step_outputs: true });
  const list = async (
    bearer: string,
    workflowId?: string,
  ): Promise<{ runs: { run_id: string; error: string | null }[]; note?: string }> =>
    (await as(bearer, http().get(`/api/runs${workflowId ? `?workflow_id=${workflowId}` : ''}`)).expect(200))
      .body;
  const listed = async (bearer: string, workflowId?: string): Promise<string[]> =>
    (await list(bearer, workflowId)).runs.map((run) => run.run_id);
  const dryRun = async (bearer: string, doc: Record<string, unknown>): Promise<string> => {
    const answer = await callWithKey(baseUrl, bearer, 'orchestr_test_workflow', { workflow_ir: doc });
    return answer.structuredContent!.run_id as string;
  };
  const runOf = async (workflowId: string): Promise<string> =>
    (await db.query(`SELECT run_id FROM runtime_runs WHERE workflow_id = $1`, [workflowId])).rows[0].run_id;
  const keyOf = (person: Account, scopes: string[]): Promise<string> =>
    insertApiKey(db, person.id, team, { scopes });

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.DBOS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    // Agent sign-in is on, and its tokens are for `/mcp` there: what `insertAgent` writes.
    process.env.PUBLIC_BASE_URL = 'http://127.0.0.1';
    db = new Client({ connectionString: process.env.DATABASE_URL });
    await db.connect();
    owner = await insertAccount(db, 'owner', SECRET_KEY);
    colleague = await insertAccount(db, 'colleague', SECRET_KEY);
    app = await bootDeletionApp([]);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    team = (
      await request(app.getHttpServer())
        .post('/api/orgs')
        .set('Authorization', `Bearer ${owner.session}`)
        .send({ name: 'Team' })
        .expect(201)
    ).body.id as string;
    await addMember(db, team, colleague.id, 'member');
    starter = await keyOf(owner, ['workflow:view', 'workflow:call', 'run:preview']);
    onlooker = await keyOf(owner, ['workflow:view']);
    caller = await keyOf(owner, ['workflow:view', 'workflow:call']);
    reader = await keyOf(owner, ['workflow:view', 'connection:use']);
    ({ id: agentId, token: agent } = await insertAgent(db, owner.id, team, {
      scopes: ['workflow:view', 'workflow:call', 'run:preview'],
    }));
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
    delete process.env.PUBLIC_BASE_URL;
  }, 60_000);

  it('sees the runs its person’s keys and agents started, and says so on every list', async () => {
    const id = await deploy(callable('mine', say('say', 'Say', 'hi')));
    const byKey = (await invoke(starter, id).expect(200)).body.run_id as string;
    const byAgent = (await callWithKey(baseUrl, agent, 'mine')).structuredContent!.run_id as string;

    for (const bearer of [starter, onlooker]) {
      expect((await listed(bearer, id)).toSorted()).toEqual([byKey, byAgent].toSorted());
      for (const runId of [byKey, byAgent]) await read(bearer, runId).expect(200);
    }
    expect((await readByTool(agent, byKey)).structuredContent).toMatchObject({ run_id: byKey });
    const unused = await deploy(callable('unused', say('say', 'Say', 'hi')));
    expect(await list(starter, unused)).toEqual({ runs: [], note: `${ONLY_THEIRS}.` });
    expect((await list(starter, id)).note).toBe(`${ONLY_THEIRS}.`);
  });

  it('is refused those a person, a trigger or a review’s test started, and one that doesn’t say', async () => {
    const doc = callable('others', say('say', 'Say', 'hi'));
    const id = await deploy(doc);
    const byPerson = (await invoke(owner.session, id).expect(200)).body.run_id as string;
    const hooked = {
      ...doc,
      nodes: [
        node('trigger', 'Start', 'orchestr:webhook'),
        ...(doc.nodes as ReturnType<typeof node>[]).slice(1),
      ],
    };
    const byWebhook = await deploy(hooked);
    await http().post(`/api/hooks/${byWebhook}/production`).send({ who: HIDDEN }).expect(202);
    const at = `/api/workflows/${id}`;
    await as(owner.session, http().post(`${at}/branches`))
      .send({ name: 'change' })
      .expect(201);
    await as(owner.session, http().post(`${at}/commit`))
      .send({ workflow_json: callable('others', say('say', 'Say', 'changed')), branch: 'change' })
      .expect(201);
    const review = (
      await as(owner.session, http().post(`${at}/reviews`))
        .send({ source_branch: 'change', title: 'Change it' })
        .expect(201)
    ).body.id as string;
    const tested = await as(owner.session, http().post(`${at}/reviews/${review}/test`))
      .send({})
      .expect(201);
    const old = (await invoke(starter, id).expect(200)).body.run_id as string;
    await db.query(`UPDATE runtime_runs SET started_by_kind = NULL, started_by_id = NULL WHERE run_id = $1`, [
      old,
    ]);

    const refused = [byPerson, await runOf(byWebhook), tested.body.head.run_id as string, old];
    for (const runId of refused) {
      expect((await read(starter, runId).expect(403)).body).toMatchObject({
        detail: ONLY_THEIRS,
        code: 'not_your_agents_run',
      });
      expect((await stepOutput(starter, runId, 'say').expect(403)).body.code).toBe('not_your_agents_run');
      const answer = await readByTool(agent, runId);
      expect([answer.isError, answer.content[0]!.text]).toEqual([true, expect.stringContaining(ONLY_THEIRS)]);
      expect(await listed(starter)).not.toContain(runId);
      await read(owner.session, runId).expect(200);
    }
  });

  it('is told of a colleague’s run, and of one there is no record of, that there is none', async () => {
    const id = await deploy(callable('theirs', say('say', 'Say', 'hi')));
    const theirs = await keyOf(colleague, ['workflow:view', 'workflow:call']);
    const runId = (await invoke(theirs, id).expect(200)).body.run_id as string;
    for (const one of [runId, `${colleague.id}:${runId}`, 'no-such-run']) {
      expect((await read(starter, one)).body).toMatchObject({ status: 'not_found', steps: [] });
      expect((await readByTool(starter, one)).content[0]!.text).toContain('not found');
    }
    expect(await listed(starter, id)).toEqual([]);
    expect(await listed(theirs, id)).toEqual([runId]);
  });

  it('is told what a workflow it called answered, and nothing its steps returned', async () => {
    const id = await deploy(
      callable('answers', say('look', 'Look up', HIDDEN), say('say', 'Say', 'all done')),
    );
    const direct = (await invoke(starter, id).expect(200)).body;
    expect(direct).toMatchObject({ status: 'completed', output: 'all done' });
    const byAgent = (await callWithKey(baseUrl, agent, 'answers')).structuredContent!.run_id as string;

    const run = (await read(starter, direct.run_id).expect(200)).body;
    expect(run).toMatchObject({
      status: 'completed',
      output: 'all done',
      failed_node_id: null,
      steps: [],
      workflow_name: 'answers',
      note: expect.stringContaining('not what its steps returned'),
    });
    const seen: unknown[] = [run, await list(starter, id)];
    for (const [bearer, runId] of [
      [starter, direct.run_id],
      [agent, byAgent],
      [await insertAgentToken(db, agentId), byAgent],
    ] as const) {
      const tool = await readByTool(bearer, runId);
      expect(tool.structuredContent).toMatchObject({
        status: 'completed',
        result: 'all done',
        steps: [],
        warnings: [],
        step_outputs_included: false,
      });
      seen.push(tool);
    }
    // Asked for without what its steps returned, a run still says what it answered.
    const { body: brief } = await as(starter, http().get(`/api/runs/${direct.run_id}?step_outputs=false`));
    expect(brief).toMatchObject({ status: 'completed', output: 'all done', steps: [] });
    const unasked = await callWithKey(baseUrl, agent, 'orchestr_get_run', { run_id: byAgent });
    expect(unasked.structuredContent).toMatchObject({ status: 'completed', result: 'all done', steps: [] });
    for (const step of ['look', 'say']) {
      const { body } = await stepOutput(starter, direct.run_id, step).expect(403);
      expect(body).toEqual({ detail: run.note, code: 'steps_not_shown' });
    }
    expect(JSON.stringify([...seen, brief, unasked])).not.toContain(HIDDEN);
    expect((await stepOutput(owner.session, direct.run_id, 'look').expect(200)).body.output).toBe(HIDDEN);
  });

  it('is told what a Reply step answered, also of a run that then failed, and nothing its steps returned', async () => {
    const reply = node('reply', 'Reply', 'orchestr:respond', { answer: 'On it' });
    const id = await deploy(callable('replies', say('look', 'Look up', HIDDEN), reply, failing()));
    const { run_id: runId, ...answer } = (await invoke(starter, id).expect(200)).body;
    expect(answer).toEqual({ status: 'answered', output: 'On it' });
    let run: Record<string, unknown> = {};
    for (let i = 0; i < 200 && run.status !== 'error'; i++) {
      run = (await read(starter, runId).expect(200)).body;
    }
    expect(run).toMatchObject({ status: 'error', output: 'On it', failed_node_id: 'invoice', steps: [] });
    const tool = await readByTool(starter, runId);
    expect(tool.structuredContent).toMatchObject({ status: 'error', result: 'On it', steps: [] });
    expect(JSON.stringify([run, tool])).not.toContain(HIDDEN);
    expect((await read(onlooker, runId).expect(200)).body).not.toHaveProperty('output');
  });

  it('is told only how it ended of a real run another key or agent started, whatever it may do itself', async () => {
    const id = await deploy(callable('outlined', say('say', 'Say', HIDDEN)));
    const runId = (await invoke(starter, id).expect(200)).body.run_id as string;
    const all = await keyOf(owner, Object.keys(TEAM_SCOPES));
    for (const bearer of [onlooker, caller, reader, all]) {
      const run = (await read(bearer, runId).expect(200)).body;
      expect(run).toMatchObject({
        status: 'completed',
        failed_node_id: null,
        steps: [],
        note: 'In a team workspace only the key or assistant that started this run sees more than how it ended.',
      });
      expect(run).not.toHaveProperty('output');
      const refused = { detail: run.note, code: 'steps_not_shown' };
      expect((await stepOutput(bearer, runId, 'say').expect(403)).body).toEqual(refused);
      expect((await loopRounds(bearer, runId).expect(403)).body).toEqual(refused);
      expect(run).not.toHaveProperty('loop_names');
      expect(run).not.toHaveProperty('loops_ended');
      const tool = await readByTool(bearer, runId);
      expect(tool.structuredContent).toMatchObject({ status: 'completed', steps: [] });
      expect(JSON.stringify([run, tool, await list(bearer, id)])).not.toContain(HIDDEN);
    }
    const other = await readByTool(agent, runId);
    expect(other.structuredContent).toMatchObject({ status: 'completed', steps: [] });
    expect(other.structuredContent).not.toHaveProperty('result');
  });

  it('is told which step failed, never what the app said: in the answer to its call over REST and MCP, in the run and in the list', async () => {
    const id = await deploy(callable('fails', say('look', 'Look up', HIDDEN), failing()));
    const direct = (await invoke(starter, id).expect(400)).body;
    expect(direct).toMatchObject({
      detail: 'Step "Send invoice" failed',
      code: 'run_failed',
      failed_node_id: 'invoice',
      run_id: expect.any(String),
    });
    const overMcp = await callWithKey(baseUrl, agent, 'fails');
    expect([overMcp.isError, overMcp.content[0]!.text]).toEqual([
      true,
      expect.stringContaining('Step "Send invoice" failed'),
    ]);

    const seen: unknown[] = [direct, overMcp];
    for (const bearer of [starter, caller, onlooker]) {
      const run = (await read(bearer, direct.run_id).expect(200)).body;
      expect(run).toMatchObject({
        status: 'error',
        error: 'Step "Send invoice" failed',
        failed_node_id: 'invoice',
        steps: [],
      });
      const tool = await readByTool(bearer, direct.run_id);
      expect(tool.structuredContent).toMatchObject({
        error: 'Step "Send invoice" failed',
        failed_node_id: 'invoice',
      });
      const all = await list(bearer, id);
      expect(all.runs.map((r) => r.error)).toEqual([
        'Step "Send invoice" failed',
        'Step "Send invoice" failed',
      ]);
      seen.push(run, tool, all);
    }
    expect(JSON.stringify(seen)).not.toContain(APP_TEXT);
    expect(JSON.stringify(seen)).not.toContain(HIDDEN);
  });

  it('is not told why the last step failed when the workflow goes on past it', async () => {
    const id = await deploy(callable('goes_on', failing({ onError: 'continue' })));
    const direct = (await invoke(starter, id).expect(200)).body;
    expect(direct.output).toMatchObject({ __errored: true });
    const run = (await read(starter, direct.run_id).expect(200)).body;
    expect(run.output).toEqual(direct.output);
    expect(JSON.stringify([direct, run, await callWithKey(baseUrl, agent, 'goes_on')])).not.toContain(
      APP_TEXT,
    );
  });

  it('is told of the first step that failed for good, not of one the workflow went on past or one stopped by the end', async () => {
    const id = await deploy(
      callable('fails_late', failing({ onError: 'continue' }), say('look', 'Look up', HIDDEN), {
        ...failing(),
        id: 'charge',
        name: 'Charge card',
      }),
    );
    const runId = (await invoke(starter, id).expect(400)).body.run_id as string;
    const scoped = `${owner.id}:${runId}`;
    const told = async (): Promise<unknown[]> => {
      const { body } = await read(starter, runId).expect(200);
      return [body.failed_node_id, body.error, (await list(onlooker, id)).runs[0]!.error];
    };
    const charge = ['charge', 'Step "Charge card" failed', 'Step "Charge card" failed'];
    expect(await told()).toEqual(charge);

    const nextTo = (key: string, seconds: number, error: string): Promise<unknown> =>
      db.query(
        `INSERT INTO runtime_run_steps (id, run_id, step_key, node_id, kind, status, error, started_at)
         SELECT gen_random_uuid(), run_id, $2, 'look', kind, 'error', $4, started_at + make_interval(secs => $3)
           FROM runtime_run_steps WHERE run_id = $1 AND step_key = 'charge'`,
        [scoped, key, seconds, error],
      );
    await nextTo('later', 5, APP_TEXT);
    await nextTo('stopped', -5, NOT_RESUMED_STEP_ERROR);
    await nextTo('cancelled', -5, CANCELLED_STEP_ERROR);
    expect(await told()).toEqual(charge);
    await nextTo('earlier', -5, APP_TEXT);
    expect(await told()).toEqual(['look', 'Step "Look up" failed', 'Step "Look up" failed']);
  });

  it('is not told the start of an answer too long to keep, which can hold what other steps returned', async () => {
    const agentLike = node('think', 'Think', 'orchestr:code', {
      language: 'js',
      code: `return { steps: [{ step_index: 0, kind: 'tool', output: '${HIDDEN}' }], usage: {}, text: 'a'.repeat(20000) };`,
    });
    const rounds = callable(
      'rounds',
      node('each', 'Each', 'orchestr:loop', { items: JSON.stringify(Array(400).fill('x')) }),
    );
    const looped = {
      ...rounds,
      nodes: [
        ...(rounds.nodes as unknown[]),
        say('look', 'Look up', HIDDEN),
        say('end', 'End', 'a'.repeat(30)),
      ],
      edges: [
        ...(rounds.edges as unknown[]),
        ...[
          ['each', 'look'],
          ['look', 'end'],
        ].map(([from, to]) => ({
          id: `${from}-${to}`,
          source_node_id: from,
          source_port: 0,
          target_node_id: to,
          target_port: 0,
          port_type: 'main',
        })),
      ],
    };
    for (const doc of [callable('long_agent', agentLike), looped]) {
      const id = await deploy(doc);
      const direct = (await invoke(starter, id).expect(200)).body;
      expect(direct.output).toEqual(expect.anything());
      const run = (await read(starter, direct.run_id).expect(200)).body;
      expect(run).not.toHaveProperty('output');
      expect(run).toMatchObject({ status: 'completed', note: expect.stringContaining('too long to keep') });
      const byTool = await readByTool(starter, direct.run_id);
      expect(byTool.structuredContent).toMatchObject({ status: 'completed', note: run.note });
      expect(JSON.stringify([direct, run, byTool])).not.toContain(HIDDEN);
      expect((await read(owner.session, direct.run_id).expect(200)).text).toContain(HIDDEN);
    }
  });

  it('knows the workspace’s variables by name and type, and a value only where it is shown what the steps returned', async () => {
    const LIVE = 'channel-of-production-4714';
    const MINE = 'channel-of-default-4715';
    const { environments } = (await as(owner.session, http().get('/api/environments')).expect(200)).body as {
      environments: { id: string; name: string }[];
    };
    const production = environments.find((env) => env.name === 'production')!.id;
    await as(owner.session, http().post('/api/variables'))
      .send({ name: 'channel', type: 'text', default_value: MINE, values: { [production]: LIVE } })
      .expect(201);
    const doc = callable('told', say('post', 'Post', 'to {{$vars.channel}}'), say('end', 'End', 'posted'));
    const id = await deploy(doc);

    for (const bearer of [starter, onlooker, caller, reader]) {
      const { body, text } = await as(bearer, http().get('/api/variables')).expect(403);
      expect([body.code, text.includes(MINE), text.includes(LIVE)]).toEqual([
        'closed_to_team_keys',
        false,
        false,
      ]);
      const context = await callWithKey(baseUrl, bearer, 'orchestr_context');
      expect(context.structuredContent).toMatchObject({ variables: [{ name: 'channel', type: 'text' }] });
      expect(JSON.stringify(context)).not.toMatch(new RegExp(`${MINE}|${LIVE}`));
    }

    const real = (await invoke(starter, id).expect(200)).body;
    expect(real).toMatchObject({ status: 'completed', output: 'posted' });
    const whole = await read(owner.session, real.run_id).expect(200);
    expect(whole.body).toMatchObject({ variables: { channel: LIVE }, outputs: { post: `to ${LIVE}` } });
    for (const bearer of [starter, onlooker, reader]) {
      const { body } = await read(bearer, real.run_id).expect(200);
      const byTool = (await readByTool(bearer, real.run_id)).structuredContent;
      expect([Object.hasOwn(body, 'variables'), Object.hasOwn(byTool!, 'variables')]).toEqual([false, false]);
      expect(JSON.stringify([real, body, byTool])).not.toContain(LIVE);
    }

    const dry = await dryRun(starter, doc);
    for (const bearer of [starter, reader]) {
      const { body } = await read(bearer, dry).expect(200);
      expect(body).toMatchObject({ variables: { channel: MINE }, outputs: { post: `to ${MINE}` } });
      expect((await readByTool(bearer, dry)).structuredContent).toMatchObject({
        variables: { channel: MINE },
      });
    }
    const outline = await read(onlooker, dry).expect(200);
    expect([Object.hasOwn(outline.body, 'variables'), outline.text.includes(MINE)]).toEqual([false, false]);
  });

  it('is told Sarati’s own reasons as they are: a limit, a refusal before any step, no published version', async () => {
    const id = await deploy(callable('limited', failing()));
    const runId = (await invoke(starter, id).expect(400)).body.run_id as string;
    const limit =
      'Run limit reached: this run took 5 steps, the most one run may take in this workspace. An operator can raise RUN_MAX_STEPS.';
    await db.query(`UPDATE runtime_runs SET error = $2 WHERE run_id = $1`, [runId, limit]);
    expect((await read(starter, runId).expect(200)).body.error).toBe(limit);
    expect((await list(onlooker, id)).runs[0]!.error).toBe(limit);

    const refused = `Workflow can't run: it holds a step no app offers`;
    await db.query(`UPDATE runtime_runs SET error = $2 WHERE run_id = $1`, [runId, refused]);
    expect((await read(starter, runId).expect(200)).body.error).toBe('Step "Send invoice" failed');
    await db.query(
      `DELETE FROM runtime_run_steps WHERE run_id = (SELECT id FROM runtime_runs WHERE run_id = $1)`,
      [runId],
    );
    expect((await read(starter, runId).expect(200)).body.error).toBe(refused);
    expect((await list(starter, id)).runs[0]!.error).toBe(refused);

    await db.query(`UPDATE runtime_runs SET error = $2 WHERE run_id = $1`, [runId, APP_TEXT]);
    expect((await read(starter, runId).expect(200)).body.error).toBe(
      'The run did not finish. Someone signed in can see why.',
    );

    const proposer = await keyOf(owner, ['workflow:propose', 'workflow:call']);
    const made = await callWithKey(baseUrl, proposer, 'orchestr_create_workflow', {
      name: 'unpublished',
      workflow_ir: callable('unpublished', say('say', 'Say', 'hi')),
    });
    const { workflow_id: unpublished } = made.structuredContent as { workflow_id: string };
    expect((await invoke(proposer, unpublished).expect(409)).body).toMatchObject({
      code: 'not_published',
      detail: expect.stringContaining('has no version published to production'),
    });
  });

  it('is not shown a run that a workflow it called started: not by its id, in the list, or from the run above it', async () => {
    const inner = await deploy(callable('inner', say('say', 'Say', HIDDEN)));
    const outer = await deploy(callable('outer', calls(inner), say('say', 'Say', 'all done')));
    const runId = (await invoke(starter, outer).expect(200)).body.run_id as string;
    const below = await runOf(inner);

    for (const bearer of [starter, caller, onlooker]) {
      expect((await read(bearer, below)).body).toMatchObject({ status: 'not_found' });
      expect((await stepOutput(bearer, below, 'say').expect(404)).text).not.toContain(HIDDEN);
      expect((await readByTool(bearer, below)).content[0]!.text).toContain('not found');
      expect(await listed(bearer)).not.toContain(below);
      expect(await listed(bearer, inner)).toEqual([]);
      expect((await read(bearer, runId).expect(200)).body).toMatchObject({ calls: [], called_by: null });
    }
    expect((await read(owner.session, below).expect(200)).body.called_by).toMatchObject({ run_id: runId });
  });

  it('sees a dry run it started whole, and the runs below it, and so does another key that may use accounts', async () => {
    const inner = await deploy(callable('dry_inner', say('say', 'Say', HIDDEN)));
    const runId = await dryRun(starter, callable('dry', calls(inner), failing()));
    const below = await runOf(inner);

    for (const bearer of [starter, reader]) {
      const run = (await read(bearer, runId).expect(200)).body;
      expect(run.error).toContain(APP_TEXT);
      expect(run.steps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ node_id: 'call', output: expect.anything() }),
          expect.objectContaining({ node_id: 'invoice', error: expect.stringContaining(APP_TEXT) }),
        ]),
      );
      expect(run.calls).toEqual([expect.objectContaining({ run_id: below })]);
      expect(run).not.toHaveProperty('note');
      const { body: brief, text } = await as(bearer, http().get(`/api/runs/${below}?step_outputs=false`));
      expect(brief).not.toHaveProperty('outputs');
      expect(brief.steps).toEqual([expect.objectContaining({ name: 'Say', has_output: true })]);
      expect(text).not.toContain(HIDDEN);
      expect((await stepOutput(bearer, below, 'say').expect(200)).body.output).toBe(HIDDEN);
      expect((await read(bearer, below).expect(200)).body).toMatchObject({
        outputs: { say: HIDDEN },
        called_by: { run_id: runId },
      });
      expect((await list(bearer, inner)).runs).toEqual([expect.objectContaining({ run_id: below })]);
      expect((await readByTool(bearer, runId)).structuredContent).toMatchObject({
        step_outputs_included: true,
      });
    }

    for (const bearer of [onlooker, caller]) {
      const seen = [
        (await read(bearer, runId).expect(200)).body,
        (await read(bearer, below).expect(200)).body,
        await readByTool(bearer, runId),
        await list(bearer),
      ];
      expect(seen[0]).toMatchObject({
        status: 'error',
        error: 'Step "Send invoice" failed',
        steps: [],
        calls: [],
        note: expect.stringContaining('"connection:use"'),
      });
      expect(seen[0]).not.toHaveProperty('output');
      for (const [ref, step] of [
        [runId, 'invoice'],
        [below, 'say'],
      ] as const) {
        const { body } = await stepOutput(bearer, ref, step).expect(403);
        expect(body).toEqual({ detail: seen[0].note, code: 'steps_not_shown' });
      }
      expect(JSON.stringify(seen)).not.toContain(HIDDEN);
      expect(JSON.stringify(seen)).not.toContain(APP_TEXT);
    }
  });

  it('starts a dry run it names no payload for with none, never with what a real run was started with', async () => {
    const echo = node('echo', 'Echo', 'orchestr:code', {
      language: 'js',
      code: 'return { got: trigger ?? null };',
    });
    const id = await deploy({
      ...callable('hooked', echo),
      nodes: [node('trigger', 'Start', 'orchestr:webhook'), echo],
    });
    await http().post(`/api/hooks/${id}/production`).send({ who: HIDDEN }).expect(202);
    const real = await runOf(id);
    let run = (await read(owner.session, real).expect(200)).body;
    while (run.status === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 50));
      run = (await read(owner.session, real).expect(200)).body;
    }
    expect(run.status).toBe('completed');
    expect(JSON.stringify(run)).toContain(HIDDEN);

    const all = await keyOf(owner, ['workflow:view', 'workflow:call', 'run:preview', 'connection:use']);
    for (const bearer of [starter, all]) {
      const test = (more: Record<string, unknown>): Promise<ToolAnswer> =>
        callWithKey(baseUrl, bearer, 'orchestr_test_workflow', { workflow_id: id, ...more });
      const empty = await test({});
      expect(empty.structuredContent).toMatchObject({ status: 'completed', dry_run: true });
      const dry = (await read(bearer, empty.structuredContent!.run_id as string).expect(200)).body;
      expect(dry.steps).toEqual([expect.objectContaining({ node_id: 'echo', output: { got: null } })]);
      expect(JSON.stringify([empty, dry])).not.toContain(HIDDEN);
      expect(JSON.stringify(await test({ trigger_payload: { who: 'named-by-it' } }))).toContain(
        'named-by-it',
      );
      expect(
        (await as(bearer, http().get(`/api/runs/samples?workflow_id=${id}`)).expect(403)).body.code,
      ).toBe('closed_to_team_keys');
    }
  });

  it('is told that a real run waits for somebody, not until when or who answered', async () => {
    const wait = node('ask', 'Ask', 'orchestr:wait_for_event', { topic: 'approve', timeout_ms: 60_000 });
    const id = await deploy(callable('asks', wait, say('say', 'Say', 'went on')));
    const until = async (runId: string, status: string): Promise<Record<string, unknown>> => {
      let run = (await read(owner.session, runId).expect(200)).body;
      for (let i = 0; run.status !== status && i < 100; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        run = (await read(owner.session, runId).expect(200)).body;
      }
      expect(run.status).toBe(status);
      return run;
    };
    const started = await as(starter, http().post(`/api/workflows/${id}/invoke`)).send({ await_ms: 0 });
    const runId = started.body.run_id as string;
    expect((await until(runId, 'waiting')).waiting).toEqual({
      kind: 'event',
      until: expect.any(String) as string,
    });
    for (const bearer of [starter, onlooker]) {
      const parked = (await read(bearer, runId).expect(200)).body;
      expect(parked).toMatchObject({ status: 'waiting', steps: [] });
      expect(parked.waiting).toEqual({ kind: 'event', until: null });
    }

    await as(colleague.session, http().post(`/api/runs/${encodeURIComponent(`${owner.id}:${runId}`)}/events`))
      .send({ topic: 'approve', payload: { who: HIDDEN } })
      .expect(200);
    expect(await until(runId, 'completed')).toMatchObject({
      decided_by: { id: colleague.id },
      decided_at: expect.any(String) as string,
    });
    for (const bearer of [starter, onlooker]) {
      const { body, text } = await read(bearer, runId).expect(200);
      expect(body).toMatchObject({
        status: 'completed',
        waiting: null,
        decided_by: null,
        decided_at: null,
        unattributed_decision: null,
      });
      for (const hidden of [HIDDEN, colleague.id]) expect(text).not.toContain(hidden);
    }
  });

  it('leaves a person’s and a personal key’s view of runs as it was', async () => {
    const doc = callable('personal', say('look', 'Look up', HIDDEN), failing());
    const mine = (r: request.Test, bearer: string): request.Test =>
      r.set('X-Org-Id', owner.personalOrg).set('Authorization', `Bearer ${bearer}`);
    const id = (
      await mine(http().post('/api/deploy'), owner.session).send({ workflow_json: doc }).expect(201)
    ).body.workflow_id as string;
    const personal = await insertApiKey(db, owner.id, owner.personalOrg, {
      scopes: ['workflow:read', 'workflow:invoke'],
    });
    const failed = (
      await mine(http().post(`/api/workflows/${id}/invoke`), personal)
        .send({})
        .expect(400)
    ).body;
    expect(failed.detail).toContain(APP_TEXT);
    for (const bearer of [personal, owner.session]) {
      const run = (await mine(http().get(`/api/runs/${failed.run_id}`), bearer).expect(200)).body;
      expect(run.error).toContain(APP_TEXT);
      expect(run.steps).toHaveLength(2);
      for (const added of ['output', 'note', 'failed_node_id']) expect(run).not.toHaveProperty(added);
      const all = (await mine(http().get(`/api/runs?workflow_id=${id}`), bearer).expect(200)).body;
      expect(Object.keys(all)).toEqual(['runs']);
      expect(all.runs[0].error).toContain(APP_TEXT);
    }
  });
});
