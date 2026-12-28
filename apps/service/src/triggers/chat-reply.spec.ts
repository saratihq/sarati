import { emptySettings, type IREdge, type IRNode, type WorkflowIR } from '../ir/models';
import { compileForRun } from '../compiler/compile-for-run';
import type { ManagedIntegrationProvider } from '../providers/managed-integration-provider';
import { DagInterpreter } from '../runtime/dag-interpreter';
import type { RunResult } from '../runtime/run-plan';
import { extractChatReply, lastStepsRunTogether } from '../runtime/terminal-output';

/**
 * The deterministic chat-reply rule: reply = what a Reply step gave in a workflow that has
 * one, else the unique terminal leaf, else the LAST-EXECUTED leaf
 * (never an arbitrary output key). These pure-function tests pin that contract.
 */
function node(id: string, nodeType = 'text.concat'): IRNode {
  return {
    id,
    name: id,
    node_type: nodeType,
    type_version: 1,
    parameters: {},
    position: { x: 0, y: 0 },
    metadata: {},
  };
}
function edge(source: string, target: string): IREdge {
  return {
    id: `${source}->${target}`,
    source_node_id: source,
    source_port: 0,
    target_node_id: target,
    target_port: 0,
    port_type: 'main',
  };
}
function ir(nodes: IRNode[], edges: IREdge[]): WorkflowIR {
  return {
    version: '1',
    name: 'chat',
    description: '',
    nodes,
    edges,
    settings: emptySettings(),
    metadata: {},
  };
}
function result(outputs: Record<string, unknown>, order: string[]): RunResult {
  return {
    planId: 'p',
    outputs,
    trace: order.map((node) => ({ nodeId: node, node, output: outputs[node] })),
  };
}

describe('extractChatReply — the deterministic terminal-node rule', () => {
  it('a single leaf downstream of the chat trigger is the reply', () => {
    const doc = ir(
      [node('chat', 'orchestr:chat'), node('step'), node('sink')],
      [edge('chat', 'step'), edge('step', 'sink')],
    );
    const reply = extractChatReply(doc, result({ step: '[hi]', sink: 'reply=[hi]' }, ['step', 'sink']), null);
    expect(reply).toBe('reply=[hi]');
  });

  it('the chat trigger itself is never treated as a leaf', () => {
    // A lone chat node with a single step: the step (not the trigger) is the leaf.
    const doc = ir([node('chat', 'orchestr:chat'), node('only')], [edge('chat', 'only')]);
    expect(extractChatReply(doc, result({ only: 'answer' }, ['only']), null)).toBe('answer');
  });

  it('multiple leaves: the LAST-EXECUTED leaf wins (via the ordered trace), not an arbitrary key', () => {
    // chat → a → leafA ; chat → b → leafB. Both leafA and leafB are terminal leaves.
    const doc = ir(
      [node('chat', 'orchestr:chat'), node('a'), node('b'), node('leafA'), node('leafB')],
      [edge('chat', 'a'), edge('chat', 'b'), edge('a', 'leafA'), edge('b', 'leafB')],
    );
    const outputs = { a: '1', b: '2', leafA: 'A', leafB: 'B' };
    // leafB executed last → it is the reply.
    expect(extractChatReply(doc, result(outputs, ['a', 'b', 'leafA', 'leafB']), null)).toBe('B');
    // Flip the execution order → leafA is now last.
    expect(extractChatReply(doc, result(outputs, ['b', 'a', 'leafB', 'leafA']), null)).toBe('A');
  });

  it('multiple leaves: an error lane’s handler that ran last wins, though its step is keyed under its source', () => {
    // chat → a → leafA ; chat → boom, whose error lane is h.
    const doc = ir(
      [node('chat', 'orchestr:chat'), node('a'), node('leafA'), node('boom'), node('h')],
      [
        edge('chat', 'a'),
        edge('a', 'leafA'),
        edge('chat', 'boom'),
        { ...edge('boom', 'h'), port_type: 'error' },
      ],
    );
    const outputs = { a: '1', leafA: 'A', boom: { error: { message: 'x' } }, h: 'H' };
    const trace = [
      { nodeId: 'a', node: 'a', output: '1' },
      { nodeId: 'leafA', node: 'leafA', output: 'A' },
      { nodeId: 'boom', node: 'boom', output: outputs.boom },
      { nodeId: 'boom#error/h', node: 'h', output: 'H' },
    ];
    expect(extractChatReply(doc, { planId: 'p', outputs, trace }, null)).toBe('H');
  });

  it('a workflow with a Reply step answers by that alone: what one gave, or nothing', () => {
    const doc = ir(
      [node('chat', 'orchestr:chat'), node('reply', 'orchestr:respond'), node('save')],
      [edge('chat', 'reply'), edge('reply', 'save')],
    );
    const ran = result({ reply: 'the answer', save: 'row 12' }, ['reply', 'save']);
    expect(extractChatReply(doc, ran, { value: 'the answer' })).toBe('the answer');
    expect(extractChatReply(doc, ran, { value: null })).toBeNull();
    expect(extractChatReply(doc, result({ save: 'row 12' }, ['save']), null)).toBeNull();
  });

  it('no leaf (defensive) → null', () => {
    const doc = ir([node('chat', 'orchestr:chat')], []);
    expect(extractChatReply(doc, result({}, []), null)).toBeNull();
  });

  // A stored document may omit `port_type`, and `edgePortType` says absent = main. Reading it as a
  // lane of its own makes every upstream node a false leaf, so a flow that stops short answers with
  // an INTERNAL node's output instead of the terminal one.
  it('an edge that omits port_type rides the main lane, exactly like an explicit one', () => {
    const laneless = (source: string, target: string): IREdge => {
      const bare: Record<string, unknown> = { ...edge(source, target) };
      delete bare.port_type;
      return bare as unknown as IREdge;
    };
    const nodes = [node('chat', 'orchestr:chat'), node('gate', 'orchestr:if'), node('leaf')];
    // The guard sent the run down the other branch, so `leaf` never produced an output.
    const stoppedShort = result({ gate: 'internal state' }, ['gate']);

    const explicit = extractChatReply(
      ir(nodes, [edge('chat', 'gate'), edge('gate', 'leaf')]),
      stoppedShort,
      null,
    );
    const omitted = extractChatReply(
      ir(nodes, [laneless('chat', 'gate'), laneless('gate', 'leaf')]),
      stoppedShort,
      null,
    );

    expect(omitted).toEqual(explicit);
    expect(omitted).toBeUndefined();
  });
});

/** Every app step answers `<its id> <the item it is at>`, except `boom`, which fails. */
async function answerOf(doc: WorkflowIR, trigger: Record<string, unknown>): Promise<unknown> {
  const provider = {
    key: 'memory',
    runAction: ({ props }: { props: { says: string; item?: string | number } }) =>
      props.says === 'boom'
        ? Promise.reject(new Error('boom'))
        : Promise.resolve({ output: props.item === undefined ? props.says : `${props.says} ${props.item}` }),
  } as unknown as ManagedIntegrationProvider;
  const run = await new DagInterpreter(provider).run(compileForRun(doc), {
    externalUserId: 'u',
    initialScope: { trigger },
  });
  return extractChatReply(doc, run, null);
}

describe('extractChatReply — a workflow that ends in a loop', () => {
  const says = (id: string, item?: string): IRNode => ({
    ...node(id),
    parameters: { says: id, ...(item ? { item } : {}) },
  });
  const each = (id: string, items = '{{trigger.names}}'): IRNode => ({
    ...node(id, 'orchestr:loop'),
    parameters: { items },
  });
  const wire = (source: string, target: string, port = 0, lane = 'main'): IREdge => ({
    ...edge(source, target),
    id: `${source}-${port}-${lane}->${target}`,
    source_port: port,
    port_type: lane,
  });
  const chat = node('chat', 'orchestr:chat');
  const names = ['Ann', 'Ben'];

  it('answers with the list of its rounds', async () => {
    const doc = ir([chat, each('loop'), says('hi', '{{item}}')], [wire('chat', 'loop'), wire('loop', 'hi')]);
    expect(await answerOf(doc, { names })).toEqual([{ hi: 'hi Ann' }, { hi: 'hi Ben' }]);
  });

  it('answers with what each round ended on, not with its steps in between, in a loop inside it too', async () => {
    const doc = ir(
      [
        chat,
        each('loop'),
        says('look'),
        each('inner', '{{trigger.days}}'),
        says('read'),
        says('hi', '{{item}}'),
      ],
      [
        wire('chat', 'loop'),
        wire('loop', 'look'),
        wire('look', 'inner'),
        wire('inner', 'read'),
        wire('read', 'hi'),
      ],
    );
    expect(await answerOf(doc, { names, days: ['Mon'] })).toEqual([
      { inner: [{ hi: 'hi Mon' }] },
      { inner: [{ hi: 'hi Mon' }] },
    ]);
  });

  it('answers with an empty round where an If in it led nowhere', async () => {
    const doc = ir(
      [chat, each('loop'), node('gate', 'orchestr:if'), says('hi', '{{item}}')],
      [wire('chat', 'loop'), wire('loop', 'gate'), wire('gate', 'hi')],
    );
    doc.nodes[2]!.parameters = { left: '{{item}}', op: 'eq', right: 'Ann' };
    expect(await answerOf(doc, { names })).toEqual([{ hi: 'hi Ann' }, {}]);
  });

  it('answers with an empty list for a loop inside it that had nothing to go through', async () => {
    const doc = ir(
      [chat, each('loop'), each('inner', '{{trigger.days}}'), says('hi', '{{item}}')],
      [wire('chat', 'loop'), wire('loop', 'inner'), wire('inner', 'hi')],
    );
    expect(await answerOf(doc, { names, days: [] })).toEqual([{ inner: [] }, { inner: [] }]);
  });

  it('answers with what each round ended on where an error output inside it handled a failure', async () => {
    const steps = [chat, each('loop'), says('boom'), says('sorry')];
    const wires = [wire('chat', 'loop'), wire('loop', 'boom'), wire('boom', 'sorry', 0, 'error')];
    expect(await answerOf(ir(steps, wires), { names })).toEqual([{ sorry: 'sorry' }, { sorry: 'sorry' }]);
    const gate = node('gate', 'orchestr:if');
    gate.parameters = { left: '{{item}}', op: 'eq', right: 'Ann' };
    const some = [...wires.slice(0, 2), wire('boom', 'gate', 0, 'error'), wire('gate', 'sorry')];
    expect(await answerOf(ir([...steps, gate], some), { names })).toEqual([
      { sorry: 'sorry' },
      { boom: expect.objectContaining({ __errored: true }) },
    ]);
  });

  it('answers with nothing when an error output inside it ended the run, as the drawing can’t go on after it', async () => {
    const doc = ir(
      [chat, each('loop'), says('look'), says('boom'), says('sorry')],
      [
        wire('chat', 'loop'),
        wire('loop', 'look'),
        wire('look', 'boom'),
        wire('boom', 'sorry', 0, 'error'),
        wire('sorry', 'boom'),
      ],
    );
    expect(await answerOf(doc, { names })).toBeUndefined();
  });

  it('answers with an empty list when there was nothing to go through', async () => {
    const doc = ir(
      [chat, each('loop'), says('hi', '{{item}}'), node('gate', 'orchestr:if'), says('never')],
      [wire('chat', 'loop'), wire('loop', 'hi'), wire('chat', 'gate'), wire('gate', 'never')],
    );
    doc.nodes[3]!.parameters = { left: '1', op: 'eq', right: '2' };
    expect(await answerOf(doc, { names: [] })).toEqual([]);
  });

  it('answers with the rounds a finished run kept, when only its outputs are left', () => {
    const doc = ir([chat, each('loop'), says('hi')], [wire('chat', 'loop'), wire('loop', 'hi')]);
    const kept = { trigger: { names }, loop: [{ hi: 'hi Ann' }] };
    expect(extractChatReply(doc, { planId: 'p', outputs: kept, trace: [] }, null)).toEqual(kept.loop);
  });

  it('answers with the rounds of a While loop too', async () => {
    const twice = {
      mode: 'while',
      condition: { left: '{{loopRound}}', op: 'lt', right: 1 },
      max_iterations: 5,
    };
    const doc = ir(
      [chat, { ...node('loop', 'orchestr:loop'), parameters: twice }, says('hi', '{{loopRound}}')],
      [wire('chat', 'loop'), wire('loop', 'hi')],
    );
    expect(await answerOf(doc, {})).toEqual([{ hi: 'hi 0' }, { hi: 'hi 1' }]);
  });

  it('answers with the outer loop when a loop inside it ran last', async () => {
    const doc = ir(
      [chat, each('loop'), each('inner'), says('hi', '{{item}}')],
      [wire('chat', 'loop'), wire('loop', 'inner'), wire('inner', 'hi')],
    );
    expect(await answerOf(doc, { names: ['Ann'] })).toEqual([{ inner: [{ hi: 'hi Ann' }] }]);
  });

  it('answers with the loop an error output led to', async () => {
    const doc = ir(
      [chat, says('boom'), each('loop'), says('hi', '{{item}}')],
      [wire('chat', 'boom'), wire('boom', 'loop', 0, 'error'), wire('loop', 'hi')],
    );
    expect(await answerOf(doc, { names })).toEqual([{ hi: 'hi Ann' }, { hi: 'hi Ben' }]);
  });

  it('answers with the step after the loop where there is one, whichever step inside ran last', async () => {
    const doc = ir(
      [chat, each('loop'), says('hi', '{{item}}'), says('after')],
      [wire('chat', 'loop'), wire('loop', 'hi'), wire('loop', 'after', 1)],
    );
    expect(await answerOf(doc, { names })).toBe('after');
  });

  it('answers with whichever ending finished last when a step runs beside the loop', async () => {
    const steps = [chat, each('loop'), says('hi', '{{item}}'), says('one'), says('two'), says('three')];
    const short = [wire('chat', 'loop'), wire('loop', 'hi'), wire('chat', 'one')];
    expect(await answerOf(ir(steps.slice(0, 4), short), { names })).toEqual([
      { hi: 'hi Ann' },
      { hi: 'hi Ben' },
    ]);
    const long = [...short, wire('one', 'two'), wire('two', 'three')];
    expect(await answerOf(ir(steps, long), { names: ['Ann'] })).toBe('three');
  });
});

describe('lastStepsRunTogether', () => {
  const chat = node('chat', 'orchestr:chat');
  const condition = { left: '{{trigger.chatInput}}', op: 'eq', right: 'a' };
  const router = (id: string): IRNode => ({ ...node(id, 'orchestr:if'), parameters: condition });
  const on = (source: string, target: string, source_port = 0, port_type = 'main'): IREdge => ({
    ...edge(source, target),
    id: `${source}:${source_port}:${port_type}->${target}`,
    source_port,
    port_type,
  });
  const found = (nodes: IRNode[], edges: IREdge[]) =>
    lastStepsRunTogether(compileForRun(ir([chat, ...nodes], edges)));

  it('names two that run side by side', () => {
    expect(found([node('save'), node('reply')], [on('chat', 'save'), on('chat', 'reply')])).toEqual([
      'save',
      'reply',
    ]);
  });

  it('names one that always runs and one that hangs on an If', () => {
    const nodes = [node('save'), router('if'), node('reply')];
    const edges = [on('chat', 'save'), on('chat', 'if'), on('if', 'reply', 1)];
    expect(found(nodes, edges)).toEqual(['save', 'reply']);
  });

  it('names one the trigger is wired to that an If leads to as well, since it always runs', () => {
    const nodes = [router('if'), node('save'), router('other'), node('reply')];
    const edges = [on('chat', 'if'), on('if', 'save'), on('chat', 'other'), on('other', 'reply')];
    expect(found(nodes, edges)).toBeNull();
    expect(found(nodes, [...edges, on('chat', 'save')])).toEqual(['save', 'reply']);
  });

  it('names two on the same way of an If, also past where other ways have met', () => {
    const nodes = [router('if'), node('a'), node('b'), node('met'), node('save'), node('reply')];
    const edges = [
      on('chat', 'if'),
      on('if', 'a', 0),
      on('if', 'b', 1),
      on('a', 'met'),
      on('b', 'met'),
      on('met', 'save'),
      on('met', 'reply'),
    ];
    expect(found(nodes, edges)).toEqual(['save', 'reply']);
  });

  it('names a loop nothing follows beside another last step, and never a step in its body', () => {
    const loop = { ...node('loop', 'orchestr:loop'), parameters: { items: '["a"]' } };
    const inLoop = [loop, node('x'), node('y')];
    const wires = [on('chat', 'loop'), on('loop', 'x'), on('loop', 'y')];
    expect(found(inLoop, wires)).toBeNull();
    expect(found([...inLoop, node('reply')], [...wires, on('chat', 'reply')])).toEqual(['loop', 'reply']);
  });

  it('names none beside a Wait, or a loop of nothing else, which end last and still never answer', async () => {
    const wait = {
      ...node('wait', 'orchestr:wait_for_duration'),
      parameters: { amount: 0.001, unit: 'minutes' },
    };
    const loop = { ...node('loop', 'orchestr:loop'), parameters: { items: '["a"]' } };
    const reply = { ...node('reply'), parameters: { says: 'hello' } };
    const beside = [on('chat', 'reply'), on('chat', 'wait')];
    expect(found([reply, wait], beside)).toBeNull();
    expect(await answerOf(ir([chat, reply, wait], beside), {})).toBe('hello');
    expect(
      await answerOf(ir([chat, reply, wait], [on('chat', 'reply'), on('reply', 'wait')]), {}),
    ).toBeUndefined();
    const inLoop = [on('chat', 'reply'), on('chat', 'loop'), on('loop', 'wait')];
    expect(found([reply, loop, wait], inLoop)).toBeNull();
    expect(await answerOf(ir([chat, reply, loop, wait], inLoop), {})).toBe('hello');
  });

  it('names one after a Wait, and one that waits for a decision, which do answer', () => {
    const wait = { ...node('wait', 'orchestr:wait_for_duration'), parameters: { amount: 1, unit: 'days' } };
    const later = [on('chat', 'reply'), on('chat', 'wait'), on('wait', 'chase')];
    expect(found([node('reply'), wait, node('chase')], later)).toEqual(['reply', 'chase']);
    const approval = { ...node('approve', 'orchestr:wait_for_event'), parameters: { topic: 'approval' } };
    expect(found([node('reply'), approval], [on('chat', 'reply'), on('chat', 'approve')])).toEqual([
      'reply',
      'approve',
    ]);
  });

  it('names none where only one of them can run', () => {
    const twoWays = [on('chat', 'if'), on('if', 'a', 0), on('if', 'b', 1)];
    expect(found([router('if'), node('a'), node('b')], twoWays)).toBeNull();
    // Whatever way is taken, `b` runs only where neither If led to `a`.
    const nodes = [router('if'), router('if2'), node('a'), node('b')];
    const edges = [on('chat', 'if'), on('if', 'a', 0), on('if', 'if2', 1), on('if2', 'a', 0)];
    expect(found(nodes, [...edges, on('if2', 'b', 1)])).toBeNull();
    const cases = [{ left: '{{trigger.chatInput}}', op: 'eq', right: 'a' }];
    const choose = { ...node('switch', 'orchestr:switch'), parameters: { cases } };
    const fallback = [on('chat', 'switch'), on('switch', 'a', 0), on('switch', 'b', 1)];
    expect(found([choose, node('a'), node('b')], fallback)).toBeNull();
  });

  it('names none that no run comes to, by a wire that doesn’t say which output of an If it leaves by', () => {
    const unsaid = (source: string, target: string) =>
      ({ id: `${source}->${target}`, source_node_id: source, target_node_id: target }) as IREdge;
    const nodes = [router('if'), node('a'), node('b')];
    const never = [on('chat', 'if'), unsaid('if', 'a'), unsaid('if', 'b')];
    expect(found(nodes, never)).toBeNull();
    const beside = [unsaid('chat', 'save'), unsaid('a', 'reply'), unsaid('save', 'reply'), on('chat', 'c')];
    expect(found([...nodes, node('save'), node('reply'), node('c')], [...never, ...beside])).toEqual([
      'reply',
      'c',
    ]);
  });

  it('names none where two Ifs decide apart, which may exclude each other', () => {
    const nodes = [router('one'), router('two'), node('a'), node('b')];
    const edges = [on('chat', 'one'), on('chat', 'two'), on('one', 'a'), on('two', 'b')];
    expect(found(nodes, edges)).toBeNull();
  });

  it("names none for a step's error output, nor for an agent's tool", () => {
    const failing = [on('chat', 'look'), on('look', 'reply'), on('look', 'sorry', 0, 'error')];
    expect(found([node('look'), node('reply'), node('sorry')], failing)).toBeNull();
    const model = { provider: 'claude', model: 'claude-opus-4-8' };
    const agent = { ...node('agent', 'orchestr:agent'), parameters: { input: 'hi', model } };
    expect(found([agent, node('tool')], [on('chat', 'agent'), on('agent', 'tool', 0, 'tool')])).toBeNull();
  });

  it('names none once there are too many ways to tell', () => {
    const steps: IRNode[] = [];
    const edges: IREdge[] = [];
    let last = 'chat';
    for (let i = 0; i < 1_000; i++) {
      steps.push(router(`if${i}`), node(`a${i}`), node(`b${i}`), node(`m${i}`));
      edges.push(on(last, `if${i}`), on(`if${i}`, `a${i}`, 0), on(`if${i}`, `b${i}`, 1));
      edges.push(on(`a${i}`, `m${i}`), on(`b${i}`, `m${i}`));
      last = `m${i}`;
    }
    const plan = compileForRun(
      ir([chat, ...steps, node('x'), node('y')], [...edges, on(last, 'x'), on(last, 'y')]),
    );
    expect(lastStepsRunTogether(plan)).toBeNull();
  });
});
