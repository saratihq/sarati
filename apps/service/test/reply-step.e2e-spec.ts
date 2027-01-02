import { Pool } from 'pg';
import { DataSource } from 'typeorm';

import { RunRecorderService } from '../src/runtime/run-recorder.service';
import { UncleanEnds } from '../src/runtime/unclean-ends';
import { ir, irNode } from './support/golden-docs';
import { edgeOn, HitFixture, MOCK_USER_ID, until } from './support/limits-fixture';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** The service, a process of its own with DBOS on, killed after a run's Reply step has answered. */
describe('a Reply step (e2e, DBOS on)', () => {
  const fixture = new HitFixture();
  let databaseUrl = '';
  let db: Pool;
  let service: ServiceProcess;

  const boot = async () => {
    service = await bootService({ service: THIS_SERVICE, databaseUrl });
  };

  const post = async (
    path: string,
    body: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await fetch(`${service.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  const chat = irNode('trigger', 'orchestr:chat', {});
  const tool = (name: string) =>
    irNode('trigger', 'orchestr:tool_trigger', { tool_name: name, description: name, inputs: [] });
  const reply = (id: string, answer: string) => irNode(id, 'orchestr:respond', { answer });
  const call = (name: string, id: string) =>
    irNode(id, 'http.send_request', { method: 'POST', body: {}, url: `${fixture.base}/${name}/${id}` });

  /** Puts a workflow live and gives its id. */
  const deployed = async (name: string, nodes: unknown[], edges: unknown[]): Promise<string> => {
    const { status, body } = await post('/api/deploy', { workflow_json: { ...ir(nodes, edges), name } });
    expect({ status, body }).toMatchObject({ status: 201 });
    return body.workflow_id as string;
  };

  const ask = (workflowId: string) => post(`/api/chat/${workflowId}/production`, { chatInput: 'Ada' });

  interface Row {
    id: string;
    status: string;
    answered_by: string | null;
  }
  const runWhere = async (where: string, value: unknown): Promise<Row> => {
    const { rows } = await db.query<Row>(
      `SELECT id, status, answered_by FROM runtime_runs WHERE ${where} = $1`,
      [value],
    );
    return rows[0]!;
  };
  const run = (runId: unknown) => runWhere('id', `${MOCK_USER_ID}:${String(runId)}`);
  const ends = (runId: unknown, status: string) =>
    until(async () => (await run(runId)).status === status, `${String(runId)} ${status}`);

  const step = async (id: string, key: string): Promise<{ output: unknown; warnings: string[] | null }> => {
    const { rows } = await db.query<{ output: unknown; warnings: string[] | null }>(
      `SELECT output, warnings FROM runtime_run_steps WHERE run_id = $1 AND step_key = $2`,
      [id, key],
    );
    return rows[0]!;
  };

  beforeAll(async () => {
    await fixture.listen();
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Pool({ connectionString: databaseUrl });
    await boot();
  }, 120_000);

  afterAll(async () => {
    fixture.releaseAll();
    await service.crash();
    await db.end();
    await fixture.close();
  }, 30_000);

  it('answers a chat while its run goes on, and stays the one that did over a restart', async () => {
    const workflow = await deployed(
      'on',
      [chat, reply('soon', 'Hello {{trigger.chatInput}}'), call('on', 'save'), reply('late', 'Saved')],
      [edgeOn('trigger', 'soon'), edgeOn('soon', 'save'), edgeOn('save', 'late')],
    );
    fixture.hold('/on/save');
    const { status, body } = await ask(workflow);
    expect({ status, reply: body.reply }).toEqual({ status: 200, reply: 'Hello Ada' });
    await fixture.untilHit('/on/save');
    expect(await run(body.run_id)).toMatchObject({ status: 'running', answered_by: 'soon' });

    await service.crash();
    await boot();
    await fixture.untilHit('/on/save', 2);
    fixture.release('/on/save');
    await ends(body.run_id, 'completed');
    const { id, answered_by } = await run(body.run_id);
    expect(answered_by).toBe('soon');
    expect(await step(id, 'soon')).toEqual({ output: 'Hello Ada', warnings: null });
    expect(await step(id, 'late')).toEqual({
      output: 'Saved',
      warnings: ['This run had already answered, so nobody gets this reply.'],
    });
  }, 120_000);

  it('keeps the first step that answered on the run, whichever asks after it', async () => {
    const source = await new DataSource({ type: 'postgres', url: databaseUrl }).initialize();
    try {
      const recorder = new RunRecorderService(source, new UncleanEnds(source));
      const id = `${MOCK_USER_ID}:two-ask`;
      await recorder.runStarted(id, 'two-ask', MOCK_USER_ID, { id: 'p', nodes: [] });
      expect(await recorder.runAnswered(id, 'first')).toBe('first');
      expect(await recorder.runAnswered(id, 'second')).toBe('first');
      expect((await run('two-ask')).answered_by).toBe('first');
    } finally {
      await source.destroy();
    }
  }, 30_000);

  it('has answered when a later step fails, and the service goes on', async () => {
    const workflow = await deployed(
      'failing',
      [chat, reply('reply', 'Got it'), call('failing', 'save')],
      [edgeOn('trigger', 'reply'), edgeOn('reply', 'save')],
    );
    fixture.fail('/failing/save');
    const { status, body } = await ask(workflow);
    expect({ status, reply: body.reply }).toEqual({ status: 200, reply: 'Got it' });
    await ends(body.run_id, 'error');
    expect((await run(body.run_id)).answered_by).toBe('reply');
    expect((await fetch(`${service.base}/api/health`)).ok).toBe(true);
  }, 60_000);

  it('gives a chat an empty reply where the run comes to none, never what its last step returned', async () => {
    const workflow = await deployed(
      'none',
      [
        chat,
        irNode('if', 'orchestr:if', { left: '{{trigger.chatInput}}', op: 'eq', right: 'Bob' }),
        reply('reply', 'Hi Bob'),
        irNode('private', 'text.concat', { texts: ['not for visitors'] }),
      ],
      [edgeOn('trigger', 'if'), edgeOn('if', 'reply'), edgeOn('if', 'private', 1)],
    );
    const { status, body } = await ask(workflow);
    expect({ status, reply: body.reply }).toEqual({ status: 200, reply: null });
    expect(await run(body.run_id)).toMatchObject({ status: 'completed', answered_by: null });
  }, 60_000);

  it('fails where it answers with a step it does not wait for, which saving warns of', async () => {
    const saved = async (name: string, from: string) => {
      const { body } = await post('/api/deploy', {
        workflow_json: {
          ...ir(
            [chat, call(name, 'ask'), reply('answer', '{{ask.status}}')],
            [edgeOn('trigger', 'ask'), edgeOn(from, 'answer')],
          ),
          name,
        },
      });
      const codes = (body.warnings as { code: string }[]).map(({ code }) => code);
      return { id: body.workflow_id as string, codes };
    };
    const early = await saved('early', 'trigger');
    expect(early.codes).toEqual(['reply_too_soon']);
    fixture.hold('/early/ask');
    const answer = ask(early.id);
    await until(async () => {
      const { rowCount } = await db.query(
        `SELECT FROM runtime_run_steps s JOIN runtime_runs r ON r.id = s.run_id WHERE r.workflow_id = $1 AND s.status = 'error'`,
        [early.id],
      );
      return rowCount === 1;
    }, 'the reply failed');
    fixture.release('/early/ask');
    const { status, body } = await answer;
    expect(status).toBe(422);
    const { id, answered_by } = await run(body.run_id);
    const { rows } = await db.query(
      `SELECT error FROM runtime_run_steps WHERE run_id = $1 AND step_key = $2`,
      [id, 'answer'],
    );
    expect({ answered_by, rows }).toEqual({
      answered_by: null,
      rows: [{ error: 'Reference {{ask.status}} points at unknown step "ask"' }],
    });

    const after = await saved('after', 'ask');
    expect(after.codes).toEqual([]);
    expect((await ask(after.id)).body.reply).toBe(200);
  }, 60_000);

  it('answers a call by key or agent at once, and says that the run goes on', async () => {
    const workflow = await deployed(
      'invoked',
      [tool('invoked'), reply('reply', 'On it'), call('invoked', 'work')],
      [edgeOn('trigger', 'reply'), edgeOn('reply', 'work')],
    );
    fixture.hold('/invoked/work');
    const { body } = await post(`/api/workflows/${workflow}/invoke`, { arguments: {}, await_ms: 20_000 });
    expect(body).toMatchObject({ status: 'answered', output: 'On it' });
    expect((await run(body.run_id)).status).toBe('running');
    fixture.release('/invoked/work');
    await ends(body.run_id, 'completed');
  }, 60_000);

  /** A workflow another calls: it asks and replies, or replies otherwise where it can't ask, and works on. */
  const called = async (name: string): Promise<string> => {
    const child = await deployed(
      name,
      [
        tool(name),
        call(name, 'ask'),
        reply('found', 'Found it'),
        reply('sorry', 'Not found'),
        call(name, 'work'),
      ],
      [
        edgeOn('trigger', 'ask'),
        edgeOn('ask', 'found'),
        edgeOn('ask', 'sorry', 0, 'error'),
        edgeOn('found', 'work'),
        edgeOn('sorry', 'work'),
      ],
    );
    const document = ir(
      [
        irNode('call', 'orchestr:call_workflow', { workflow_id: child }),
        irNode('say', 'text.concat', { texts: ['told: ', '{{call}}'], separator: '' }),
      ],
      [edgeOn('call', 'say')],
    );
    fixture.hold(`/${name}/work`);
    expect((await post('/api/runs/async', { run_id: name, workflow_ir: document })).status).toBeLessThan(300);
    await fixture.untilHit(`/${name}/work`);
    return name;
  };
  const child = (name: string) => runWhere('parent_run_id', `${MOCK_USER_ID}:${name}`);

  it('answers a workflow that calls it with what the attempt that ended said, not one a crash cut off', async () => {
    const name = await called('again');
    expect(await child(name)).toMatchObject({ status: 'running', answered_by: 'found' });
    expect((await run(name)).status).toBe('running');
    await service.crash();
    fixture.fail('/again/ask');
    await boot();
    await fixture.untilHit('/again/work', 2);
    fixture.release('/again/work');
    await ends(name, 'completed');
    expect(await child(name)).toMatchObject({ status: 'completed', answered_by: 'sorry' });
    expect((await step((await run(name)).id, 'say')).output).toBe('told: Not found');
  }, 120_000);

  it('fails the step that calls it where it fails after it has answered', async () => {
    const name = await called('broken');
    await service.crash();
    fixture.fail('/broken/work');
    fixture.release('/broken/work');
    await boot();
    await ends(name, 'error');
    expect(await child(name)).toMatchObject({ status: 'error', answered_by: 'found' });
    expect((await step((await run(name)).id, 'call')).output).toBeNull();
  }, 120_000);
});
