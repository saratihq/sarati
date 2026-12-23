import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';

import { applyOpsJudged, parseOp } from '../../../service/src/compose/apply-ops';
import type { WorkflowIR } from '../../../service/src/ir/models';
import { answerEvents, streamEvents } from '../testing/anthropic-stream';
import { AgentProcess, readToEnd, ServiceStub, type SseEvent } from '../testing/composer-harness';
import { mintLocalSession } from '../testing/local-session';

const SECRET = 'shared-secret-off-the-data-volume';
const COMPOSER = 'claude-sonnet-5-5';

interface Asked {
  system: unknown;
  messages: { content: string | { type: string; content?: { text: string }[] }[] }[];
}

/** A made-up model that keeps to its instructions: it makes its change, puts right each warning about a step it placed, and tells the person the others. It knows only what it is sent. */
class Model {
  readonly asked: Asked[] = [];
  change: object[] = [];
  private readonly server = createServer((req, res) => void this.answer(req, res));

  async listen(): Promise<string> {
    await once(this.server.listen(0, '127.0.0.1'), 'listening');
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  /** What its tools answered it so far. */
  results(): string[] {
    const { messages } = this.asked.at(-1)!;
    return messages.flatMap(({ content }) =>
      typeof content === 'string'
        ? []
        : content
            .filter(({ type }) => type === 'tool_result')
            .map((result) => (result.content ?? []).map(({ text }) => text).join('\n')),
    );
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') return void res.writeHead(404).end();
    this.asked.push((await json(req)) as Asked);
    const results = this.results();
    const warned = results.map((result) => result.match(/(?<=^- ).+/gm) ?? []);
    const mine = (warning: string): boolean => warning.startsWith('"Reply"');
    const fix = [{ op: 'update_node', node_id: 'reply', parameters: { texts: ['Finance is done.'] } }];
    if (results.length === 0) this.edit(res, this.change);
    else if (warned.at(-1)!.some(mine)) this.edit(res, fix);
    else this.say(res, ['Done.', ...warned.flat().filter((warning) => !mine(warning))].join(' '));
  }

  private edit(res: ServerResponse, ops: object[]): void {
    const call = { type: 'tool_use', id: `toolu_${this.asked.length}`, name: 'mcp__composer__apply_ops' };
    const delta = { type: 'input_json_delta', partial_json: JSON.stringify({ ops }) };
    this.stream(res, 'tool_use', { ...call, input: {} }, delta);
  }

  private say(res: ServerResponse, text: string): void {
    this.stream(res, 'end_turn', { type: 'text', text: '' }, { type: 'text_delta', text });
  }

  private stream(res: ServerResponse, stop_reason: string, content_block: object, delta: object): void {
    const message = { id: `msg_${this.asked.length}`, model: COMPOSER };
    const usage = { input_tokens: 1 };
    streamEvents(
      res,
      answerEvents({ message, usage, output_tokens: 1, stop_reason, content_block, deltas: [delta] }),
    );
    res.end();
  }
}

describe('the warnings of a save, as the composer hears them (e2e, the real Agent SDK, a made-up model)', () => {
  const stub = new ServiceStub();
  const model = new Model();
  let agent: AgentProcess;

  const step = (id: string, name: string, node_type: string, parameters: object = {}) => ({
    id,
    name,
    node_type,
    type_version: 1,
    parameters,
    position: { x: 0, y: 0 },
    metadata: {},
  });
  const wait = step('wait', 'Wait for finance', 'orchestr:wait_for_duration', { amount: 2, unit: 'hours' });
  const wire = { id: 'e', source_node_id: 'trigger', source_port: 0, target_node_id: 'wait', target_port: 0 };
  /** A canvas the person made: a start of `type`, then a Wait of two hours. */
  const canvas = (type: string) => ({
    version: '1',
    name: 'Expenses',
    nodes: [step('trigger', 'Start', type), wait],
    edges: [{ ...wire, port_type: 'main' }],
    settings: {},
    metadata: {},
  });
  const reply = (text: string) => [
    {
      op: 'add_node',
      node: {
        id: 'reply',
        name: 'Reply',
        node_type: 'text.concat',
        parameters: { texts: [text], separator: '' },
      },
    },
    { op: 'connect', source_node_id: 'wait', target_node_id: 'reply' },
  ];

  beforeAll(async () => {
    // The service's own judgement, over the wire as its route gives it.
    stub.replies.set('/api/compose/apply-ops', (body) => {
      const { ir, ops } = body as { ir: WorkflowIR; ops: unknown[] };
      return applyOpsJudged(ir, ops.map(parseOp), new Set(['text.concat']), {
        controlTypes: new Set(['orchestr:wait_for_duration']),
        authOf: () => 'none',
        isTriggerType: () => false,
        offersTrigger: (type) => type.startsWith('orchestr:'),
      });
    });
    await stub.listen();
    agent = await AgentProcess.start({
      SECRET_KEY: SECRET,
      WORKFLOW_SERVICE_URL: stub.url,
      COMPOSER_MODEL: COMPOSER,
      ANTHROPIC_BASE_URL: await model.listen(),
    });
  }, 60_000);

  afterAll(async () => {
    await agent?.terminate();
    model.close();
    await stub.close();
  });

  async function turn(type: string, change: object[]): Promise<{ edits: SseEvent['data'][]; said: string }> {
    model.asked.length = 0;
    model.change = change;
    const token = await mintLocalSession(SECRET, `ada-${type}`);
    const body = { message: 'Start it from the chat, and reply once finance is done', ir: canvas(type) };
    const { events, end } = await readToEnd(agent.turn(token, body, AbortSignal.timeout(40_000)));
    expect(end).toBe('complete');
    const of = (name: string) => events.filter(({ event }) => event === name).map(({ data }) => data);
    return {
      edits: of('op_applied'),
      said: of('assistant_text')
        .map(({ text }) => text)
        .join(''),
    };
  }

  const lateReply =
    'When this chat reaches "Wait for finance", visitors get no reply: a chat replies when its whole run is over, and stops waiting after 30 seconds. The run goes on.';

  it('puts right what its own change got wrong, and tells the person of their long Wait without touching it', async () => {
    const chat = { op: 'update_node', node_id: 'trigger', node_type: 'orchestr:chat' };
    const { edits, said } = await turn('orchestr:trigger', [chat, ...reply('{{finance.note}}')]);

    const [first, second] = model.results();
    expect(first!.split('\n').slice(-3)).toEqual([
      "Saving would now warn of this, and didn't before this batch:",
      `- ${lateReply}`,
      '- "Reply" references {{finance.note}}, but no step "finance" exists — the run would fail there',
    ]);
    expect(second).not.toContain('Saving would');
    expect(model.results()).toHaveLength(2);

    expect(said).toBe(`Done. ${lateReply}`);
    expect(edits).toHaveLength(2);
    const { nodes } = edits.at(-1)!.ir as WorkflowIR;
    expect(nodes.find(({ id }) => id === 'wait')).toEqual(wait);
    expect(JSON.stringify(model.asked.at(-1)!.system)).toContain(
      'never remove or change a step they made or asked for because of a warning',
    );
  }, 60_000);

  it('hears nothing of what saving warned of before it came', async () => {
    const { edits, said } = await turn('orchestr:chat', reply('Finance is done.'));
    expect(model.results()).toEqual([expect.not.stringContaining('Saving would')]);
    expect(said).toBe('Done.');
    expect(edits).toHaveLength(1);
  }, 60_000);
});
