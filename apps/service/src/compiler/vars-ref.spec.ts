import type { IRNode } from '../ir/models';
import { compileWorkflowIrDag } from './compile-ir-dag';

const step = (parameters: Record<string, unknown>, node_type = 'slack.send_message'): IRNode => ({
  id: 'post',
  name: 'Post to Slack',
  node_type,
  type_version: 1,
  parameters,
  position: { x: 0, y: 0 },
  metadata: {},
});
const compile = (...nodes: IRNode[]) =>
  compileWorkflowIrDag({
    version: '1',
    name: 'wf',
    description: '',
    nodes,
    edges: [],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  });

describe('a step that holds {{$vars…}}', () => {
  it.each([
    ['{{$vars.channel}}', '{{$vars.channel}}'],
    ['To {{ $vars.channel }}, please', '{{$vars.channel}}'],
    ['{{$vars}}', '{{$vars}}'],
    ['{{$vars.a.b}}', '{{$vars.a}}'],
    ['{{$vars["a"]}}', '{{$vars}}'],
    ['{{{$vars.channel}}}', '{{$vars.channel}}'],
    ['{{trigger.x}} {{ {{$vars.channel}}', '{{$vars.channel}}'],
  ])('%s', (text, shown) => {
    const run = () => compile(step({ blocks: [{ text }] }));
    let refusal: unknown;
    try {
      run();
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toMatchObject({
      message: `"Post to Slack" uses ${shown}, which needs a newer Sarati. Update Sarati, or write the value into the step itself.`,
      status: 400,
      details: { code: 'needs_newer_version', node_id: 'post' },
    });
  });

  it.each([
    '{{$name}}',
    '{{$varsity.team}}',
    '{{$vars-x}}',
    '$vars.channel',
    '{$vars.channel}',
    '{{vars.x}}',
    '{{a {$vars.x}}',
  ])('is not one that holds %s', (text) => {
    expect(() => compile(step({ text }))).not.toThrow();
  });

  it('is neither a trigger nor a Code step, which fill no reference', () => {
    expect(() =>
      compile(
        { ...step({ path: '{{$vars.path}}' }, 'orchestr:webhook'), id: 'hook' },
        step({ language: 'js', code: 'return "{{$vars.channel}}";' }, 'orchestr:code'),
      ),
    ).not.toThrow();
  });
});
