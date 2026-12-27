import type { WorkflowIR } from '../ir/models';
import type { RunPlan } from './run-plan';
import { planRefusal } from './plan-size';
import { RuntimeCompiler } from './runtime-compiler';

const step = (id: string, text: string): Record<string, unknown> => ({
  id,
  name: `Step ${id}`,
  node_type: 'slack.send_channel_message',
  parameters: { text },
});
const workflow = (...nodes: Array<Record<string, unknown>>): WorkflowIR =>
  ({ name: 'w', nodes, edges: [] }) as unknown as WorkflowIR;

describe('what a plan says of the variables its steps read', () => {
  const compiler = new RuntimeCompiler();

  it('is each name once, with the first step that reads it', () => {
    const plan = compiler.compile(
      workflow(step('a', '{{$vars.channel}}'), step('b', '{{$vars.team}} {{$vars.channel}}')),
    );
    expect(plan.vars).toEqual([
      { name: 'channel', node_id: 'a', node_name: 'Step a' },
      { name: 'team', node_id: 'b', node_name: 'Step b' },
    ]);
  });

  it('is nothing at all when they read none', () => {
    expect(compiler.compile(workflow(step('a', 'hello')))).not.toHaveProperty('vars');
  });

  it('is nothing for a plan a caller made, whatever that says', () => {
    const plan = { id: 'p', nodes: [], vars: [{ name: 'channel' }] } as unknown as RunPlan;
    expect(compiler.fromRunPlan(plan)).not.toHaveProperty('vars');
  });
});

describe('a workflow too large for a run', () => {
  const compiler = new RuntimeCompiler();
  const many = Array.from({ length: 10_001 }, (_, i) => step(`s${i}`, 'x'));

  it('compiles to a plan without its steps, which is refused as they would be', () => {
    const plan = compiler.compile(workflow(...many));
    expect(plan).toEqual({ id: 'w', nodes: [], tooLarge: '10,000 steps' });
    const whole = compiler.compileCalled(workflow(...many), 'called');
    expect(whole.nodes).toHaveLength(10_001);
    expect(planRefusal(plan)).toEqual(planRefusal(whole));
  });

  it('does so too when its loops are nested too deeply', () => {
    const loops = Array.from({ length: 66 }, (_, i) => ({
      ...step(`l${i}`, 'x'),
      node_type: 'orchestr:loop',
      parameters: { items: '{{trigger.rows}}' },
    }));
    const nested = workflow(...loops, step('in', 'x'));
    const edges = nested.nodes.slice(1).map(({ id }, i) => ({
      id: `to-${id}`,
      source_node_id: nested.nodes[i]!.id,
      source_port: 0,
      target_node_id: id,
      target_port: 0,
      port_type: 'main',
    }));
    const plan = compiler.compile({ ...nested, edges });
    expect(plan).toEqual({ id: 'w', nodes: [], tooLarge: '200 levels' });
    expect(planRefusal(plan)).toMatchObject({
      message: 'This data is nested too deeply: more than 200 levels.',
      details: { code: 'data_too_deep' },
    });
  });
});
