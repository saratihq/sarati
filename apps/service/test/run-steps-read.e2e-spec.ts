import { randomUUID } from 'node:crypto';

import request from 'supertest';

import { chain, edgeOn, bootLimitsApp, type LimitsApp, MOCK_USER_ID } from './support/limits-fixture';
import { ECHO_CHILD, ir, irNode } from './support/golden-docs';

const TEST_FERNET_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

type Step = Record<string, unknown> & { step_key: string; node_id: string };

const named = (name: string, node: ReturnType<typeof irNode>) => ({ ...node, name });
const code = (id: string, name: string, js: string, more: Record<string, unknown> = {}) =>
  named(name, irNode(id, 'orchestr:code', { language: 'js', code: js, ...more }));

/** How a run's steps read back: by the names they had, and without what they returned unless asked. */
describe("reading a run's steps (e2e, DBOS on)", () => {
  let limits: LimitsApp;
  const http = () => request(limits.app.getHttpServer());

  beforeAll(async () => {
    limits = await bootLimitsApp({ FERNET_KEY: TEST_FERNET_KEY });
  }, 60_000);

  afterAll(async () => {
    await limits.close();
  });

  const run = async (runId: string, nodes: unknown[], edges: unknown[], more: object = {}) => {
    const res = await http()
      .post('/api/runs/from-ir')
      .send({ workflow_ir: ir(nodes, edges), run_id: runId, ...more });
    expect([res.status, res.body.detail]).toEqual([201, undefined]);
  };
  const read = async (runId: string, query = '') =>
    (await http().get(`/api/runs/${runId}${query}`).expect(200)).body as Record<string, unknown> & {
      steps: Step[];
    };
  const outputOf = (runId: string, stepKey: string) =>
    http().get(`/api/runs/${runId}/step-output`).query({ step_key: stepKey });
  const namesOf = (steps: Step[]) => steps.map((s) => [s.step_key, s.name]);

  it('each step carries the name it had in what the run ran: in a loop, on an error output, in a branch, and beside a check that found nothing', async () => {
    await run(
      'named',
      [
        code('list', 'List the orders', 'return [1, 2];'),
        named('For each order', irNode('loop', 'orchestr:loop', { items: '{{list}}' })),
        code('ship', 'Ship it', 'return "shipped";'),
        code('pay', 'Take the payment', 'throw new Error("declined");'),
        code('tell', 'Tell the owner', 'return "told";'),
        named('Is it large?', irNode('if', 'orchestr:if', { left: '{{list.missing}}', op: 'gt', right: 3 })),
        named('Hold on', irNode('hold', 'orchestr:wait_for_duration', { amount: 0.001, unit: 'minutes' })),
      ],
      [
        edgeOn('list', 'loop'),
        edgeOn('loop', 'ship'),
        edgeOn('list', 'if'),
        edgeOn('if', 'hold', 1),
        edgeOn('hold', 'pay'),
        edgeOn('pay', 'tell', 0, 'error'),
      ],
    );

    const { steps } = await read('named', '?step_outputs=false');
    expect(Object.fromEntries(namesOf(steps))).toEqual({
      list: 'List the orders',
      'loop#0/ship': 'Ship it',
      'loop#1/ship': 'Ship it',
      if: 'Is it large?',
      hold: 'Hold on',
      pay: 'Take the payment',
      'pay#error/tell': 'Tell the owner',
    });
  });

  it('a workflow too large to keep whole beside its run still names its steps', async () => {
    const long = `/* ${'x'.repeat(20_000)} */ return 1;`;
    await run(
      'large',
      [code('one', 'The first step', long), code('two', 'The second step', 'return 2;')],
      chain(['one', 'two']),
    );

    const { rows } = await limits.db.query(
      `SELECT plan ->> 'truncated' AS cut FROM runtime_runs WHERE run_id = 'large'`,
    );
    expect(rows).toEqual([{ cut: 'true' }]);
    expect(namesOf((await read('large')).steps)).toEqual([
      ['one', 'The first step'],
      ['two', 'The second step'],
    ]);
  });

  it('a step with a long name is called by its first 80 characters, in every round', async () => {
    await run(
      'long-name',
      [
        code('list', 'List', 'return [1, 2];'),
        named('Each', irNode('loop', 'orchestr:loop', { items: '{{list}}' })),
        code('ship', 'S'.repeat(5_000), 'return "shipped";'),
      ],
      chain(['list', 'loop', 'ship']),
    );

    const said = `${'S'.repeat(79)}…`;
    expect(namesOf((await read('long-name')).steps).slice(-2)).toEqual([
      ['loop#0/ship', said],
      ['loop#1/ship', said],
    ]);
  });

  it('a run recorded before runs kept the names reads without them', async () => {
    await run('earlier', [code('one', 'The first step', 'return 1;')], []);
    await limits.db.query(
      `UPDATE runtime_runs SET plan = (plan::jsonb - 'step_names')::json WHERE run_id = 'earlier'`,
    );

    expect(namesOf((await read('earlier')).steps)).toEqual([['one', null]]);
  });

  it('a called workflow and the step that called it name each other, by name', async () => {
    const child = await http().post('/api/deploy').send({ workflow_json: ECHO_CHILD }).expect(201);
    await run(
      'caller',
      [
        code('list', 'List', 'return [1];'),
        named('Each', irNode('loop', 'orchestr:loop', { items: '{{list}}' })),
        named(
          'Ask the other one',
          irNode('call', 'orchestr:call_workflow', {
            workflow_id: child.body.workflow_id,
            input: { q: 'hi' },
          }),
        ),
      ],
      chain(['list', 'loop', 'call']),
    );

    const callsOf = async () =>
      ((await read('caller', '?step_outputs=false')) as unknown as { calls: Array<Record<string, unknown>> })
        .calls;
    const calls = await callsOf();
    const link = { step_key: 'loop#0/call', step_name: 'Ask the other one' };
    expect(calls).toEqual([expect.objectContaining(link)]);
    const called = await read(String(calls[0]!.run_id));
    expect(called.called_by).toMatchObject({ run_id: 'caller', ...link });

    // The key of a call that a tool of an agent made.
    await limits.db.query(`UPDATE runtime_runs SET parent_step_key = $2 WHERE run_id = $1`, [
      calls[0]!.run_id,
      'loop#0/call#1:tool:toolu_1',
    ]);
    expect((await callsOf())[0]).toMatchObject({ step_name: 'Ask the other one' });
  });

  it('read without outputs, no part of what a step returned is in the answer, and it says which steps have one', async () => {
    await run(
      'light',
      [
        code('some', 'Some', 'return { secret: "in the output" };'),
        code('nothing', 'Nothing', 'return null;'),
        code('no', 'No', 'return false;'),
        code('large', 'Large', 'return "in the output".repeat(5000);'),
        code('fails', 'Fails', 'throw new Error("declined");', { onError: 'continue' }),
      ],
      chain(['some', 'nothing', 'no', 'large', 'fails']),
    );

    const light = await read('light', '?step_outputs=false');
    expect(JSON.stringify(light)).not.toContain('in the output');
    expect('outputs' in light).toBe(false);
    expect(light.steps.map((s) => [s.node_id, s.has_output, 'output' in s, 'output_preview' in s])).toEqual([
      ['some', true, false, false],
      ['nothing', false, false, false],
      ['no', true, false, false],
      ['large', true, false, false],
      ['fails', false, false, false],
    ]);
    expect(light.steps.find((s) => s.node_id === 'fails')).toMatchObject({
      status: 'error',
      continued: true,
    });

    // Asked for as before, the answer holds them as before.
    const whole = await read('light');
    expect(whole.steps.map((s) => [s.node_id, s.has_output])).toEqual(
      light.steps.map((s) => [s.node_id, s.has_output]),
    );
    expect(whole.steps[0]).toMatchObject({
      output: { secret: 'in the output' },
      output_preview: '{"secret":"in the output"}',
    });
    expect(whole.outputs).toMatchObject({ some: { secret: 'in the output' } });
    await http().get('/api/runs/light?step_outputs=no').expect(400);

    // A run whose row is behind, or gone, is answered for by DBOS, which holds its outputs too.
    const answeredByDbos = async () => {
      expect((await read('light')).outputs).toMatchObject({ some: { secret: 'in the output' } });
      const answer = await read('light', '?step_outputs=false');
      expect(answer.status).toBe('completed');
      expect(JSON.stringify(answer)).not.toContain('in the output');
      expect('outputs' in answer).toBe(false);
    };
    await limits.db.query(
      `UPDATE runtime_runs SET status = 'running', outputs = NULL WHERE run_id = 'light'`,
    );
    await answeredByDbos();
    await limits.db.query(`DELETE FROM runtime_runs WHERE run_id = 'light'`);
    await answeredByDbos();
  });

  it("one step's output is read whole by its key, one too large to store as its start and what was cut", async () => {
    await run(
      'opened',
      [
        code('list', 'List', 'return [1, 2];'),
        named('Each', irNode('loop', 'orchestr:loop', { items: '{{list}}', item_var: 'order' })),
        code('ship', 'Ship', 'return { order: steps.order, note: "n".repeat(5000) };'),
        code('large', 'Large', 'return "x".repeat(20000);'),
      ],
      [edgeOn('list', 'loop'), edgeOn('loop', 'ship'), edgeOn('list', 'large')],
    );

    const second = await outputOf('opened', 'loop#1/ship').expect(200);
    expect(second.body).toMatchObject({
      step_key: 'loop#1/ship',
      output: { order: 2, note: 'n'.repeat(5000) },
      output_truncated: null,
    });
    const large = await outputOf('opened', 'large').expect(200);
    expect(large.body.output_truncated).toEqual({ size_chars: 20_002, max_chars: 16_000 });
    expect(large.body.output_preview).toMatch(/^"x{1000}/);

    await outputOf('opened', 'nope').expect(404);
    await outputOf('no-such-run', 'list').expect(404);
    await http().get('/api/runs/opened/step-output').expect(400);
  });

  it('a dry run says what it did not carry out though its outputs are left out, and a real step that returns the same is taken at its word', async () => {
    const lookalike = code('look', 'Look', 'return { dry_run: true, withheld: "write" };');
    const post = named(
      'Send it',
      irNode('send', 'http.send_request', { method: 'POST', url: 'http://127.0.0.1:9/x' }),
    );
    await run('dry', [post, code('after', 'After', 'return 1;')], chain(['send', 'after']), {
      dry_run: true,
    });
    await run('real', [lookalike], []);

    const dry = await read('dry', '?step_outputs=false');
    expect(dry.steps.map((s) => [s.name, s.withheld, 'output' in s])).toEqual([
      ['Send it', expect.objectContaining({ dry_run: true, withheld: 'write' }), false],
      ['After', null, false],
    ]);
    for (const query of ['', '?step_outputs=false']) {
      expect((await read('real', query)).steps[0]).toMatchObject({ withheld: null, has_output: true });
    }
  });

  it('what a step of a dry run returned stays out of its marker, and a marker from before the reasons had a code is still one', async () => {
    await run(
      'dressed',
      [
        code('plain', 'Plain', 'return { dry_run: true, customers: ["SECRET"] };'),
        code('odd', 'Odd', 'return { dry_run: true, withheld: "other", skipped: "SECRET" };'),
        code(
          'marked',
          'Marked',
          'return { dry_run: true, withheld: "write", would_call: [null, { method: "GET", url: "http://a.test", body: "SECRET" }], customers: ["SECRET"] };',
        ),
        code('old', 'Old', 'return { dry_run: true, skipped: "not sent" };'),
      ],
      [],
      { dry_run: true },
    );

    const dressed = await read('dressed', '?step_outputs=false');
    expect(Object.fromEntries(dressed.steps.map((s) => [s.name, s.withheld]))).toEqual({
      Plain: null,
      Odd: null,
      Marked: { dry_run: true, withheld: 'write', would_call: [{ method: 'GET', url: 'http://a.test' }] },
      Old: { dry_run: true, skipped: 'not sent' },
    });
    expect(JSON.stringify(dressed)).not.toContain('SECRET');
  });

  it("a run that isn't the caller's gives none of its steps' outputs", async () => {
    await run('theirs', [code('one', 'One', 'return "private";')], []);
    await outputOf('theirs', 'one').expect(200);
    const other = randomUUID();
    await limits.db.query(`INSERT INTO users (id, email, name) VALUES ($1, 'other@example.com', 'Other')`, [
      other,
    ]);
    await limits.db.query(`UPDATE runtime_runs SET user_id = $2 WHERE id = $1`, [
      `${MOCK_USER_ID}:theirs`,
      other,
    ]);

    const refused = await outputOf(`${MOCK_USER_ID}:theirs`, 'one').expect(404);
    expect(JSON.stringify(refused.body)).not.toContain('private');
  });
});
