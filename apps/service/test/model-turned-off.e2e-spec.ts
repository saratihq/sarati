import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { AgentResult } from '../src/runtime/agent';
import { bootService, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const BEFORE = '2027-01-13T23:59:00Z';
const AFTER = '2027-01-14T00:01:00Z';

interface ModelRequest {
  model: string;
  messages: { role: string; content?: unknown; tool_calls?: { id: string }[]; tool_call_id?: string }[];
}
interface Run {
  status: string;
  outputs: { first: { model: string }; agent: AgentResult; last: { model: string } };
}

const node = (id: string, node_type: string, parameters: Record<string, unknown>) => ({
  ...{ id, name: id, node_type, type_version: 1, parameters },
  ...{ position: { x: 0, y: 0 }, metadata: {} },
});
const edge = (source: string, target: string, port_type = 'main') => ({
  ...{ id: `${source}->${target}`, source_node_id: source, source_port: 0 },
  ...{ target_node_id: target, target_port: 0, port_type },
});

/** OpenAI turns its gpt-4 models off on January 14, 2027: a run under way that day goes on with the one that takes over (child processes, DBOS on, mock auth). */
describe('a model turned off while a run is under way (e2e)', () => {
  let vendor: Server;
  let vendorUrl: string;
  let service: ServiceProcess | undefined;
  /** What reached the vendor and the tool, in order. */
  let sent: { on: string; body?: ModelRequest }[];
  /** Whether the vendor answers the agent's call of that round. */
  let answersAgent: (round: number) => boolean;
  /** The day it is once the vendor has answered the agent's first call. */
  let dayAfterRoundOne: string | undefined;

  const models = (): string[] => sent.map(({ on, body }) => body?.model ?? on);

  beforeAll(async () => {
    vendor = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const reply = answer(req.url!, Buffer.concat(chunks).toString());
        if (!reply) return;
        if (reply.day) res.setHeader('x-clock', reply.day);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
      });
    });
    const answer = (path: string, text: string): { body: unknown; day?: string } | undefined => {
      if (path === '/tool') {
        sent.push({ on: 'tool' });
        return { body: { weather: 'sunny' } };
      }
      const body = JSON.parse(text) as ModelRequest & { tools?: { function: { name: string } }[] };
      sent.push({ on: path, body });
      const reply = (message: object, finish_reason: string) => ({
        body: {
          choices: [{ message: { role: 'assistant', ...message }, finish_reason }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        },
      });
      if (!body.tools) return reply({ content: 'some text' }, 'stop');
      const round = body.messages.some(({ role }) => role === 'tool') ? 2 : 1;
      if (!answersAgent(round)) return undefined;
      if (round === 2) return reply({ content: 'It is sunny.' }, 'stop');
      const call = { name: body.tools[0]!.function.name, arguments: '{}' };
      const tool_calls = [{ id: 'call_1', type: 'function', function: call }];
      return { ...reply({ content: null, tool_calls }, 'tool_calls'), day: dayAfterRoundOne };
    };
    await new Promise<void>((resolve) => vendor.listen(0, '127.0.0.1', resolve));
    vendorUrl = `http://127.0.0.1:${(vendor.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    sent = [];
    answersAgent = () => true;
    dayAfterRoundOne = undefined;
  });

  afterEach(() => service?.crash(), 30_000);

  afterAll(() => {
    vendor.closeAllConnections();
    vendor.close();
  });

  const boot = async (databaseUrl: string, clock: string): Promise<ServiceProcess> => {
    service = await bootService({
      ...{ service: THIS_SERVICE, databaseUrl, preload: 'vendor-on-a-day' },
      env: {
        ...{ E2E_CLOCK: clock, E2E_OPENAI: vendorUrl },
        FERNET_KEY: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      },
    });
    return service;
  };

  const post = async <T>(path: string, body: unknown): Promise<T> => {
    const res = await fetch(`${service!.base}/api${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  };

  /** A text step, an agent that calls one tool, and a text step after it, all three on gpt-4o. */
  const start = async (): Promise<string> => {
    const { id: connectionId } = await post<{ id: string }>('/connections', {
      ...{ provider: 'openai', credential: { api_key: 'sk-e2e' } },
    });
    const run_id = `turned-off-${randomBytes(4).toString('hex')}`;
    const text = { prompt: 'Write.', model: 'gpt-4o', connectionId };
    await post('/runs/from-ir', {
      run_id,
      await_ms: 0,
      workflow_ir: {
        ...{ version: '1', name: 'turned off', description: '' },
        nodes: [
          node('first', 'openai.generate_text', text),
          node('agent', 'orchestr:agent', {
            ...{
              model: { provider: 'openai', model: 'gpt-4o' },
              input: 'Weather?',
              max_steps: 4,
              connectionId,
            },
          }),
          node('weather', 'http.send_request', { method: 'GET', url: `${vendorUrl}/tool` }),
          node('last', 'openai.generate_text', text),
        ],
        edges: [edge('first', 'agent'), edge('agent', 'weather', 'tool'), edge('agent', 'last')],
        ...{ settings: { execution_order: 'v1', extra: {} }, metadata: { engine: 'orchestr' } },
      },
    });
    return run_id;
  };

  const finished = async (runId: string): Promise<Run> => {
    for (let i = 0; i < 300; i++) {
      const run = (await (await fetch(`${service!.base}/api/runs/${runId}`)).json()) as Run;
      if (run.status !== 'running') return run;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`the run never finished; sent: ${models().join(', ')}\n${service!.log().slice(-2_000)}`);
  };

  const expectBothModels = (run: Run): void => {
    expect(run).toMatchObject({ status: 'completed' });
    expect(run.outputs.first.model).toBe('gpt-4o');
    expect(run.outputs.agent.text).toBe('It is sunny.');
    expect(run.outputs.last.model).toBe('gpt-6-luna');
    const second = sent.find(({ body }) => body?.model === 'gpt-6-luna')!.body!;
    expect(second.messages.map(({ role }) => role)).toEqual(['user', 'assistant', 'tool']);
    expect(second.messages[1]!.tool_calls).toMatchObject([{ id: 'call_1' }]);
    expect(second.messages[2]).toMatchObject({ tool_call_id: 'call_1' });
  };

  it('goes on past midnight with the new model, and what finished before keeps the old one', async () => {
    dayAfterRoundOne = AFTER;
    await boot(await createE2eDatabase(ADMIN_URL), BEFORE);
    expectBothModels(await finished(await start()));
    expect(models()).toEqual(['gpt-4o', 'gpt-4o', 'tool', 'gpt-6-luna', 'gpt-6-luna']);
  }, 90_000);

  it('picked up after a crash the next day, sends again only the call the crash cut off, to the new model', async () => {
    const databaseUrl = await createE2eDatabase(ADMIN_URL);
    let cutOff = (): void => undefined;
    const waiting = new Promise<void>((resolve) => (cutOff = resolve));
    answersAgent = (round) => {
      if (round === 2) cutOff();
      return round === 1;
    };
    await boot(databaseUrl, BEFORE);
    const runId = await start();
    await waiting;
    await service!.crash();
    expect(models()).toEqual(['gpt-4o', 'gpt-4o', 'tool', 'gpt-4o']);

    answersAgent = () => true;
    await boot(databaseUrl, AFTER);
    expectBothModels(await finished(runId));
    expect(models().slice(4)).toEqual(['gpt-6-luna', 'gpt-6-luna']);
  }, 120_000);
});
