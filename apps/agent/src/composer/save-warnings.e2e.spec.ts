import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';

import { applyOpsJudged, parseOp } from '../../../service/src/compose/apply-ops';
import type { AuthoringFacts, WarnedOf } from '../../../service/src/compose/author-validation';
import type { WorkflowIR } from '../../../service/src/ir/models';
import { answerEvents, streamEvents } from '../testing/anthropic-stream';
import { AgentProcess, readToEnd, ServiceStub, type SseEvent } from '../testing/composer-harness';
import { mintLocalSession } from '../testing/local-session';
import { composerSystemPrompt } from './system-prompt';

const SECRET = 'shared-secret-off-the-data-volume';
const COMPOSER = 'claude-sonnet-5-5';
const FILLER = 'claude-haiku-4-5';

/** What the composer asks `fill_params` for. */
interface Fill {
  node_id: string;
  intent: string;
}

interface Block {
  type: string;
  tool_use_id?: string;
  /** Plain text from a tool that refused. */
  content?: string | { text: string }[];
}

interface Asked {
  model: string;
  system: unknown;
  messages: { content: string | Block[] }[];
}

/** A made-up model that keeps to its instructions: it makes its change, puts right each warning about a step it placed, and tells the person the others. It knows only what it is sent. */
class Model {
  readonly asked: Asked[] = [];
  private change: object[] | Fill = [];
  /** What it writes into the Reply, one try after the other, while saving warns of it. */
  private tries: string[] = [];
  private fills: Fill[] = [];
  private readonly calls: string[] = [];
  private readonly server = createServer((req, res) => void this.answer(req, res));

  async listen(): Promise<string> {
    await once(this.server.listen(0, '127.0.0.1'), 'listening');
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }

  /** Forgets the turn before; the conversation it is sent may still hold it. */
  begin(change: object[] | Fill, tries: string[], fills: Fill[]): void {
    this.asked.length = 0;
    this.calls.length = 0;
    this.change = change;
    this.tries = tries;
    this.fills = [...fills];
  }

  /** What its tools answered it so far in this turn. */
  results(): string[] {
    return this.asked
      .at(-1)!
      .messages.flatMap(({ content }) => (typeof content === 'string' ? [] : content))
      .filter(({ type, tool_use_id: id }) => type === 'tool_result' && this.calls.includes(id!))
      .map(({ content = [] }) =>
        typeof content === 'string' ? content : content.map(({ text }) => text).join('\n'),
      );
  }

  private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') return void res.writeHead(404).end();
    const asked = (await json(req)) as Asked;
    if (asked.model === FILLER) return this.fill(res, asked);
    this.asked.push(asked);
    const results = this.results();
    const warned = results.map((result) => result.match(/(?<=^- ).+/gm) ?? []);
    const mine = (warning: string): boolean => warning.startsWith('"Reply"');
    const last = warned.at(-1) ?? [];
    const write = (text: string) => [{ op: 'update_node', node_id: 'reply', parameters: { texts: [text] } }];
    if (results.length === 0) this.edit(res, this.change);
    else if (this.fills.length > 0) this.edit(res, this.fills.shift()!);
    else if (last.some(mine)) this.edit(res, write(this.tries.shift()!));
    else this.say(res, ['Done.', ...last].join(' '));
  }

  /** As the model behind `fill_params`: a step's text is what it should do, its references as long as the rules know them. */
  private fill(res: ServerResponse, { system, messages }: Asked): void {
    const intent = /^The step should: (.+)$/m.exec(messages[0]!.content as string)![1]!;
    const keeps = String(system).includes('copy a reference with ?? in it');
    const texts = [keeps ? intent : intent.replace(/ \?\? [^}]*/g, '')];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `msg_${randomUUID()}`,
        type: 'message',
        role: 'assistant',
        model: FILLER,
        content: [{ type: 'text', text: JSON.stringify({ texts, separator: '' }) }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
  }

  private edit(res: ServerResponse, change: object[] | Fill): void {
    const id = `toolu_${randomUUID()}`;
    this.calls.push(id);
    const [tool, input] = Array.isArray(change) ? ['apply_ops', { ops: change }] : ['fill_params', change];
    const call = { type: 'tool_use', id, name: `mcp__composer__${tool}` };
    const delta = { type: 'input_json_delta', partial_json: JSON.stringify(input) };
    this.stream(res, 'tool_use', { ...call, input: {} }, delta);
  }

  private say(res: ServerResponse, text: string): void {
    this.stream(res, 'end_turn', { type: 'text', text: '' }, { type: 'text_delta', text });
  }

  private stream(res: ServerResponse, stop_reason: string, content_block: object, delta: object): void {
    const message = { id: `msg_${randomUUID()}`, model: COMPOSER };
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
  let judged: ReturnType<typeof applyOpsJudged>;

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
      const { ir, ops, known } = body as { ir: WorkflowIR; ops: unknown[]; known?: WarnedOf };
      const facts: AuthoringFacts = {
        controlTypes: new Set(['orchestr:wait_for_duration', 'orchestr:agent', 'orchestr:loop']),
        authOf: () => 'none',
        isTriggerType: () => false,
        offersTrigger: (type) => type.startsWith('orchestr:'),
        variables: new Set(['price']),
        oneClick: false,
      };
      judged = applyOpsJudged(ir, ops.map(parseOp), new Set(['text.concat']), facts, { known });
      return judged;
    });
    const parameters = { texts: { type: 'ARRAY', required: true }, separator: { type: 'SHORT_TEXT' } };
    stub.replies.set('/api/compose/catalog', {
      entry: { type: 'text.concat', name: 'Join', description: '', auth: 'none', parameters },
    });
    await stub.listen();
    agent = await AgentProcess.start({
      SECRET_KEY: SECRET,
      WORKFLOW_SERVICE_URL: stub.url,
      COMPOSER_MODEL: COMPOSER,
      PARAM_MODEL: FILLER,
      ANTHROPIC_BASE_URL: await model.listen(),
    });
  }, 60_000);

  afterAll(async () => {
    await agent?.terminate();
    model.close();
    await stub.close();
  });

  async function turn(
    start: string | WorkflowIR,
    change: object[] | Fill,
    { tries = [], fills = [], session }: { tries?: string[]; fills?: Fill[]; session?: string } = {},
  ): Promise<{ edits: SseEvent['data'][]; said: string; session: string }> {
    model.begin(change, tries, fills);
    const token = await mintLocalSession(SECRET, 'ada');
    const message = 'Start it from the chat, and reply once finance is done';
    const ir = typeof start === 'string' ? canvas(start) : start;
    const body = { message, ir, ...(session ? { session_id: session } : {}) };
    const { events, end } = await readToEnd(agent.turn(token, body, AbortSignal.timeout(40_000)));
    expect(end).toBe('complete');
    const of = (name: string) => events.filter(({ event }) => event === name).map(({ data }) => data);
    return {
      session: String(of('session')[0]!.session_id),
      edits: of('op_applied'),
      said: of('assistant_text')
        .map(({ text }) => text)
        .join(''),
    };
  }

  const lateReply =
    'When this chat reaches "Wait for finance", visitors get no reply: a chat replies when its whole run is over, and stops waiting after 30 seconds. The run goes on.';

  it('puts right what its own change got wrong, hearing of it until it is, and tells the person of their long Wait without touching it', async () => {
    const chat = { op: 'update_node', node_id: 'trigger', node_type: 'orchestr:chat' };
    const wrong = [chat, ...reply('{{finance.note}}')];
    const tries = ['{{finance.text}}', '{{finance.text}}!', 'Finance is done.'];
    const { edits, said } = await turn('orchestr:trigger', wrong, { tries });

    const told = model.results().map((result) => result.split('\n').slice(2));
    const lead = "Saving would now warn of this, and didn't when their message came in:";
    const points = (ref: string) =>
      `- "Reply" references {{finance.${ref}}}, but no step "finance" exists — the run would fail there`;
    expect(told.map((lines) => lines.slice(lines.indexOf(lead)))).toEqual([
      [lead, `- ${lateReply}`, points('note')],
      [lead, `- ${lateReply}`, points('text')],
      [lead, `- ${lateReply}`, points('text')],
      [lead, `- ${lateReply}`],
    ]);

    expect(said).toBe(`Done. ${lateReply}`);
    expect(edits).toHaveLength(4);
    const { nodes } = edits.at(-1)!.ir as WorkflowIR;
    expect(nodes.find(({ id }) => id === 'wait')).toEqual(wait);
    expect(JSON.stringify(model.asked.at(-1)!.system)).toContain(
      'never remove or change a step they made or asked for because of a warning',
    );
  }, 60_000);

  it('hears with every batch why the draft can’t be saved, until it can', async () => {
    const back = { op: 'connect', source_node_id: 'reply', target_node_id: 'wait' };
    const { said } = await turn('orchestr:trigger', [...reply('Finance is done.'), back]);
    const answer = model.results()[0]!.split('\n');
    expect(answer.at(-2)).toBe("It can't be saved yet:");
    expect(answer.at(-1)).toMatch(/^- .*(cycle|circle)/i);
    expect(said).toBe(`Done. ${answer.at(-1)!.slice(2)}`);
  }, 60_000);

  it('hears nothing of what saving warned of before it came', async () => {
    const chat = { op: 'update_node', node_id: 'trigger', node_type: 'orchestr:chat' };
    const { said: before, session } = await turn('orchestr:trigger', [chat]);
    expect(before).toBe(`Done. ${lateReply}`);
    for (const message of [{}, { session }]) {
      const { edits, said } = await turn('orchestr:chat', reply('Finance is done.'), message);
      expect(model.results().at(-1)).not.toContain('Saving would');
      expect(said).toBe('Done.');
      expect(edits).toHaveLength(1);
    }
  }, 60_000);

  const [shown = ''] = composerSystemPrompt(true).match(/\{\{[^}]*\?\?[^}]*\}\}/) ?? [];
  /** "Alert" runs where "Get price" has failed. */
  const priced = {
    ...canvas('orchestr:trigger'),
    nodes: [
      step('trigger', 'Start', 'orchestr:trigger'),
      step('quote', 'Get quote', 'text.concat', { texts: ['9'], separator: '' }),
      step('get_price', 'Get price', 'text.concat', { texts: ['9'], separator: '' }),
      step('alert', 'Alert', 'text.concat', { texts: ['No price.'], separator: '' }),
    ],
    edges: [
      { ...wire, id: 'a', target_node_id: 'quote', port_type: 'main' },
      { ...wire, id: 'b', source_node_id: 'quote', target_node_id: 'get_price', port_type: 'main' },
      { ...wire, id: 'c', source_node_id: 'get_price', target_node_id: 'alert', port_type: 'error' },
    ],
  } as unknown as WorkflowIR;
  const alerted = (edits: SseEvent['data'][]) =>
    (edits.at(-1)!.ir as WorkflowIR).nodes.find(({ id }) => id === 'alert')!.parameters.texts;

  it('writes a fallback as its instructions show it, and saving has nothing to say of it', async () => {
    const write = async (...texts: string[]) => {
      const change = { op: 'update_node', node_id: 'alert', parameters: { texts } };
      const { edits, said } = await turn(priced, [change]);
      expect(alerted(edits)).toEqual(texts);
      return said;
    };
    const other = ['quote.price', '0', '$vars.price', 'quote.price ?? 0'];
    expect(await write(shown, ...other.map((value) => shown.replace('"none"', value)))).toBe('Done.');
    const tight = shown.replace(' ?? ', '??');
    expect(await write(tight)).toBe(`Done. "Alert" uses ${tight}. Put a space on each side of ??: ${shown}`);
  }, 60_000);

  it('has a step filled in with the whole fallback it asked for, and a save warns of nothing', async () => {
    const intent = `Tell them that the price is ${shown}`;
    const { edits } = await turn(priced, { node_id: 'alert', intent });
    expect(alerted(edits)).toEqual([intent]);
    expect(judged).toMatchObject({ errors: [], warnings: [], ref_warnings: [] });
    expect(JSON.stringify(model.asked.at(-1)!.system)).toContain(
      'write it out, with its ??, in what the step should do',
    );
  }, 60_000);

  it('hears what a save would warn of after filling a step in, and after two wrong fills is to tell the person', async () => {
    const intent = 'Say {{gone.text}}';
    const fill = { node_id: 'alert', intent };
    const { edits, session } = await turn(priced, fill, { fills: [fill, fill] });
    const set = `Parameters set on "alert": {"texts":["${intent}"],"separator":""}`;
    const lead = "Saving would now warn of this, and didn't when their message came in:";
    const gone = '- "Alert" references {{gone.text}}, but no step "gone" exists — the run would fail there';
    const enough = expect.stringMatching(/2 times this turn .* stop here\. Tell them plainly what is wrong/);
    expect(model.results().map((result) => result.split('\n'))).toEqual([
      [set, lead, gone],
      [set, lead, gone, enough],
      [enough],
    ]);
    expect(edits).toHaveLength(2);

    await turn(priced, { ...fill, intent: 'No price.' }, { session });
    expect(model.results()).toEqual(['Parameters set on "alert": {"texts":["No price."],"separator":""}']);
  }, 60_000);

  it('is to stop too for a step whose name is longer than a warning may say', async () => {
    const name = 'Alert finance '.repeat(8).trim();
    const named = {
      ...priced,
      nodes: priced.nodes.map((node) => (node.id === 'alert' ? { ...node, name } : node)),
    };
    const fill = { node_id: 'alert', intent: 'Say {{gone.text}}' };
    await turn(named, fill, { fills: [fill] });
    expect(model.results().map((result) => result.includes('stop here'))).toEqual([false, true]);
  }, 60_000);

  it('hears with every fill that a wire it drew to the step isn’t followed, and is not to stop for that', async () => {
    const [start, next] = priced.edges;
    const looped = {
      ...priced,
      nodes: [...priced.nodes, step('each', 'Each order', 'orchestr:loop', { items: '["a"]' })],
      edges: [
        start,
        next,
        { ...wire, id: 'd', source_node_id: 'get_price', target_node_id: 'each', port_type: 'main' },
        { ...wire, id: 'e', source_node_id: 'each', target_node_id: 'alert', port_type: 'main' },
      ],
    } as unknown as WorkflowIR;
    const drawn = {
      op: 'connect',
      source_node_id: 'get_price',
      target_node_id: 'alert',
      port_type: 'error',
    };
    const fill = { node_id: 'alert', intent: 'No price.' };
    const { edits } = await turn(looped, [drawn], { fills: [fill, fill, fill] });
    const answers = model
      .results()
      .slice(1)
      .map((result) => result.split('\n'));
    expect(answers[0]!.at(-1)).toMatch(
      /^- "Alert" doesn't run when "Get price" fails: "Alert" is inside loop "Each order"/,
    );
    expect(answers[0]).toHaveLength(3);
    expect(answers).toEqual([answers[0], answers[0], answers[0]]);
    expect(edits).toHaveLength(4);
  }, 60_000);

  it('hears that an agent it drew is not given its tool, and nothing of one drawn before it came', async () => {
    const parameters = { model: { provider: 'claude', model: 'claude-opus-4-8' }, input: 'go' };
    const wired = (source: string, target: string, port_type: string) => ({
      id: `${source}-${target}-${port_type}`,
      source_node_id: source,
      source_port: 0,
      target_node_id: target,
      target_port: 0,
      port_type,
    });
    const drawn = (...more: object[]) =>
      ({
        ...canvas('orchestr:trigger'),
        nodes: [
          step('trigger', 'Start', 'orchestr:trigger'),
          step('price', 'Get price', 'text.concat', { texts: ['9'], separator: '' }),
          step('mail', 'Send mail', 'text.concat', { texts: ['9'], separator: '' }),
          step('agent', 'Agent', 'orchestr:agent', parameters),
        ],
        edges: [
          wired('trigger', 'price', 'main'),
          wired('price', 'mail', 'main'),
          wired('price', 'agent', 'error'),
          ...more,
        ],
      }) as unknown as WorkflowIR;
    const lost =
      '"Agent" can\'t use "Send mail": it is a step of the flow too. Give "Agent" its own copy. Until then a run ends once an error output has handled a failure.';

    const asTool = { op: 'connect', source_node_id: 'agent', target_node_id: 'mail', port_type: 'tool' };
    expect((await turn(drawn(), [asTool])).said).toBe(`Done. ${lost}`);

    const before = drawn(wired('agent', 'mail', 'tool'));
    const add = {
      id: 'log',
      name: 'Log',
      node_type: 'text.concat',
      parameters: { texts: ['x'], separator: '' },
    };
    const change = [
      { op: 'add_node', node: add },
      { op: 'connect', source_node_id: 'mail', target_node_id: 'log' },
    ];
    const { edits, said } = await turn(before, change);
    expect(model.results().at(-1)).not.toContain('Saving would');
    expect(said).toBe('Done.');
    expect(edits).toHaveLength(1);
    const after = edits[0]!.ir as WorkflowIR;
    expect(after.nodes.slice(0, 4)).toEqual(before.nodes);
    expect(after.edges.slice(0, 4)).toEqual(before.edges);
  }, 60_000);
});
