import request from 'supertest';

import { AGENT_MODEL_CALL, type ModelCallRequest } from '../src/runtime/agent';
import { ir, irNode } from './support/golden-docs';
import {
  bootLimitsApp,
  callStep,
  edgeOn,
  HitFixture,
  type LimitsApp,
  runRow,
} from './support/limits-fixture';

describe('what a step that failed handed on (e2e, DBOS on)', () => {
  const fixture = new HitFixture();
  // Asked for a turn it calls the first tool it is offered, and offered none it says how far it got.
  const model = {
    askAgainIn: () => null,
    call: ({ tools }: ModelCallRequest) =>
      Promise.resolve(
        tools[0]
          ? { toolCalls: [{ id: 'c1', name: tools[0].name, input: {} }] }
          : { text: 'half of it', toolCalls: [] },
      ),
  };
  let limits: LimitsApp;

  beforeAll(async () => {
    await fixture.listen();
    limits = await bootLimitsApp({}, (builder) => builder.overrideProvider(AGENT_MODEL_CALL).useValue(model));
  }, 60_000);

  afterAll(async () => {
    await limits.close();
    await fixture.close();
  }, 60_000);

  it('is kept beside its error where the run went on, an AI Agent’s partial answer too, and is no part of what the step returned', async () => {
    for (const path of ['/tolerated', '/last']) fixture.fail(path);
    const http = () => request(limits.app.getHttpServer());
    const say = (id: string, text: string) => irNode(id, 'text.concat', { texts: [text] });
    const res = await http()
      .post('/api/runs/from-ir')
      .send({
        run_id: 'handed-on',
        workflow_ir: ir(
          [
            irNode('agent', 'orchestr:agent', {
              model: { provider: 'claude', model: 'claude-opus-4-8' },
              system_prompt: 'Look it up.',
              max_steps: 1,
              input: 'go',
            }),
            callStep(fixture.base, 'lookup'),
            say('fix', '{{agent.text}}'),
            irNode('tolerated', 'http.send_request', {
              method: 'GET',
              url: `${fixture.base}/tolerated`,
              onError: 'continue',
            }),
            callStep(fixture.base, 'last'),
          ],
          [
            edgeOn('agent', 'lookup', 0, 'tool'),
            edgeOn('agent', 'tolerated'),
            edgeOn('agent', 'fix', 0, 'error'),
            edgeOn('fix', 'tolerated'),
            edgeOn('tolerated', 'last'),
          ],
        ),
      });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ failed_node_id: 'last' });

    const { rows } = await limits.db.query<{ step_key: string; error: string | null; handed_on: unknown }>(
      `SELECT step_key, error, handed_on FROM runtime_run_steps WHERE run_id = $1`,
      [(await runRow(limits.db, 'handed-on')).id],
    );
    const failure = (message: unknown) => ({ error: { message }, __errored: true });
    const at = (key: string) => rows.find(({ step_key }) => step_key === key);
    expect(at('agent')).toEqual({
      step_key: 'agent',
      error: 'Agent did not reach a final answer within max_steps (1)',
      handed_on: expect.objectContaining({
        text: 'half of it',
        truncated: true,
        ...failure('Agent did not reach a final answer within max_steps (1)'),
      }),
    });
    expect(at('tolerated')!.handed_on).toEqual(failure(at('tolerated')!.error));
    expect([at('fix'), at('last')]).toMatchObject([
      { error: null, handed_on: null },
      { error: expect.stringContaining('500'), handed_on: null },
    ]);

    const read = await http().get('/api/runs/handed-on');
    const steps = read.body.steps as Array<Record<string, unknown>>;
    expect(steps.find(({ step_key }) => step_key === 'agent')).toMatchObject({
      status: 'error',
      continued: true,
      has_output: false,
      output: null,
    });
    expect(steps.find(({ step_key }) => step_key === 'fix')).toMatchObject({
      output: 'half of it',
    });
  }, 60_000);
});
