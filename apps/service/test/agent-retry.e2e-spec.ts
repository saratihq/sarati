import type { FetchLike } from '@sarati/actions-sdk';
import request from 'supertest';

import { UserProvisioningService } from '../src/auth/user-provisioning.service';
import { ConnectionsService } from '../src/connections/connections.service';
import { AGENT_MODEL_FETCH } from '../src/providers/agent-model-call.provider';
import { ir, irNode } from './support/golden-docs';
import {
  bootLimitsApp,
  edgeOn,
  HitFixture,
  type LimitsApp,
  MOCK_USER_ID,
  runRow,
} from './support/limits-fixture';

/** An agent set to retry, on the durable engine with the real model provider: only the vendor's answers are made up. */
describe('an AI Agent set to retry on failure (e2e, DBOS on)', () => {
  const fixture = new HitFixture();
  let limits: LimitsApp;
  let connectionId: string;
  /** What the vendor answers next, in order; past the end it answers with a final turn. */
  let answers: Array<{ status: number; body: unknown }> = [];
  let asked = 0;

  const usage = { input_tokens: 2, output_tokens: 1 };
  const useTool = {
    status: 200,
    body: { content: [{ type: 'tool_use', id: 'c1', name: 'http_send_request', input: {} }], usage },
  };
  const done = { status: 200, body: { content: [{ type: 'text', text: 'done' }], usage } };
  const refused = (status: number, type: string) => ({
    status,
    body: { type: 'error', error: { type, message: type } },
  });
  const vendor: FetchLike = () => {
    asked += 1;
    const { status, body } = answers.shift() ?? done;
    return Promise.resolve({
      status,
      headers: { forEach: (cb) => cb('application/json', 'content-type') },
      text: () => Promise.resolve(JSON.stringify(body)),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    });
  };

  const http = () => request(limits.app.getHttpServer());
  const run = async (runId: string, vendorSays: typeof answers) => {
    [answers, asked] = [[...vendorSays], 0];
    const agent = irNode('agent', 'orchestr:agent', {
      model: { provider: 'claude', model: 'claude-opus-4-8' },
      system_prompt: 'Send it.',
      input: 'go',
      connectionId,
      retry: { maxAttempts: 3, backoffMs: 10 },
    });
    const mail = irNode('mail', 'http.send_request', { method: 'POST', url: `${fixture.base}/mail` });
    const res = await http()
      .post('/api/runs/from-ir')
      .send({ run_id: runId, workflow_ir: ir([agent, mail], [edgeOn('agent', 'mail', 0, 'tool')]) });
    const { steps } = (await http().get(`/api/runs/${runId}`)).body as {
      steps: Array<{ node_id: string; status: string; attempts: number }>;
    };
    return { res, step: steps.find((step) => step.node_id === 'agent') };
  };

  beforeAll(async () => {
    await fixture.listen();
    limits = await bootLimitsApp({}, (builder) =>
      builder.overrideProvider(AGENT_MODEL_FETCH).useValue(vendor),
    );
    await limits.app.get(UserProvisioningService).getOrCreateMockUser();
    const account = { provider: 'claude', credential: { api_key: 'sk-ant-e2e' }, displayName: 'Claude' };
    connectionId = (await limits.app.get(ConnectionsService).createToken(MOCK_USER_ID, account)).id;
  }, 60_000);

  afterAll(async () => {
    await limits.close();
    await fixture.close();
  }, 60_000);

  beforeEach(() => fixture.reset());

  it('a vendor too busy after the agent has sent a mail is asked again, and the mail goes out once', async () => {
    const { res, step } = await run('busy-later', [
      useTool,
      refused(529, 'overloaded_error'),
      refused(429, 'rate_limit_error'),
    ]);

    expect(res.status).toBe(201);
    expect(res.body.outputs.agent).toMatchObject({
      text: 'done',
      usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
    });
    expect({ asked, mails: fixture.count('/mail') }).toEqual({ asked: 4, mails: 1 });
    expect(step).toMatchObject({ status: 'completed', attempts: 3 });
    // The model twice and the mail once: a call made again takes no step of its own.
    expect(await runRow(limits.db, 'busy-later')).toMatchObject({ status: 'completed', steps_used: 3 });
  }, 60_000);

  it('a key the vendor refuses fails the step at once', async () => {
    const { res, step } = await run('wrong-key', [refused(401, 'authentication_error')]);

    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'run_failed', failed_node_id: 'agent' });
    expect(asked).toBe(1);
    expect(step).toMatchObject({ status: 'error', attempts: 1 });
  }, 60_000);

  it('a vendor that stays too busy fails the step after its last try', async () => {
    const { res, step } = await run('busy-always', Array(5).fill(refused(529, 'overloaded_error')));

    expect(res.status).toBe(422);
    expect(asked).toBe(3);
    expect(step).toMatchObject({ status: 'error', attempts: 3 });
  }, 60_000);
});
