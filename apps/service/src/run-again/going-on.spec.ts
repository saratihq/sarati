import { compileForRun } from '../compiler/compile-for-run';
import { isModelTurn, type WalkedRun, type WalkedStep } from '../dbos/run-walk';
import { emptySettings, type IREdge, type IRNode, type WorkflowIR } from '../ir/models';
import type { DagNode, DagPlan } from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';
import { LoopsBegun, waitOp } from '../runtime/taken-over';
import { goOn, goOnWith, type GoingOn, type InTheWay, type RunVersion, startAlike } from './going-on';

const node = (id: string, parameters: Record<string, unknown> = {}, node_type = 'text.concat'): IRNode => ({
  ...{ id, name: id, node_type, type_version: 1, parameters },
  ...{ position: { x: 0, y: 0 }, metadata: {} },
});
const wire = (
  from: string,
  to: string,
  source_port = 0,
  port_type: IREdge['port_type'] = 'main',
): IREdge => ({
  id: `${from}->${to}:${source_port}:${port_type}`,
  ...{ source_node_id: from, source_port, target_node_id: to, target_port: 0, port_type },
});
const inARow = (...ids: string[]): IREdge[] => ids.slice(1).map((id, i) => wire(ids[i]!, id));
const drawn = (nodes: IRNode[], edges: IREdge[]): WorkflowIR => ({
  ...{ version: '1', name: 'wf', description: '', nodes, edges, settings: emptySettings(), metadata: {} },
});
const versionOf = (ir: WorkflowIR): RunVersion => ({ ir, plan: compileForRun(ir) });

const hook = node('trigger', {}, 'orchestr:webhook');
const ifNode = (id: string, right = 'a'): IRNode =>
  node(id, { left: '{{trigger.body.kind}}', op: 'eq', right }, 'orchestr:if');
const loop = (id: string, items = '{{trigger.body.rows}}'): IRNode => node(id, { items }, 'orchestr:loop');
const wait = (id: string): IRNode => node(id, { topic: id, timeout_ms: 60_000 }, 'orchestr:wait_for_event');

function kindsIn(plan: DagPlan, into = new Map<string, DagNode['kind']>()): Map<string, DagNode['kind']> {
  for (const at of plan.nodes) {
    into.set(at.id, at.kind);
    for (const child of childPlans(at)) kindsIn(child, into);
  }
  return into;
}

/** What a run of `version` did: how far the step of each key got, and the output each router left by. */
function ran(
  version: RunVersion,
  steps: Record<string, WalkedStep['state']>,
  routes: Record<string, number> = {},
  ops: WalkedRun['ops'] = {},
): WalkedRun {
  const kinds = kindsIn(version.plan);
  const walked: WalkedRun = {
    steps: new Map(),
    ops: { ...ops },
    routes,
    loops: new LoopsBegun(),
    held: {},
    begun: {},
    sent: new Map(),
  };
  for (const [key, state] of Object.entries(steps)) {
    const nodeId = key.slice(key.lastIndexOf('/') + 1);
    const kind = kinds.get(nodeId) as WalkedStep['kind'];
    walked.steps.set(key, { nodeId, kind, state, ...(state === 'handled' ? { sent: 'refused' } : {}) });
    if (state === 'open') walked.begun[key] = { kind, sent: 'refused' };
    else if (state === 'handled') walked.ops[key] = { error: { message: 'no' } };
    else walked.ops[kinds.get(nodeId) === 'waitForEvent' ? waitOp(key) : key] = { output: key };
  }
  return walked;
}

const on = (
  before: RunVersion,
  now: WorkflowIR,
  walked: WalkedRun,
  ...newValues: string[]
): GoingOn | InTheWay =>
  goOn(before, versionOf(now), {
    ...{ runId: 'u:old', walked, newValues: new Set(newValues), nameOf: (id) => id.toUpperCase() },
  });
const told = (going: GoingOn | InTheWay) => {
  if ('why' in going) return going;
  const { changed, added, gone, askedAgain } = going;
  return { changed, added, gone, askedAgain };
};
const NOTHING = { changed: [], added: [], gone: [], askedAgain: [] };

describe('what another version takes over of a run', () => {
  const row = (...nodes: IRNode[]): WorkflowIR =>
    drawn([hook, ...nodes], inARow('trigger', ...nodes.map(({ id }) => id)));

  describe('of steps in a row', () => {
    const before = versionOf(row(node('a'), node('b'), node('c')));
    const walked = ran(before, { a: 'done', b: 'open' });

    it('all that is done, when nothing was changed', () => {
      const going = on(before, before.ir, walked) as GoingOn;
      expect(told(going)).toEqual(NOTHING);
      expect(going.takenOver).toEqual({
        ...{ runs: ['u:old'], ops: { a: { output: 'a' } }, routes: {}, steps: { a: { kind: 'action' } } },
        begun: { b: { kind: 'action', sent: 'refused' } },
      });
    });

    it('a done step as it was, though it was changed, and names it; not one that was only moved or renamed', () => {
      const changed = row(node('a', { separator: '-' }), node('b', { separator: '-' }), node('c'));
      expect(told(on(before, changed, walked))).toEqual({ ...NOTHING, changed: ['a'] });
      const renamed = row({ ...node('a'), name: 'A', position: { x: 9, y: 9 } }, node('b'), node('c'));
      expect(told(on(before, renamed, walked))).toEqual(NOTHING);
    });

    it('names a step that is new, wherever it stands, and the unfinished one that is gone', () => {
      const other = row(node('new'), node('a'), node('b2'), node('c'));
      expect(told(on(before, other, walked))).toEqual({ ...NOTHING, added: ['new', 'b2'], gone: ['b'] });
    });

    it('nothing of a step that is done and has another place now', () => {
      const inside = drawn(
        [hook, loop('each'), node('a'), node('b'), node('c')],
        [wire('trigger', 'each'), wire('each', 'a'), wire('each', 'b', 1), wire('b', 'c')],
      );
      expect(told(on(before, inside, walked))).toEqual({ why: 'moved', step: 'a', rounds: null });
    });

    it('nothing of a step that is done and is of another kind now', () => {
      const other = row(ifNode('a'), node('b'), node('c'));
      expect(told(on(before, other, walked))).toEqual({ why: 'changed', step: 'a', rounds: null });
    });
  });

  describe('of a step whose failure led on', () => {
    const lane = (from: IREdge): WorkflowIR =>
      drawn([hook, node('a'), node('caught')], [wire('trigger', 'a'), from]);
    const before = versionOf(lane(wire('a', 'caught', 0, 'error')));
    const walked = ran(before, { a: 'handled', caught: 'open' });

    it('its failure, as long as that leads on still', () => {
      const going = on(before, before.ir, walked) as GoingOn;
      expect(going.takenOver.ops).toEqual({ a: { error: { message: 'no' } } });
      const goesOnAnyway = drawn(
        [hook, node('a', { onError: 'continue' }), node('caught')],
        before.ir.edges.slice(0, 1),
      );
      expect(on(before, goesOnAnyway, walked)).toHaveProperty('takenOver');
    });

    it('nothing where it leads another way now, and a step it led to is done', () => {
      const wires = [wire('trigger', 'a'), wire('a', 'sent')];
      const more = [wire('a', 'told', 0, 'error')];
      const goesOn = drawn([hook, node('a', { onError: 'continue' }), node('sent')], wires);
      const byError = drawn(
        [hook, node('a', { onError: 'continue' }), node('sent'), node('told')],
        [...wires, ...more],
      );
      const changed = { why: 'changed', step: 'a', rounds: null };
      const [one, other] = [versionOf(goesOn), versionOf(byError)];
      expect(told(on(one, byError, ran(one, { a: 'handled', sent: 'done' })))).toEqual(changed);
      expect(told(on(other, goesOn, ran(other, { a: 'handled', told: 'done' })))).toEqual(changed);
      expect(on(one, byError, ran(one, { a: 'handled', sent: 'open' }))).toHaveProperty('takenOver');
      expect(on(one, byError, ran(one, { a: 'done', sent: 'done' }))).toHaveProperty('takenOver');
    });

    it('nothing where it would end the run now', () => {
      expect(told(on(before, lane(wire('a', 'caught')), walked))).toEqual({
        why: 'changed',
        step: 'a',
        rounds: null,
      });
    });
  });

  describe('of an If', () => {
    const drawing = (right: string, ...more: IRNode[]): WorkflowIR =>
      drawn(
        [hook, ifNode('check', right), node('yes'), node('no'), ...more],
        [
          wire('trigger', 'check'),
          wire('check', 'yes'),
          wire('check', 'no', 1),
          ...more.map(({ id }) => wire('no', id)),
        ],
      );
    const before = versionOf(drawing('a'));

    it('the way it left by, and nothing that only the other way leads to counts as new', () => {
      const walked = ran(before, { yes: 'open' }, { check: 0 });
      const going = on(before, drawing('a', node('late')), walked) as GoingOn;
      expect(told(going)).toEqual(NOTHING);
      expect(going.takenOver.routes).toEqual({ check: 0 });
    });

    it('not its way where it was changed and nothing is done behind it: it decides anew', () => {
      const walked = ran(before, { yes: 'open' }, { check: 0 });
      const going = on(before, drawing('b', node('late')), walked) as GoingOn;
      expect(told(going)).toEqual({ ...NOTHING, added: ['late'] });
      expect(going.takenOver.routes).toEqual({});
    });

    it('nothing where it was changed and a step behind it is done', () => {
      const walked = ran(before, { yes: 'done' }, { check: 0 });
      expect(told(on(before, drawing('b'), walked))).toEqual({ why: 'changed', step: 'check', rounds: null });
    });
  });

  describe('of a loop', () => {
    const drawing = (body: IRNode[], items?: string): WorkflowIR =>
      drawn(
        [hook, loop('each', items), ...body, node('after')],
        [wire('trigger', 'each'), ...inARow('each', ...body.map(({ id }) => id)), wire('each', 'after', 1)],
      );
    const before = versionOf(drawing([node('a'), node('b')]));
    const second = ran(before, {
      'each#0/a': 'done',
      'each#0/b': 'done',
      'each#1/a': 'done',
      'each#1/b': 'open',
    });
    const first = ran(before, { 'each#0/a': 'done', 'each#0/b': 'open' });

    it('its rounds that are done, though a step of it was changed', () => {
      const going = on(before, drawing([node('a'), node('b', { separator: '-' })]), second);
      expect(told(going)).toEqual({ ...NOTHING, changed: ['b'] });
      expect(Object.keys((going as GoingOn).takenOver.steps)).toEqual(['each#0/a', 'each#0/b', 'each#1/a']);
    });

    it('nothing where it goes over something else', () => {
      const other = drawing([node('a'), node('b')], '{{trigger.body.others}}');
      expect(told(on(before, other, first))).toEqual({ why: 'changed', step: 'each', rounds: 1 });
    });

    it('nothing where it has other steps, once a round of it is over', () => {
      const other = drawing([node('a'), node('x'), node('b')]);
      expect(told(on(before, other, second))).toEqual({ why: 'changed', step: 'each', rounds: 2 });
      expect(told(on(before, other, first))).toEqual({ ...NOTHING, added: ['x'] });
    });
  });

  describe('of an AI Agent', () => {
    const agent = (prompt: string): IRNode =>
      node(
        'agent',
        { model: { provider: 'openai', model: 'any' }, input: prompt, max_steps: 5 },
        'orchestr:agent',
      );
    const drawing = (prompt: string, tool: IRNode = node('tool')): WorkflowIR =>
      drawn([hook, agent(prompt), tool], [wire('trigger', 'agent'), wire('agent', 'tool', 0, 'tool')]);
    const before = versionOf(drawing('go'));
    const turn = { 'agent#0:model': { output: { toolCalls: [] } } };

    it('the turns it had, unless it or a tool of it was changed', () => {
      const walked = ran(before, { agent: 'open' }, {}, turn);
      expect(isModelTurn(Object.keys((on(before, before.ir, walked) as GoingOn).takenOver.ops)[0]!)).toBe(
        true,
      );
      const inTheWay = { why: 'changed', step: 'agent', rounds: null };
      expect(told(on(before, drawing('stop'), walked))).toEqual(inTheWay);
      expect(told(on(before, drawing('go', node('tool', { separator: '-' })), walked))).toEqual(inTheWay);
    });

    it('nothing of one that had no turn yet, so it may be another now', () => {
      expect(told(on(before, drawing('stop'), ran(before, { agent: 'open' })))).toEqual(NOTHING);
    });

    it('nothing where its task, or a tool of it, uses a variable that has another value now', () => {
      const inTheWay = { why: 'new_value', step: 'agent', rounds: null };
      const using = [
        drawing('{{$vars.tone}}'),
        drawing('go', node('tool', { separator: '{{$vars.tone}}' })),
      ].map(versionOf);
      for (const version of using) {
        const walked = ran(version, { agent: 'open' }, {}, turn);
        expect(told(on(version, version.ir, walked, 'tone'))).toEqual(inTheWay);
        expect(told(on(version, version.ir, walked, 'other'))).toEqual(NOTHING);
        expect(told(on(version, version.ir, ran(version, { agent: 'open' }), 'tone'))).toEqual(NOTHING);
      }
    });
  });

  describe('of an approval', () => {
    const drawing = (...behind: IRNode[]): WorkflowIR => row(wait('ok'), ...behind);
    const before = versionOf(drawing(node('pay'), node('tell')));

    it('the answer, where every step behind it that still runs is as it was', () => {
      const walked = ran(before, { ok: 'done', pay: 'done', tell: 'open' });
      const going = on(before, drawing(node('pay', { separator: '-' }), node('tell')), walked) as GoingOn;
      expect(told(going)).toEqual({ ...NOTHING, changed: ['pay'] });
      expect(going.takenOver.steps).toHaveProperty('ok');
    });

    it('nothing of the answer, where one was changed or is new: it is asked again', () => {
      const walked = ran(before, { ok: 'done', pay: 'open' });
      const changed = on(before, drawing(node('pay', { separator: '-' }), node('tell')), walked) as GoingOn;
      expect(told(changed)).toEqual({ ...NOTHING, askedAgain: ['ok'] });
      expect(changed.takenOver).toMatchObject({ steps: {}, ops: {} });
      expect(changed.takenOver.steps).not.toHaveProperty('ok');
      const added = on(before, drawing(node('pay'), node('tell'), node('new')), walked);
      expect(told(added)).toEqual({ ...NOTHING, added: ['new'], askedAgain: ['ok'] });
    });

    it('the time that ran out, which nobody answered', () => {
      const walked = ran(before, { ok: 'done', pay: 'open' });
      walked.ops[waitOp('ok')] = { output: null };
      const going = on(before, drawing(node('pay', { separator: '-' }), node('tell')), walked);
      expect(told(going)).toEqual(NOTHING);
    });

    describe('with a variable that has another value now', () => {
      const uses = { separator: '{{$vars.channel}}' };
      const then = versionOf(drawing(node('pay', uses), node('tell')));
      const asked = (version: RunVersion, walked: WalkedRun, ...names: string[]) =>
        (on(version, version.ir, walked, ...names) as GoingOn).askedAgain;

      it('nothing of the answer, where a step still to run uses it', () => {
        const open = ran(then, { ok: 'done', pay: 'open' });
        expect(asked(then, open, 'channel')).toEqual(['ok']);
        expect(asked(then, open, 'chan', 'other')).toEqual([]);
        expect(asked(then, open)).toEqual([]);
        expect(asked(then, ran(then, { ok: 'done', pay: 'done', tell: 'open' }), 'channel')).toEqual([]);
        // Asked with the version the run had, too.
        const run = { runId: 'u:old', walked: open, newValues: new Set(['channel']), nameOf: String };
        expect(goOnWith(then.plan, then.plan, run)).toMatchObject({ askedAgain: ['ok'] });
      });

      it('the answer, where only an If uses it that has decided', () => {
        const check = node('check', { left: '{{$vars.channel}}', op: 'eq', right: 'a' }, 'orchestr:if');
        const routed = versionOf(
          drawn([hook, wait('ok'), check, node('yes')], inARow('trigger', 'ok', 'check', 'yes')),
        );
        expect(asked(routed, ran(routed, { ok: 'done', yes: 'open' }, { check: 0 }), 'channel')).toEqual([]);
        expect(asked(routed, ran(routed, { ok: 'done' }), 'channel')).toEqual(['ok']);
      });

      it('nothing of the answer, where a Code step or a called workflow may use it', () => {
        const code = (text: string) =>
          versionOf(drawing(node('pay', { language: 'js', code: text }, 'orchestr:code')));
        const [reads, not] = [code('return $vars.channel'), code('return 1')];
        expect(asked(reads, ran(reads, { ok: 'done', pay: 'open' }), 'other')).toEqual(['ok']);
        expect(asked(not, ran(not, { ok: 'done', pay: 'open' }), 'other')).toEqual([]);
        const calls = versionOf(
          drawing(
            node('pay', { workflow_id: '00000000-0000-4000-8000-000000000001' }, 'orchestr:call_workflow'),
          ),
        );
        expect(asked(calls, ran(calls, { ok: 'done', pay: 'open' }), 'channel')).toEqual(['ok']);
      });

      it('nothing at all, where a loop behind it had begun and uses it in a round', () => {
        const looped = (items: string, inside: Record<string, unknown>) =>
          versionOf(
            drawn(
              [hook, wait('ok'), loop('each', items), node('pay', inside)],
              inARow('trigger', 'ok', 'each', 'pay'),
            ),
          );
        const begun = { ok: 'done', 'each#0/pay': 'open' } as const;
        const inside = looped('{{trigger.body.rows}}', uses);
        expect(on(inside, inside.ir, ran(inside, begun), 'channel')).toEqual({
          ...{ why: 'asked_again', step: 'ok', rounds: null },
        });
        // Its list is the old one still.
        const list = looped('{{$vars.channel}}', {});
        expect(asked(list, ran(list, begun), 'channel')).toEqual([]);
      });
    });

    it('nothing at all, where it is asked again and a loop behind it had begun', () => {
      const looped = (pay: IRNode): WorkflowIR =>
        drawn([hook, wait('ok'), loop('each'), pay], inARow('trigger', 'ok', 'each', 'pay'));
      const then = versionOf(looped(node('pay')));
      const walked = ran(then, { ok: 'done', 'each#0/pay': 'open' });
      expect(told(on(then, looped(node('pay', { separator: '-' })), walked))).toEqual({
        ...{ why: 'asked_again', step: 'ok', rounds: null },
      });
    });

    it('holds an If behind it to the way it left by, where steps behind that are done', () => {
      const routed = (last: IRNode): WorkflowIR =>
        drawn(
          [hook, wait('ok'), ifNode('check'), node('yes'), last],
          inARow('trigger', 'ok', 'check', 'yes', 'last'),
        );
      const then = versionOf(routed(node('last')));
      const walked = ran(then, { ok: 'done', yes: 'done', last: 'open' }, { check: 0 });
      const going = on(then, routed(node('last', { separator: '-' })), walked) as GoingOn;
      expect(told(going)).toEqual({ ...NOTHING, askedAgain: ['ok'] });
      expect(going.takenOver).toMatchObject({
        routes: {},
        held: { check: { port: 0, name: 'CHECK' } },
        steps: { yes: { kind: 'action' } },
      });
    });
  });
});

describe('startAlike', () => {
  const by = (...types: string[]): WorkflowIR =>
    drawn(
      types.map((type, i) => node(`t${i}`, {}, type)),
      [],
    );

  it('says whether one event starts both versions', () => {
    expect(startAlike(by('orchestr:webhook'), by('orchestr:webhook'))).toBe(true);
    expect(startAlike(by('orchestr:webhook'), by('orchestr:chat'))).toBe(false);
    expect(startAlike(by('orchestr:webhook'), by())).toBe(false);
    expect(startAlike(by(), by())).toBe(true);
  });
});
