import type { IREdge, IRNode, WorkflowIR } from '../ir/models';
import { RuntimeCompiler } from '../runtime/runtime-compiler';
import { compileWorkflowIrDag } from './compile-ir-dag';
import { assertReadsNoVariable, varsLeftAsText, varsUsedBy } from './vars-used';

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
const compile = (nodes: IRNode[], edges?: IREdge[]) => compileWorkflowIrDag(doc(nodes, edges));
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
    expect([...varsLeftAsText(doc(nodes, edges)).keys()].sort()).toEqual([...asText].sort());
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
      expect(varsLeftAsText({ nodes }).size).toBe(0);
    }
  });

  it('is refused until a run can be given their values', () => {
    expect(refusalOf(() => assertReadsNoVariable(doc([step({ text: v('channel') })])))).toMatchObject({
      message:
        '"Post to Slack" uses {{$vars.channel}}, which needs a newer Sarati. Update Sarati, or write the value into the step itself.',
      status: 400,
      details: { code: 'needs_newer_version', node_id: 'post' },
    });
    expect(() => assertReadsNoVariable(doc([step({ text: '{{trigger.x}}' })]))).not.toThrow();
    expect(() => new RuntimeCompiler().compile(doc([step({ text: v('channel') })]))).toThrow(
      'needs a newer Sarati',
    );
  });
});
