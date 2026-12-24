import { Logger } from '@nestjs/common';

import type { WorkflowIR } from '../ir/models';
import { type DagNode, type DagPlan, failureOf, isScopeStart } from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';
import { drawingFor, sketch, soundDrawingFor } from '../runtime/failure-output.drawings.testkit';
import { documentOf, seenIn, settingFor, type Setting } from '../runtime/failure-output.engine.testkit';
import { faultsOf, loopAround, type Drawing } from '../runtime/failure-output.oracle.testkit';
import { seeded } from '../runtime/random-dag-plan.testkit';
import { compileWorkflowIrDag } from './compile-ir-dag';
import { failureChanges, type FailureChange, type FailureChanges } from './failure-changes';

const ENOUGH = 1_000_000;

/** What changed for a drawing a run could be made of before and can be now; null for any other. */
function changesFor(ir: WorkflowIR): FailureChanges | null {
  try {
    compileWorkflowIrDag(ir, undefined, undefined, 'lanes');
  } catch {
    return null;
  }
  const report = failureChanges(ir, ENOUGH);
  return report?.refused === null ? report : null;
}

const stepOf = (key: string): string => key.slice(key.lastIndexOf('/') + 1);

interface World {
  failing: string;
  /** The steps that run when nothing fails, when `failing` does today, and when it does as paths. */
  calm: Set<string>;
  today: Set<string>;
  then: Set<string>;
  /** Whether the run ends as failed as paths, and did not today; null where another failure may have ended it. */
  ends: boolean | null;
  /** What steps that read a failed one failed with as paths. */
  refusals: string[];
}

/** What runs of `drawing` do, for each step with an error output, in worlds in which it and as little else as possible fails. */
async function* worldsOf(
  seed: number,
  drawing: Drawing,
  count: number,
  reads?: Setting['reads'],
): AsyncGenerator<World> {
  const sources = [...new Set(drawing.wires.filter((w) => w.output === 'error').map((w) => w.from))];
  for (const failing of sources) {
    for (let k = 0; k < count; k++) {
      const base: Setting = {
        ...settingFor(seed * 1_000 + k, drawing, 'nothing'),
        continues: () => false,
        reads,
      };
      for (const other of [null, ...sources.filter((step) => step !== failing)]) {
        // Every other world has it fail in a loop's first round only.
        const setting: Setting = {
          ...base,
          fails: (step, place) =>
            step === other || (step === failing && (k % 2 === 0 || !/#[1-9]\d*\/$/.test(place))),
        };
        const asPaths = await seenIn(drawing, setting, 'paths');
        const then = new Set(asPaths.ran.map(stepOf));
        if (!then.has(failing) || (other !== null && !then.has(other))) continue;
        const calm = await seenIn(drawing, { ...base, fails: (step) => step === other }, 'lanes');
        const today = await seenIn(drawing, setting, 'lanes');
        // An IF of these drawings may ask for a round where there is none.
        if ([asPaths, today, calm].some(({ error }) => error?.includes('{{itemIndex}} points at'))) continue;
        yield {
          failing,
          then,
          calm: new Set(calm.ran.map(stepOf)),
          today: new Set(today.ran.map(stepOf)),
          refusals: [...asPaths.errors, asPaths.error ?? ''].flatMap((words) => refusalIn(words, failing)),
          ends: other === null ? asPaths.ended === 'failed' && today.ended === 'completed' : null,
        };
        break;
      }
    }
  }
}

const REFUSAL =
  /"[^"]+" reads .+, which failed\. (?:Write \{\{.+?\}\}|End with .+? "none",) to say what to use then\./;

const refusalIn = (words: string, failing: string): string[] =>
  (REFUSAL.exec(words.replaceAll('\\', '')) ?? []).filter(
    (one) => one.includes(` from "${failing}"`) || one.includes(` reads "${failing}"`),
  );

/** Drawings in which two steps fail side by side for what they read: a run is ended by the first. */
const SIDE_BY_SIDE: ReadonlySet<number> = new Set([774, 823, 2469, 2896]);

/** The loops a step stands in. */
function loopsAround(drawing: Drawing, step: string): string[] {
  const loop = loopAround(drawing, step);
  return loop === null ? [] : [loop, ...loopsAround(drawing, loop)];
}

/** Whether a way of wires leads from one step to another. */
function comesBefore(drawing: Drawing, from: string, to: string): boolean {
  const seen = new Set([from]);
  for (const id of seen) for (const wire of drawing.wires) if (wire.from === id) seen.add(wire.to);
  return from !== to && seen.has(to);
}

/** What some steps of `drawing` read of ones before them, in each way one can be named. */
function readsOf(seed: number, drawing: Drawing): Map<string, string> {
  const r = seeded(seed + 1);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(r() * from.length)]!;
  const failable = drawing.wires.filter((w) => w.output === 'error').map((w) => w.from);
  const texts = new Map<string, string>();
  for (const { id, kind } of drawing.steps) {
    if (!['action', 'agent', 'while'].includes(kind) || r() < 0.3) continue;
    const at = drawing.wires.find((w) => w.output === 'tool' && w.to === id)?.from ?? id;
    const own = loopsAround(drawing, at);
    const round = drawing.steps.find((step) => step.id === own[0]);
    const ways = failable.flatMap((read) => {
      const around = loopsAround(drawing, read);
      if (kind === 'while' && around[0] === id) return [read];
      const outer = around.filter((loop) => !own.includes(loop)).reverse();
      const straight = comesBefore(drawing, outer[0] ?? read, at)
        ? [[...outer.map((loop) => `${loop}.0`), read].join('.')]
        : [];
      return round?.kind === 'while' && around[0] === round.id ? [...straight, `loopPrev.${read}`] : straight;
    });
    if (ways.length === 0) continue;
    const [one, other] = [pick(ways), pick(ways)];
    texts.set(
      id,
      pick([
        `{{${one}.ok}}`,
        `{{${one}.ok}}`,
        `{{${one}}}`,
        `{{${one}.error.message}}`,
        `{{${one}.ok ?? "none"}}`,
        `{{${one}.ok ?? ${other}.ok}}`,
        `so: {{${one}.ok}}`,
      ]),
    );
  }
  return texts;
}

function kindOf(
  words: string,
  drawing: Drawing,
): 'straight' | 'round before' | 'through a loop' | 'tool' | 'While' {
  const reader = /^"([^"]+)"/.exec(words)![1]!;
  if (drawing.steps.some(({ id, kind }) => id === reader && kind === 'while')) return 'While';
  if (drawing.wires.some((w) => w.output === 'tool' && w.to === reader)) return 'tool';
  if (words.includes('{{loopPrev.')) return 'round before';
  return /\{\{\w+\.0\./.test(words) ? 'through a loop' : 'straight';
}

describe('what changes once error outputs are paths, over generated drawings', () => {
  beforeAll(() => Logger.overrideLogger(false));

  it.each([
    ['sound ones', soundDrawingFor, 3_000, 300],
    ['any that run both ways', (seed: number) => drawingFor(seed, seed % 2 === 1), 6_000, 100],
  ])(
    'names every step that then runs, or no longer does, and no other: %s',
    async (_which, drawingOf, seeds, least) => {
      const wrong: string[] = [];
      const told = { more: 0, lost: 0 };
      for (let seed = 0; seed < seeds; seed++) {
        const drawing = drawingOf(seed);
        const report = changesFor(documentOf(drawing, settingFor(seed, drawing, 'nothing')));
        if (!report) continue;
        const loops = new Set(
          drawing.steps.filter(({ kind }) => kind === 'each' || kind === 'while').map(({ id }) => id),
        );
        const of = (id: string): FailureChange | undefined => report.changes.find((c) => c.failing === id);
        const due = new Map(
          report.changes.map((c) => [
            c.failing,
            { runs: new Set(c.run.map(({ step }) => step)), lost: new Set(c.lost) },
          ]),
        );
        const settle = async (count: number): Promise<void> => {
          for await (const { failing, calm, today, then, ends } of worldsOf(seed, drawing, count)) {
            const change = of(failing);
            const named = new Set([...(change?.run ?? []).map(({ step }) => step), ...(change?.loops ?? [])]);
            const more = [...then].filter((id) => !today.has(id));
            const lost = [...today].filter((id) => (ends || !then.has(id)) && !calm.has(id));
            told.more += more.length > 0 ? 1 : 0;
            told.lost += lost.length > 0 ? 1 : 0;
            if (ends !== null && ends !== (change?.ends ?? false))
              wrong.push(
                `seed ${seed}: ${failing} fails, it ends the run: ${String(ends)}: ${sketch(drawing)}`,
              );
            for (const id of more)
              if (![id, ...loopsAround(drawing, id)].some((at) => named.has(at)))
                wrong.push(`seed ${seed}: ${failing} fails, ${id} runs: ${sketch(drawing)}`);
            for (const id of lost)
              if (!change?.lost.includes(id))
                wrong.push(`seed ${seed}: ${failing} fails, ${id} is lost: ${sketch(drawing)}`);
            then.forEach((id) => due.get(failing)?.runs.delete(id));
            lost.forEach((id) => due.get(failing)?.lost.delete(id));
          }
        };
        const left = (): string[] =>
          [...due].flatMap(([failing, { runs, lost }]) => [
            ...[...runs].filter((id) => !loops.has(id)).map((id) => `${failing} fails, ${id} never runs`),
            ...[...lost].filter((id) => !loops.has(id)).map((id) => `${failing} fails, ${id} is never lost`),
          ]);
        await settle(6);
        if (left().length > 0) await settle(150);
        wrong.push(...left().map((what) => `seed ${seed}: ${what}: ${sketch(drawing)}`));
      }
      expect(wrong.sort((a, b) => a.length - b.length).slice(0, 5)).toEqual([]);
      expect(told.more).toBeGreaterThan(least);
    },
    300_000,
  );

  it('says which steps fail for what they read, in the words they fail with', async () => {
    const wrong: string[] = [];
    const heard = { straight: 0, 'round before': 0, 'through a loop': 0, tool: 0, While: 0 };
    for (let seed = 0; seed < 8_000; seed++) {
      const drawing = soundDrawingFor(seed);
      const texts = readsOf(seed, drawing);
      const reads = (step: string): string | undefined => texts.get(step);
      const quiet: Setting = { ...settingFor(seed, drawing, 'nothing'), continues: () => false, reads };
      const report = changesFor(documentOf(drawing, quiet));
      if (!report) continue;
      const said = new Map(
        report.changes.map((c) => [c.failing, new Set(c.fail.map(({ why }) => why.message))]),
      );
      const unheard = new Map([...said].map(([failing, words]) => [failing, new Set(words)]));
      for await (const { failing, refusals } of worldsOf(seed, drawing, 8, reads)) {
        for (const words of refusals) {
          if (!said.get(failing)?.has(words))
            wrong.push(`seed ${seed}: ${failing} fails, not said: ${words}: ${sketch(drawing)}`);
          else if (unheard.get(failing)!.delete(words)) heard[kindOf(words, drawing)] += 1;
        }
      }
      if ([...unheard.values()].some(({ size }) => size > 0))
        for await (const { failing, refusals } of worldsOf(seed, drawing, 150, reads))
          refusals.forEach((words) => unheard.get(failing)?.delete(words));
      for (const [failing, words] of SIDE_BY_SIDE.has(seed) ? [] : unheard)
        for (const one of words)
          wrong.push(`seed ${seed}: ${failing} fails, never heard: ${one}: ${sketch(drawing)}`);
    }
    expect(wrong.sort((a, b) => a.length - b.length).slice(0, 8)).toEqual([]);
    expect(Math.min(...Object.values(heard))).toBeGreaterThan(10);
  }, 300_000);

  it('names the steps that start later in a run where nothing fails, and no other', () => {
    /** The long waits a run without a failure comes to before each step, by the plan it runs. */
    const waitsBefore = (plan: DagPlan, usual?: ReadonlySet<string>): Map<string, Set<string>> => {
      const [before, isLong] = [new Map<string, Set<string>>(), new Set<string>()];
      const note = ({ nodes }: DagPlan): boolean => {
        for (const node of nodes) {
          const inner = bodiesOf(node).map(note).includes(true);
          if ((inner || node.kind === 'waitForEvent') && (!usual || usual.has(node.id))) isLong.add(node.id);
          const sources = node.guards.map(({ source }) => failureOf(source) ?? source);
          const waits = sources.flatMap((id) => [...before.get(id)!, ...(isLong.has(id) ? [id] : [])]);
          before.set(node.id, new Set(waits));
        }
        return nodes.some(({ id }) => isLong.has(id));
      };
      note(plan);
      return before;
    };
    const bodiesOf = (node: DagNode): DagPlan[] =>
      childPlans(node).filter((child) => !('onErrorBranch' in node) || child !== node.onErrorBranch);
    /** A few steps, waits among them, each led to by one or two before it; in every other one an If parts them all. */
    const sideBySide = (seed: number): Drawing => {
      const r = seeded(seed + 1);
      const size = 4 + Math.floor(r() * 5);
      const steps: Drawing['steps'][number][] = [{ id: 'T', kind: 'trigger' }];
      const wires: Drawing['wires'][number][] = [];
      const parted = seed % 2 === 0;
      for (let i = 1; i <= size; i++) {
        const id = `n${i}`;
        const before = steps.slice(parted && i > 1 ? 1 : 0);
        for (let n = r() < 0.6 && i > 1 ? 2 : 1; n > 0; n--) {
          const from = before[Math.floor(r() * before.length)]!;
          const output = from.kind === 'action' && r() < 0.4 ? 'error' : 'normal';
          wires.push({ from: from.id, to: id, output, port: from.kind === 'if' && r() < 0.5 ? 1 : 0 });
        }
        const alone = parted && i === 1;
        steps.push({ id, kind: alone ? 'if' : r() < 0.3 ? 'event' : 'action' });
      }
      return { steps, wires };
    };
    /** Whether a run without a failure comes to both steps, going each way at every If and Switch. */
    const together = ({ nodes }: DagPlan, one: string, other: string): boolean => {
      const portsOf = (router: string): number[] => {
        const led = nodes.flatMap(({ guards }) => guards.filter(({ source }) => source === router));
        return [...new Set(led.map(({ port }) => port ?? 0))];
      };
      const routers = nodes.filter(
        ({ id, kind }) => (kind === 'if' || kind === 'switch') && portsOf(id)[0] !== undefined,
      );
      const ways = routers.reduce<Array<Record<string, number>>>(
        (all, { id }) => all.flatMap((way) => portsOf(id).map((port) => ({ ...way, [id]: port }))),
        [{}],
      );
      return ways.some((way) => {
        const came = new Set<string>();
        for (const { id, guards } of nodes)
          if (
            guards.length === 0 ||
            guards.some(({ source, port }) => came.has(source) && (way[source] ?? port ?? 0) === (port ?? 0))
          )
            came.add(id);
        return came.has(one) && came.has(other);
      });
    };
    const scopesOf = (plan: DagPlan): DagPlan[] => [
      plan,
      ...plan.nodes.flatMap((node) => bodiesOf(node).flatMap(scopesOf)),
    ];
    let [told, apart] = [0, 0];
    for (let seed = 0; seed < 30_000; seed++) {
      const drawing = seed % 3 > 0 ? sideBySide(seed) : drawingFor(seed, seed % 2 === 1);
      const ir = documentOf(drawing, settingFor(seed, drawing, 'nothing'));
      const report = changesFor(ir);
      if (!report || !drawing.wires.some(({ output }) => output === 'error')) continue;
      const today = waitsBefore(compileWorkflowIrDag(ir, undefined, undefined, 'lanes'));
      const plan = compileWorkflowIrDag(ir);
      const then = waitsBefore(plan, new Set(today.keys()));
      const added = (id: string) => [...then.get(id)!].filter((wait) => !today.get(id)!.has(wait));
      const more = (id: string) => {
        const scope = scopesOf(plan).find(({ nodes }) => nodes.some((node) => node.id === id))!;
        return added(id).filter((wait) => together(scope, id, wait));
      };
      const late = [...today.keys()].filter((id) => more(id).length > 0);
      apart += [...today.keys()].filter((id) => added(id).length > 0 && more(id).length === 0).length;
      const said = new Map(report.late.map(({ step, behind }) => [step, behind]));
      const at = `seed ${seed}: ${sketch(drawing)}`;
      for (const [step, behind] of said)
        expect([at, step, more(step)]).toEqual([at, step, expect.arrayContaining([behind])]);
      // One that only comes after a late step is late with it.
      const first = late.filter(
        (id) => !late.some((other) => other !== id && comesBefore(drawing, other, id)),
      );
      expect([at, first.filter((id) => !said.has(id))]).toEqual([at, []]);
      told += said.size;
    }
    expect(told).toBeGreaterThan(20);
    expect(apart).toBeGreaterThan(5);
  }, 120_000);

  it('starts no step a run is not led to, however wires lead back to a loop or out of several', () => {
    const counted = { runs: 0, refused: 0, 'back to its loop': 0 };
    for (let seed = 0; seed < 40_000; seed++) {
      const r = seeded(seed + 1);
      const steps: Drawing['steps'][number][] = [{ id: 'T', kind: 'trigger' }];
      const size = 3 + Math.floor(r() * 5);
      for (let i = 1; i <= size; i++) steps.push({ id: `n${i}`, kind: r() < 0.4 ? 'each' : 'action' });
      const wires: Drawing['wires'][number][] = [];
      const lead = (from: Drawing['steps'][number], to: string) => {
        const output = from.kind === 'action' && r() < 0.5 ? 'error' : 'normal';
        const port = from.kind === 'each' && r() < 0.4 ? 1 : 0;
        if (from.id !== to) wires.push({ from: from.id, to, output, port });
      };
      steps.slice(1).forEach(({ id }, i) => lead(steps[Math.floor(r() * (i + 1))]!, id));
      // Two that share what handles their failures.
      const failing = steps.filter(({ kind }) => kind === 'action');
      if (failing.length > 2 && r() < 0.5)
        for (const { id: from } of failing.slice(0, 2))
          wires.push({ from, to: failing.at(-1)!.id, output: 'error', port: 0 });
      for (let n = Math.floor(r() * 3); n > 0; n--)
        lead(steps[1 + Math.floor(r() * size)]!, steps[1 + Math.floor(r() * size)]!.id);
      const drawing: Drawing = { steps, wires };
      const at = `seed ${seed}: ${sketch(drawing)}`;
      let plan: DagPlan;
      try {
        plan = compileWorkflowIrDag(documentOf(drawing, settingFor(seed, drawing, 'nothing')));
      } catch {
        counted.refused += 1;
        continue;
      }
      counted.runs += 1;
      const begins = ({ id, guards }: DagNode): boolean =>
        !isScopeStart(id) && (guards.length === 0 || guards.some(({ source }) => isScopeStart(source)));
      const startOf = (scope: DagPlan, first: (id: string) => boolean): string[] =>
        scope.nodes.flatMap((node) => [
          ...(begins(node) && !first(node.id) ? [node.id] : []),
          ...childPlans(node).flatMap((body) => startOf(body, (id) => leads(node.id, id))),
        ]);
      const leads = (from: string, to: string): boolean =>
        wires.some(
          (wire) => wire.from === from && wire.to === to && wire.output === 'normal' && wire.port === 0,
        );
      expect([at, startOf(plan, (id) => leads('T', id))]).toEqual([at, []]);
      const loops = new Set(steps.filter(({ kind }) => kind === 'each').map(({ id }) => id));
      if (wires.some(({ to, output }) => output === 'error' && loops.has(to)))
        counted['back to its loop'] += 1;
    }
    expect(Math.min(...Object.values(counted))).toBeGreaterThan(500);
  }, 120_000);

  it('names every wire of an error output that no run follows, and why', () => {
    const counted = { 'loop edge': 0, 'no error output': 0 };
    for (let seed = 0; seed < 6_000; seed++) {
      const drawing = drawingFor(seed, seed % 2 === 1);
      const report = changesFor(documentOf(drawing, settingFor(seed, drawing, 'nothing')));
      if (!report) continue;
      const tools = new Set(drawing.wires.filter((w) => w.output === 'tool').map((w) => w.to));
      const errors = drawing.wires.filter(
        (w) => w.output === 'error' && !tools.has(w.from) && !tools.has(w.to),
      );
      const said = new Map(
        report.leftOut
          .filter(({ from, to }) => errors.some((w) => w.from === from && w.to === to))
          .map((wire) => [`${wire.from}!${wire.to}`, wire]),
      );
      const faults = faultsOf(drawing);
      const without = new Set(
        faults.filter(({ why }) => why === 'no error output').map(({ wire }) => wire.from),
      );
      for (const { why, wire } of faults) {
        if (!errors.includes(wire) || why === 'circle' || why === 'tool') continue;
        const reason = without.has(wire.from) ? 'no error output' : 'loop edge';
        if (why !== reason) continue;
        counted[why] += 1;
        const told = said.get(`${wire.from}!${wire.to}`)?.why;
        expect(`${sketch(drawing)}: ${told === reason || told?.endsWith('a loop')}`).toBe(
          `${sketch(drawing)}: true`,
        );
      }
      for (const { from, why, loop } of said.values()) {
        const fault =
          loop === undefined
            ? without.has(from)
            : faults.some((f) => f.why === 'loop edge' && f.loop === loop);
        expect(`${sketch(drawing)}, ${from} ${why}: ${fault}`).toBe(
          `${sketch(drawing)}, ${from} ${why}: true`,
        );
      }
    }
    expect(Math.min(...Object.values(counted))).toBeGreaterThan(20);
  }, 120_000);
});
