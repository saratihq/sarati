import { emptySettings, type IREdge, type IRNode, type WorkflowIR } from '../ir/models';
import { compileWorkflowIrDag } from '../compiler/compile-ir-dag';
import type { ManagedIntegrationProvider } from '../providers/managed-integration-provider';
import { DagInterpreter } from '../runtime/dag-interpreter';
import type { RunResult } from '../runtime/run-plan';
import { extractChatReply } from '../runtime/terminal-output';

/**
 * The deterministic chat-reply rule: reply = the future respond
 * node's output if present, else the unique terminal leaf, else the LAST-EXECUTED leaf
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
    const reply = extractChatReply(doc, result({ step: '[hi]', sink: 'reply=[hi]' }, ['step', 'sink']));
    expect(reply).toBe('reply=[hi]');
  });

  it('the chat trigger itself is never treated as a leaf', () => {
    // A lone chat node with a single step: the step (not the trigger) is the leaf.
    const doc = ir([node('chat', 'orchestr:chat'), node('only')], [edge('chat', 'only')]);
    expect(extractChatReply(doc, result({ only: 'answer' }, ['only']))).toBe('answer');
  });

  it('multiple leaves: the LAST-EXECUTED leaf wins (via the ordered trace), not an arbitrary key', () => {
    // chat → a → leafA ; chat → b → leafB. Both leafA and leafB are terminal leaves.
    const doc = ir(
      [node('chat', 'orchestr:chat'), node('a'), node('b'), node('leafA'), node('leafB')],
      [edge('chat', 'a'), edge('chat', 'b'), edge('a', 'leafA'), edge('b', 'leafB')],
    );
    const outputs = { a: '1', b: '2', leafA: 'A', leafB: 'B' };
    // leafB executed last → it is the reply.
    expect(extractChatReply(doc, result(outputs, ['a', 'b', 'leafA', 'leafB']))).toBe('B');
    // Flip the execution order → leafA is now last.
    expect(extractChatReply(doc, result(outputs, ['b', 'a', 'leafB', 'leafA']))).toBe('A');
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
    expect(extractChatReply(doc, { planId: 'p', outputs, trace })).toBe('H');
  });

  it('SEAM: a future first-class orchestr:respond node takes precedence over the leaf rule', () => {
    const doc = ir(
      [node('chat', 'orchestr:chat'), node('respond', 'orchestr:respond'), node('sink')],
      [edge('chat', 'respond'), edge('respond', 'sink')],
    );
    // Even though `sink` is the leaf, the respond node's output is the reply.
    expect(
      extractChatReply(doc, result({ respond: 'the answer', sink: 'ignored' }, ['respond', 'sink'])),
    ).toBe('the answer');
  });

  it('no leaf (defensive) → null', () => {
    const doc = ir([node('chat', 'orchestr:chat')], []);
    expect(extractChatReply(doc, result({}, []))).toBeNull();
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

    const explicit = extractChatReply(ir(nodes, [edge('chat', 'gate'), edge('gate', 'leaf')]), stoppedShort);
    const omitted = extractChatReply(
      ir(nodes, [laneless('chat', 'gate'), laneless('gate', 'leaf')]),
      stoppedShort,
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
  const run = await new DagInterpreter(provider).run(compileWorkflowIrDag(doc), {
    externalUserId: 'u',
    initialScope: { trigger },
  });
  return extractChatReply(doc, run);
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

  it('answers with nothing when an error output inside it ended the run', async () => {
    const doc = ir(
      [chat, each('loop'), says('boom'), says('sorry')],
      [wire('chat', 'loop'), wire('loop', 'boom'), wire('boom', 'sorry', 0, 'error')],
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
    expect(extractChatReply(doc, { planId: 'p', outputs: kept, trace: [] })).toEqual(kept.loop);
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
