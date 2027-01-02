import type { IREdge, IRNode, WorkflowIR } from '../ir/models';
import { compileForRun } from './compile-for-run';
import { compileWorkflowIrDag, valuesFilledIn } from './compile-ir-dag';
import { seeded } from '../runtime/random-dag-plan.testkit';
import { codeStepsWithVars, varsLeftAsText, varsUsedBy } from './vars-used';

const step = (
  parameters: Record<string, unknown>,
  node_type = 'slack.send_message',
  id = 'post',
): IRNode => ({
  id,
  name: id === 'post' ? 'Post to Slack' : id,
  node_type,
  type_version: 1,
  parameters,
  position: { x: 0, y: 0 },
  metadata: {},
});
const wire = (from: string, to: string, port_type = 'main', source_port = 0): IREdge => ({
  id: `${from}-${to}-${port_type}`,
  source_node_id: from,
  source_port,
  target_node_id: to,
  target_port: 0,
  port_type,
});
const doc = (nodes: IRNode[], edges: IREdge[] = []): WorkflowIR => ({
  version: '1',
  name: 'wf',
  description: '',
  nodes,
  edges,
  settings: { execution_order: 'v1', extra: {} },
  metadata: {},
});
const compile = (nodes: IRNode[], edges?: IREdge[]) => compileForRun(doc(nodes, edges));
const fits = (made: () => unknown): boolean => {
  try {
    made();
    return true;
  } catch {
    return false;
  }
};
const refusalOf = (run: () => unknown): unknown => {
  try {
    run();
  } catch (err) {
    return err;
  }
  return null;
};

describe('{{$vars.<name>}} in a step', () => {
  it.each([
    ['{{$vars.channel}}', '{{vars$.channel}}'],
    ['To {{ $vars.channel }}, please', 'To {{vars$.channel}}, please'],
    ['{{$vars . channel}}', '{{vars$.channel}}'],
    ['={{$vars.channel}}', '{{vars$.channel}}'],
    ['{{$vars.a}}{{trigger.b}}{{$vars.c_2}}', '{{vars$.a}}{{trigger.b}}{{vars$.c_2}}'],
    ['{"limit":{{$vars.limit}}}', '{"limit":{{vars$.limit}}}'],
    ['{{$vars.constructor}}', '{{vars$.constructor}}'],
    ['{{trigger.city ?? $vars.city}}', '{{trigger.city ?? vars$.city}}'],
    ['{{trigger.city ??  trigger.town ?? "$vars.c" }}', '{{trigger.city ??  trigger.town ?? "$vars.c" }}'],
    ['{{trigger.city ?? vars$.city}}', '{{trigger.city ?? vars$ .city}}'],
    ['{{trigger.city ?? vars$}}', '{{trigger.city ?? vars$}}'],
    ['{{$other.city ?? vars$.city}}', '{{$other.city ?? vars$.city}}'],
  ])('is read from what the run keeps: %s', (text, read) => {
    expect(compile([step({ blocks: [{ text }] })]).nodes[0]).toMatchObject({
      props: { blocks: [{ text: read }] },
    });
  });

  it.each([
    ['{{$vars}}', '{{$vars}}'],
    ['{{$vars.}}', '{{$vars.}}'],
    ['{{ $vars.a.b }}', '{{$vars.a.b}}'],
    ['{{$vars["a"]}}', '{{$vars["a"]}}'],
    ['{{$vars.Channel}}', '{{$vars.Channel}}'],
    ['{{$vars.sales-channel}}', '{{$vars.sales-channel}}'],
    ['{{.$vars.channel}}', '{{.$vars.channel}}'],
    ['{{{$vars.channel}}}', '{{{$vars.channel}}'],
    ['{{trigger.x}} {{ {{$vars.channel}}', '{{{{$vars.channel}}'],
    ['{{vars$.channel}}', '{{vars$.channel}}'],
    ['{{ vars$ }}', '{{vars$}}'],
    ['{{. vars$ . channel}}', '{{. vars$ . channel}}'],
    [`{{$vars.${'a'.repeat(80)}}}`, `{{$vars.${'a'.repeat(54)}…}}`],
  ])('is refused when it names no variable: %s', (text, shown) => {
    expect(refusalOf(() => compile([step({ text })]))).toMatchObject({
      message: `"Post to Slack" has ${shown}, which names no variable. Write {{$vars.name}}, with the variable's own name after the dot.`,
      status: 400,
      details: { code: 'names_no_variable', node_id: 'post' },
    });
  });

  it('is refused by the id of a step that has no name', () => {
    const unnamed = { ...step({ text: '{{$vars}}' }), name: '' };
    expect(refusalOf(() => compile([unnamed]))).toMatchObject({
      message: expect.stringMatching(/^"post" has \{\{\$vars\}\}, /) as string,
    });
  });

  it.each([
    '{{$name}}',
    '{{$varsity.team}}',
    '{{$vars-x}}',
    '$vars.channel',
    '{$vars.channel}',
    '{{vars.x}}',
    '{{trigger.vars$}}',
    '{{a {$vars.x}}',
  ])('is not one that holds %s', (text) => {
    expect(compile([step({ text })]).nodes[0]).toMatchObject({ props: { text } });
    expect(varsUsedBy(doc([step({ text })]))).toEqual([]);
  });
});

describe('the name a run keeps its variables under', () => {
  it('is no id for a step, a tool or a ready-made plan’s step', () => {
    expect(() => compile([step({}, undefined, 'vars$')])).toThrow(
      `Node id "vars$" is taken: a run keeps the workflow's variables under it`,
    );
  });

  it("is no name for a loop's item", () => {
    const loop = step({ items: '{{trigger.rows}}', item_var: ' vars$ ' }, 'orchestr:loop', 'each');
    expect(refusalOf(() => compile([loop]))).toMatchObject({
      message: `Loop "each" can't call its item "vars$": a run keeps the workflow's variables under that name.`,
      details: { node_id: 'each' },
    });
  });
});

/** One variable, named after its field, in every field a step of each type has. */
const v = (name: string) => `{{$vars.${name}}}`;
const when = (at: string, op = 'eq') => ({ left: v(`${at}_left`), op, right: v(`${at}_right`) });
const agent = step({ system_prompt: v('prompt'), input: v('task') }, 'orchestr:agent', 'ai');

describe('which variables a workflow reads', () => {
  it.each<[string, IRNode[], IREdge[], string[], string[]]>([
    [
      'an app step, but not its account',
      [step({ text: v('text'), connectionId: v('account'), blocks: [{ url: v('deep') }] })],
      [],
      ['text', 'deep'],
      ['post'],
    ],
    ['an If', [step(when('if'), 'orchestr:if')], [], ['if_left', 'if_right'], []],
    ['an If that compares with nothing', [step(when('if', 'truthy'), 'orchestr:if')], [], ['if_left'], []],
    [
      "a Switch's cases",
      [step({ cases: [when('one'), when('two', 'falsy')] }, 'orchestr:switch')],
      [],
      ['one_left', 'one_right', 'two_left'],
      [],
    ],
    ["a loop's items", [step({ items: v('items') }, 'orchestr:loop')], [], ['items'], []],
    [
      "a while loop's condition",
      [
        step(
          { mode: 'while', max_iterations: 3, condition: when('while'), items: v('old') },
          'orchestr:loop',
        ),
      ],
      [],
      ['while_left', 'while_right'],
      [],
    ],
    ["an agent's task, but not its instructions", [agent], [], ['task'], ['ai']],
    [
      'a tool, but not what the model is told of it',
      [agent, step({ text: v('text'), tool_description: v('told') })],
      [wire('ai', 'post', 'tool')],
      ['task', 'text'],
      ['ai', 'post'],
    ],
    [
      'a workflow called as a step',
      [step({ workflow_id: 'other', input: { to: v('to') } }, 'orchestr:call_workflow')],
      [],
      ['to'],
      [],
    ],
    [
      'nothing of a workflow called as a tool, whose input the model writes',
      [agent, step({ workflow_id: 'other', input: { to: v('to') } }, 'orchestr:call_workflow')],
      [wire('ai', 'post', 'tool')],
      ['task'],
      ['ai', 'post'],
    ],
    [
      'a workflow called as a step, also with a tool wire from a step that is no agent',
      [
        step({ text: 'hi' }, undefined, 'app'),
        step({ workflow_id: 'other', input: { to: v('to') } }, 'orchestr:call_workflow'),
      ],
      [wire('app', 'post', 'tool')],
      ['to'],
      [],
    ],
    [
      'a workflow called as a step, and as a tool of an agent on an error output',
      [
        step({ text: 'hi' }, undefined, 'app'),
        agent,
        step({ workflow_id: 'other', input: { to: v('to') } }, 'orchestr:call_workflow'),
      ],
      [wire('app', 'post'), wire('app', 'ai', 'error'), wire('ai', 'post', 'tool')],
      ['task', 'to'],
      ['ai'],
    ],
    [
      'a workflow called as a step, and bound to the agent it leads to',
      [
        step({ text: 'hi' }, undefined, 'app'),
        step({ workflow_id: 'other', input: { to: v('to') } }, 'orchestr:call_workflow'),
        agent,
      ],
      [wire('ai', 'post', 'tool'), wire('post', 'ai')],
      ['to', 'task'],
      ['ai'],
    ],
    [
      'an agent as a step, also bound to another on its error output, whose tool it can not be',
      [step({ text: 'hi' }, undefined, 'app'), agent, step({ input: v('sorry') }, 'orchestr:agent', 'sorry')],
      [wire('app', 'ai'), wire('ai', 'sorry', 'error'), wire('sorry', 'ai', 'tool')],
      ['task', 'sorry'],
      ['ai'],
    ],
    [
      'an If bound as a tool, which it can not be, to an agent that another of its tools leads to',
      [
        agent,
        step(when('seen'), 'orchestr:if', 'check'),
        step({ workflow_id: 'other', input: { to: v('to') } }, 'orchestr:call_workflow', 'calls'),
      ],
      [wire('ai', 'check', 'tool'), wire('ai', 'calls', 'tool'), wire('calls', 'ai')],
      ['task', 'seen_left', 'seen_right', 'to'],
      ['ai'],
    ],
    ['nothing of a Wait', [step({ topic: v('topic') }, 'orchestr:wait_for_event')], [], [], ['post']],
    ['nothing of a trigger', [step({ path: v('path') }, 'orchestr:webhook')], [], [], ['post']],
    [
      'nothing of a Code step',
      [step({ language: 'js', code: `return "${v('code')}";` }, 'orchestr:code')],
      [],
      [],
      [],
    ],
  ])('%s', (_, nodes, edges, used, asText) => {
    const plan = JSON.stringify(compile(nodes, edges));
    const read = [...plan.matchAll(/\{\{vars\$\.(\w+)\}\}/g)].map(([, name]) => name!);
    expect(read.sort()).toEqual([...used].sort());
    expect(varsUsedBy(doc(nodes, edges)).map(({ name }) => name)).toEqual(used);
    expect([...varsLeftAsText(valuesFilledIn(doc(nodes, edges))).keys()].sort()).toEqual([...asText].sort());
  });

  it('names each once for every step that reads it, in the order of the document, steps behind a condition and in an error output included', () => {
    const nodes = [
      step({}, 'orchestr:webhook', 'hook'),
      step({ left: v('a'), op: 'eq', right: v('a') }, 'orchestr:if', 'if'),
      step({ text: `${v('b')} ${v('a')} ${v('b')}` }),
      { ...step({ text: v('c') }, undefined, 'sorry'), name: '' },
    ];
    const edges = [wire('hook', 'if'), wire('if', 'post', 'main', 1), wire('post', 'sorry', 'error')];
    expect(varsUsedBy(doc(nodes, edges))).toEqual([
      { name: 'a', node_id: 'if', node_name: 'if' },
      { name: 'b', node_id: 'post', node_name: 'Post to Slack' },
      { name: 'a', node_id: 'post', node_name: 'Post to Slack' },
      { name: 'c', node_id: 'sorry', node_name: 'sorry' },
    ]);
  });

  it('is what the compiled plan reads, in thousands of random drawings that compile', () => {
    const random = seeded(74);
    const roll = (sides: number): number => Math.floor(random() * sides);
    const KINDS: Record<string, (value: string) => Record<string, unknown>> = {
      'text.concat': (value) => ({ texts: [value] }),
      'orchestr:agent': (value) => ({ system_prompt: 'x', input: value }),
      'orchestr:call_workflow': (value) => ({ workflow_id: 'other', input: { to: value } }),
      'orchestr:if': (value) => ({ left: value, op: 'eq', right: 'x' }),
      'orchestr:loop': (value) => ({ items: value }),
    };
    const kinds = Object.keys(KINDS);
    const seen = { compiled: 0, asBoth: 0, tooLarge: 0 };
    // Beside each drawing, more than a run may hold, so that its steps are read one by one.
    const row = (prefix: string) =>
      Array.from({ length: 100 }, (_, i) => step({ texts: ['x'] }, 'text.concat', `${prefix}${i}`));
    const [sharing, path] = [row('sharing'), row('path')];
    const large = {
      nodes: [...sharing, ...path],
      edges: [
        ...sharing.map(({ id }) => wire(id, 'path0', 'error')),
        ...path.slice(1).map(({ id }, i) => wire(`path${i}`, id)),
        // Leading back, the path is copied for each step that shares it.
        wire('sharing0', 'sharing1'),
        wire('path99', 'sharing1'),
      ],
    };
    expect(() => compile(large.nodes, large.edges)).toThrow('too large to run');
    while (seen.compiled < 4000) {
      const steps = Array.from({ length: 3 + roll(5) }, (_, i) => {
        const kind = kinds[roll(kinds.length)]!;
        return step(KINDS[kind]!(v(`v${i}`)), kind, `n${i}`);
      });
      const nodes = [step({}, 'orchestr:webhook', 'start'), ...steps];
      const edges = Array.from({ length: steps.length + roll(3) }, () => {
        const from = nodes[roll(nodes.length)]!;
        const bindsTools = from.node_type === 'orchestr:agent' && roll(2) === 0;
        const twoOutputs = ['orchestr:if', 'orchestr:loop'].includes(from.node_type);
        const port = bindsTools ? 'tool' : ['main', 'main', 'error'][roll(3)]!;
        return wire(from.id, steps[roll(steps.length)]!.id, port, twoOutputs ? roll(2) : 0);
      });
      let plan: string;
      try {
        plan = JSON.stringify(compile(nodes, edges));
      } catch {
        continue;
      }
      seen.compiled += 1;
      const tools = new Set(edges.filter((e) => e.port_type === 'tool').map((e) => e.target_node_id));
      if (edges.some((e) => e.port_type !== 'tool' && tools.has(e.target_node_id))) seen.asBoth += 1;
      const read = [...new Set([...plan.matchAll(/\{\{vars\$\.(\w+)\}\}/g)].map(([, name]) => name!))];
      const used = varsUsedBy(doc(nodes, edges)).map(({ name }) => name);
      const tooLarge = doc([...nodes, ...large.nodes], [...edges, ...large.edges]);
      // One whose handlers lead back into the flow is refused beside it for that.
      const isLarge = fits(() => compileWorkflowIrDag(doc(nodes, edges), undefined, undefined, 'lanes'));
      if (isLarge) seen.tooLarge += 1;
      const usedThere = isLarge ? varsUsedBy(tooLarge).map(({ name }) => name) : read;
      // Only a tool can be named for more there than it reads.
      const more = usedThere.filter((name) => !read.includes(name) && !tools.has(name.replace('v', 'n')));
      const missed = read.filter((name) => !usedThere.includes(name));
      if (used.sort().join() !== read.sort().join() || more.length > 0 || missed.length > 0) {
        throw new Error(
          `reads ${read.join()}, named ${used.join()}, too large ${usedThere.join()}: ${JSON.stringify({ nodes, edges })}`,
        );
      }
    }
    expect(seen.asBoth).toBeGreaterThan(100);
    expect(seen.tooLarge).toBeGreaterThan(2000);
  });

  it('are found in a drawing too large for a run without going through each copy of an error path', () => {
    const [sharing, own, path] = ['a', 'b', 'c'].map((prefix) =>
      Array.from({ length: 300 }, (_, i) => step({ text: v(prefix) }, undefined, `${prefix}${i}`)),
    );
    let looks = 0;
    Object.defineProperty(path![0]!, 'node_type', {
      enumerable: true,
      get: () => {
        looks += 1;
        return 'slack.send_message';
      },
    });
    // Each has a first step of its own on its error output, so no two copies are the same.
    const edges = [
      ...sharing!.flatMap(({ id }, i) => [wire(id, `b${i}`, 'error'), wire(`b${i}`, 'c0')]),
      ...path!.slice(1).map(({ id }, i) => wire(`c${i}`, id)),
    ];
    const used = varsUsedBy(doc([...sharing!, ...own!, ...path!], edges));
    expect(used).toHaveLength(900);
    expect(looks).toBeLessThan(300);
  });

  it('leaves out what names no variable', () => {
    expect(varsUsedBy(doc([step({ text: `{{$vars}} ${v('a')} {{$vars.a.b}}` })]))).toMatchObject([
      { name: 'a' },
    ]);
  });

  it('says nothing of a step that can’t be compiled, or of a document that is none', () => {
    expect(varsUsedBy(doc([step({ text: v('a') }, 'nobody:knows'), step({ text: v('b') })]))).toMatchObject([
      { name: 'b' },
    ]);
    for (const nodes of [undefined, 'x', [null, 'x', {}, { id: 'a', node_type: 'slack.send_message' }]]) {
      expect(varsUsedBy({ nodes, edges: [null, {}] })).toEqual([]);
      expect(varsLeftAsText(valuesFilledIn({ nodes })).size).toBe(0);
    }
  });
});

describe('the Code steps that mention $vars', () => {
  const code = (id: string, text: unknown): IRNode => step({ code: text }, 'orchestr:code', id);

  it('are named in the order they stand, whatever way they read it, and nothing else is', () => {
    const nodes = [
      code('dot', 'return $vars.channel;'),
      step({ text: '{{$vars.channel}}' }),
      code('all', 'const { a } = $vars;'),
      code('mine', 'const my$vars = 1; return my$vars + $varsity;'),
      code('none', 'return 1;'),
      { ...code('', 'return $vars[trigger.name];'), id: 'unnamed' },
    ];
    expect(codeStepsWithVars(doc(nodes))).toEqual([
      { node_id: 'dot', node_name: 'dot' },
      { node_id: 'all', node_name: 'all' },
      { node_id: 'unnamed', node_name: 'unnamed' },
    ]);
  });

  it('are none in a document that has no code, or is not whole', () => {
    const half = [{ id: 'a', node_type: 'orchestr:code' }, null, 'x', code('b', 5)] as never;
    expect([doc([]), {}, { nodes: 'x' }, { nodes: half }].map((ir) => codeStepsWithVars(ir))).toEqual([
      [],
      [],
      [],
      [],
    ]);
  });
});
