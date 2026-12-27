import { Logger } from '@nestjs/common';

import { compileForRun } from '../compiler/compile-for-run';
import type { RecordedRun } from '../dbos/recorded-run';
import { walkRun, type WalkedRun } from '../dbos/run-walk';
import { emptySettings, type IREdge, type IRNode, type WorkflowIR } from '../ir/models';
import type { ModelTurn } from '../runtime/agent';
import type { DagNode, DagPlan } from '../runtime/dag-plan';
import { withVariables } from '../runtime/run-names';
import type { TakenOver } from '../runtime/taken-over';
import type { Sent } from '../runtime/what-was-sent';
import { goOn, type GoingOn, type InTheWay, type RunVersion } from './going-on';
import { whatHappened } from './offer';

beforeAll(() => Logger.overrideLogger(false));

const MAX = 1_000;
// More than a run may hold in all, whatever one step may return.
const TOO_LARGE = 'x'.repeat(40 * 1024 * 1024);

const node = (
  id: string,
  parameters: Record<string, unknown> = {},
  node_type = 'gmail.send_email',
): IRNode => ({
  ...{ id, name: id, node_type, type_version: 1, parameters },
  ...{ position: { x: 0, y: 0 }, metadata: {} },
});
const wire = (from: string, to: string, port_type: IREdge['port_type'] = 'main', port = 0): IREdge => ({
  id: `${from}->${to}:${port}`,
  ...{ source_node_id: from, source_port: port, target_node_id: to, target_port: 0, port_type },
});
const drawn = (nodes: IRNode[], edges: IREdge[]): RunVersion => {
  const all = [node('trigger', {}, 'orchestr:webhook'), ...nodes];
  const ir: WorkflowIR = {
    ...{ version: '1', name: 'wf', description: '', nodes: all, edges },
    ...{ settings: emptySettings(), metadata: {} },
  };
  return { ir, plan: compileForRun(ir) };
};
const row = (...ids: string[]): RunVersion =>
  drawn(
    ids.map((id) => node(id)),
    ids.map((id, i) => wire(ids[i - 1] ?? 'trigger', id)),
  );

type Came = { output: unknown } | { sent?: Sent };

/** What the engine keeps of a run of `plan` in which each step came to `came`, in this order. */
const recordOf = (
  plan: DagPlan,
  came: Record<string, Came>,
  { takenOver, vars = {} }: { takenOver?: TakenOver; vars?: Record<string, string> } = {},
): RecordedRun => ({
  args: {
    ...{ plan, externalUserId: 'u', runId: 'u:run', takenOver },
    initialScope: withVariables({ trigger: { body: { rows: [1, 2] } } }, vars),
  },
  ops: Object.entries(came).map(([key, what], functionID) => ({
    ...{ functionID, name: `step|${plan.id}:${key}` },
    output: 'output' in what ? what.output : null,
    error: 'output' in what ? null : Object.assign(new Error('failed'), { name: 'StepBodyError', ...what }),
  })),
  cancelled: false,
});

async function walk(run: RecordedRun): Promise<WalkedRun> {
  const walked = await walkRun(run, MAX);
  if (!walked) throw new Error('the record tells no story');
  return walked;
}

function next(before: RunVersion, now: RunVersion, walked: WalkedRun, runId: string, ...changed: string[]) {
  const nameOf = (id: string): string => (now.plan.nodes.some((n) => n.id === id) ? id : `old ${id}`);
  return goOn(before, now, { runId, walked, newValues: new Set(changed), nameOf });
}

function going(on: GoingOn | InTheWay): GoingOn {
  if ('why' in on) throw new Error(`${on.step} ${on.why}`);
  return on;
}

function told(walked: WalkedRun, { plan }: RunVersion) {
  const nameOf = (id: string): string => walked.taken?.names?.[id] ?? id;
  const { done, failed, from, unsure, agents } = whatHappened(walked, plan, nameOf, new Map());
  return {
    ...{ done: done.map(({ name, rounds }) => (rounds ? `${rounds} of ${name}` : name)), failed },
    ...{ from: from?.name ?? null, unsure: unsure.map(({ name }) => name), agents },
  };
}

const ok = { output: { output: 'fine' } };

describe('a third run', () => {
  const first = row('a', 'b', 'charge');
  const came: Record<string, Came> = { a: ok, b: ok, charge: { sent: 'unanswered' } };

  it.each([
    ['before the one that got no answer', ['a', 'b', 'new', 'charge']],
    ['before all of them', ['new', 'a', 'b', 'charge']],
  ])('names what the second never came to, where a new step stood %s', async (_where, ids) => {
    const one = await walk(recordOf(first.plan, came));
    const second = row(...ids);
    const { takenOver } = going(next(first, second, one, 'u:1'));
    const two = await walk(recordOf(second.plan, { new: { sent: 'refused' } }, { takenOver }));
    expect(told(two, second)).toMatchObject({ done: ['a', 'b'], from: 'new', unsure: ['charge'] });
    const third = going(next(second, second, two, 'u:2')).takenOver;
    expect(third.runs).toEqual(['u:2', 'u:1']);
    expect(Object.keys(third.steps)).toEqual(['a', 'b']);
    // The same request goes out under the first run's key.
    expect(third.begun.charge).toEqual(takenOver.begun.charge);
    expect(third.begun.charge).toMatchObject({ sent: 'unanswered', request: { key: 'u:run:charge' } });
  });

  it('knows a step the second version was without, by its name and as it was', async () => {
    const one = await walk(recordOf(first.plan, came));
    const without = row('new');
    const second = going(next(first, without, one, 'u:1'));
    expect(second.gone).toEqual(['charge']);
    expect(second.takenOver.names).toEqual({ a: 'old a', b: 'old b', charge: 'old charge' });
    const two = await walk(recordOf(without.plan, { new: {} }, second));
    expect(told(two, without)).toMatchObject({ done: ['old a', 'old b'], unsure: ['new', 'old charge'] });
    const back = going(next(without, row('a', 'b', 'new', 'charge'), two, 'u:2'));
    expect(back).toMatchObject({ added: ['charge'], gone: [], takenOver: { begun: { charge: {} } } });
    expect(Object.keys(back.takenOver.steps)).toEqual(['a', 'b']);
    // Done, it can't stand elsewhere now.
    const inside = drawn(
      [node('each', { items: '{{trigger.body.rows}}' }, 'orchestr:loop'), node('a'), node('new')],
      [wire('trigger', 'each'), wire('each', 'a'), wire('each', 'new', 'main', 1)],
    );
    expect(next(without, inside, two, 'u:2')).toEqual({ why: 'moved', step: 'a', rounds: null });
  });

  it('goes over the list a loop had begun with, though the second never came to it', async () => {
    const looped = (...before: string[]) =>
      drawn(
        [
          ...before.map((id) => node(id)),
          node('each', { items: '{{trigger.body.rows}}' }, 'orchestr:loop'),
          node('mail'),
        ],
        [
          ...before.map((id) => wire('trigger', id)),
          wire(before[0] ?? 'trigger', 'each'),
          wire('each', 'mail'),
        ],
      );
    const [v1, v2] = [looped(), looped('new')];
    const one = await walk(
      recordOf(v1.plan, { 'each#0/mail': ok, 'each#1/mail': {} }, { vars: { who: 'Ada' } }),
    );
    const { takenOver } = going(next(v1, v2, one, 'u:1'));
    expect(takenOver).toMatchObject({ loops: { each: 0 }, vars: [{ who: 'Ada' }] });
    const two = await walk(recordOf(v2.plan, { new: {} }, { takenOver, vars: { who: 'Nina' } }));
    expect(going(next(v2, v2, two, 'u:2')).takenOver).toMatchObject({
      loops: { each: 0 },
      vars: [{ who: 'Ada' }],
    });
  });

  it('keeps the key of a request that got no answer, where the second failed before it sent any', async () => {
    const one = await walk(recordOf(first.plan, came));
    const { takenOver } = going(next(first, first, one, 'u:1'));
    const two = await walk(recordOf(first.plan, { charge: { sent: 'nothing' } }, { takenOver }));
    expect(told(two, first).unsure).toEqual(['charge']);
    expect(going(next(first, first, two, 'u:2')).takenOver.begun).toEqual(takenOver.begun);
  });

  it('holds an If to the way it left by, though the second never came to it', async () => {
    const check = node('check', { left: '{{trigger.body.kind}}', op: 'eq', right: 'a' }, 'orchestr:if');
    const version = drawn(
      [node('new'), check, node('yes'), node('last')],
      [wire('trigger', 'new'), wire('new', 'check'), wire('check', 'yes'), wire('yes', 'last')],
    );
    const held = { check: { port: 0, name: 'check' } };
    const takenOver = {
      runs: ['u:1'],
      ops: {},
      routes: {},
      held,
      steps: { yes: { kind: 'action' } },
      begun: {},
    };
    const two = await walk(recordOf(version.plan, { new: {} }, { takenOver: takenOver as TakenOver }));
    expect(going(next(version, version, two, 'u:2')).takenOver.held).toEqual(held);
  });
});

describe('a step that failed, and yet', () => {
  it('did its work, its answer too large to keep: it counts as done, and nothing goes on from there', async () => {
    const version = row('first', 'charge');
    const walked = await walk(
      recordOf(version.plan, { first: ok, charge: { output: { output: TOO_LARGE } } }),
    );
    expect(told(walked, version)).toMatchObject({
      done: ['first', 'charge'],
      failed: [],
      from: null,
      unsure: [],
    });
    expect(next(version, version, walked, 'u:1')).toEqual({ why: 'too_large', step: 'charge', rounds: null });
  });

  it.each([
    ['nothing', false, false],
    ['refused', false, false],
    ['unanswered', true, true],
    [undefined, true, false],
  ] as const)(
    'led on: it is not done, and may have worked unless it was refused (%s)',
    async (sent, may, none) => {
      const caught = drawn(
        [node('charge'), node('log'), node('mail')],
        [wire('trigger', 'charge'), wire('charge', 'log', 'error'), wire('log', 'mail')],
      );
      const walked = await walk(
        recordOf(caught.plan, { charge: { sent }, log: ok, mail: { sent: 'refused' } }),
      );
      const failed = [{ name: 'charge', app: 'Gmail', may_have_worked: may, no_answer: none, parts: [] }];
      expect(told(walked, caught)).toMatchObject({ done: ['log'], failed, from: 'mail', unsure: [] });
      // Another run that goes on from there knows it still.
      const { takenOver } = going(next(caught, caught, walked, 'u:1'));
      const two = await walk(recordOf(caught.plan, { mail: { sent: 'refused' } }, { takenOver }));
      expect(told(two, caught)).toMatchObject({ done: ['log'], failed });
    },
  );
});

describe('an AI Agent beside a step that failed', () => {
  const agent = node(
    'agent',
    { model: { provider: 'openai', model: 'any' }, input: 'go', max_steps: 5 },
    'orchestr:agent',
  );
  const tool = node('ticket', { tool_name: 'open_ticket' });
  const version = drawn(
    [agent, tool, node('mail')],
    [wire('trigger', 'agent'), wire('agent', 'ticket', 'tool'), wire('trigger', 'mail')],
  );
  const turn = (text: string, ...calls: string[]): Came => ({
    output: {
      text,
      toolCalls: calls.map((id) => ({ id, name: 'open_ticket', input: {} })),
    } satisfies ModelTurn,
  });

  it('goes on between two of its turns', async () => {
    const run = recordOf(version.plan, { 'agent#0:model': turn('', 'c1'), mail: { sent: 'refused' } });
    const walked = await walk(run);
    expect(told(walked, version)).toMatchObject({ done: [], from: 'agent', unsure: [] });
    expect(going(next(version, version, walked, 'u:1')).takenOver.ops).toHaveProperty(['agent#0:model']);
  });

  it('is done once it has its answer, though that was too large to keep', async () => {
    const walked = await walk(recordOf(version.plan, { 'agent#0:model': turn(TOO_LARGE) }));
    expect(told(walked, version)).toMatchObject({ done: ['agent'] });
    expect(next(version, version, walked, 'u:1')).toMatchObject({ why: 'too_large', step: 'agent' });
  });

  it('that led on is no step that is done, but its calls are', async () => {
    const caught = drawn(
      [agent, tool, node('mail')],
      [wire('trigger', 'agent'), wire('agent', 'ticket', 'tool'), wire('agent', 'mail', 'error')],
    );
    const came = { 'agent#0:model': turn('', 'c1'), 'agent#0:tool:c1': ok, 'agent#1:model': {}, mail: {} };
    const walked = await walk(recordOf(caught.plan, came));
    expect(told(walked, caught)).toMatchObject({
      ...{ done: [], agents: [], from: 'mail' },
      failed: [{ name: 'agent', app: null, may_have_worked: false, no_answer: false, parts: ['ticket'] }],
    });
  });

  it('keeps what it was told of a call that was none, so that it is none for good', async () => {
    const row = drawn(
      [agent, tool, node('mail')],
      [wire('trigger', 'agent'), wire('agent', 'ticket', 'tool'), wire('agent', 'mail')],
    );
    const asked = { output: { text: '', toolCalls: [{ id: 'c1', name: 'close_ticket', input: {} }] } };
    const came = { 'agent#0:model': asked, 'agent#1:model': turn('done'), mail: {} };
    const walked = await walk(recordOf(row.plan, came));
    expect(told(walked, row)).toMatchObject({ done: ['agent'], from: 'mail' });
    expect(going(next(row, row, walked, 'u:1')).takenOver.ops['agent#0:tool:c1']).toEqual({
      error: { message: 'Agent requested an unknown tool "close_ticket"', sent: 'nothing' },
    });
  });

  it('did none of the calls of another in its error branch', async () => {
    const [first, mail] = version.plan.nodes as [DagNode, DagNode];
    const after = { ...mail, guards: [{ source: 'second', port: 0 }] } as DagNode;
    const onErrorBranch = { id: 'lane', nodes: [{ ...first, id: 'second' }, after] };
    const plan = { ...version.plan, nodes: [{ ...first, onErrorBranch } as DagNode] };
    const came = {
      ...{ 'agent#0:model': {}, 'agent#error/second#0:model': turn('', 'c1') },
      ...{ 'agent#error/second#0:tool:c1': ok, 'agent#error/second#1:model': turn('done') },
      'agent#error/mail': {},
    };
    const walked = await walk(recordOf(plan, came));
    expect(told(walked, { ...version, plan })).toMatchObject({
      ...{ done: ['second'], from: 'mail', failed: [{ name: 'agent', parts: [] }] },
    });
  });
});
