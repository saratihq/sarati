import {
  type DagNode,
  type DagPlan,
  errorPortOf,
  failureOf,
  type Guard,
  isScopeStart,
  scopeStart,
} from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';
import { ScopeRoutes } from '../runtime/scope-routes';
import { isRouter } from '../runtime/terminal-output';

// What looking for wires may take for one plan, counted in steps gone through; past it none is named.
const MOST_LOOKS = 100_000;

/** The steps of one level of a plan, by id. */
interface Level {
  steps: ReadonlyMap<string, DagNode>;
  /** Those a run goes on from by some of their outputs only. */
  forks: ReadonlySet<string>;
  /** Those a run can come to without a failure. */
  normal: ReadonlySet<string>;
}

/** One place a step has in a plan: its level, and the step it is inside of, a loop or one whose error output it handles. */
interface Place {
  id: string;
  level: Level;
  inside: Place | null;
}

/** A wire that makes a step wait for another one: from that to `to`. */
export interface WireNeeded {
  to: string;
  /** Where a failure would keep `to` from running then: one more wire to it, from the last step that handles the failure. */
  onFailure: { of: string; from: string } | null;
}

/** What a run of a plan has done by the time it comes to each step. `agentsOf` gives the agents of each step that is only a tool. */
export class RunOrder {
  private readonly places = new Map<string, Place[]>();
  private readonly wires = new Map<string, WireNeeded | null>();
  private looksLeft = MOST_LOOKS;

  constructor(
    plan: DagPlan,
    private readonly agentsOf: ReadonlyMap<string, readonly string[]>,
  ) {
    this.place(plan, null);
  }

  /** Whether the step `id` runs by itself, not only when an agent asks. */
  isInFlow(id: string): boolean {
    return this.places.has(id);
  }

  /** The steps in whose turn `id` runs: itself, or each agent it is only a tool of; none where it never runs. */
  runsAs(id: string): readonly string[] {
    return this.isInFlow(id) ? [id] : this.agentsUsing(id);
  }

  /** The steps that `id`, or what it is inside of, comes after: what they returned is there for it. */
  before(id: string): ReadonlySet<string> {
    const over = new Set<string>();
    for (const place of this.placesOf(id)) {
      this.overAt(place, over);
      // The condition of a While may read what its rounds returned.
      const node = nodeAt(place);
      if (node.kind === 'while') for (const step of node.body.nodes) over.add(step.id);
    }
    return over;
  }

  /** The wire from `other` after which `id` waits for it, and every run does the steps it does now. It leads to `id` itself, to what that is inside of, or to the nearest step before that; null where none does it. */
  whereToWire(id: string, other: string): WireNeeded | null {
    const asked = `${id}>${other}`;
    let wire = this.wires.get(asked);
    if (wire === undefined) this.wires.set(asked, (wire = this.wireNeeded(id, other)));
    return wire;
  }

  private wireNeeded(id: string, other: string): WireNeeded | null {
    const place = this.placeBeside(id, other);
    if (!place) return null;
    const { level } = place;
    const ruledOut = upTo([other], level);
    for (const step of upTo([place.id], level)) {
      if (ruledOut.has(step)) continue;
      const starting = whatStarts(step, level);
      const isStarted =
        starting === null
          ? // Compiled, a step nothing but failures leads to waits for one, though the trigger is wired to it.
            level.normal.has(other) || level.steps.get(step)!.guards.length > 0
          : everyWayPasses(other, starting, level);
      if (!isStarted) {
        for (const earlier of starting?.steps ?? []) ruledOut.add(earlier);
        continue;
      }
      const wire = this.wireTo(step, other, level);
      if (wire) return wire;
    }
    return null;
  }

  /** What to wire to `to`, which runs whenever `other` does, so that a handled failure keeps none from running that runs now. */
  private wireTo(to: string, other: string, level: Level): WireNeeded | null {
    const canFail = [...upTo([other], level)].some((id) => isHandled(id, level));
    const failed = canFail ? this.failuresThatChange(to, [other], level) : null;
    if (failed === null) return { to, onFailure: null };
    for (const of of failed) {
      for (const from of lastHandling(of, level)) {
        if (this.failuresThatChange(to, [other, from], level) === null)
          return { to, onFailure: { of, from } };
      }
    }
    return null;
  }

  /** The steps that failed in the first run found that does other steps with a wire from each of `sources` to `to` than without; null where none does. */
  private failuresThatChange(to: string, sources: readonly string[], level: Level): string[] | null {
    const after = from(to, level);
    if (sources.some((source) => after.has(source))) return [];
    const needed = upTo([...after, ...sources], level);
    const steps = [...level.steps.values()].filter(({ id }) => needed.has(id));
    const inOrder = [...steps.filter(({ id }) => !after.has(id)), ...steps.filter(({ id }) => after.has(id))];
    const start = scopeStart().id;
    const own = level.steps.get(to)!.guards;
    const wired = [
      ...(own.length > 0 ? own : [{ source: start, port: 0 }]),
      ...sources.map((source) => ({ source, port: 0 })),
    ];
    const turns: Array<{ taken: number; last: number }> = [];
    do {
      this.looksLeft -= inOrder.length;
      if (this.looksLeft < 0) return [];
      const failed: string[] = [];
      const [now, then] = [new ScopeRoutes(), new ScopeRoutes()];
      for (const routes of [now, then]) routes.ran(start, 0);
      let turn = 0;
      for (const node of inOrder) {
        const runs = now.takes(node);
        if (then.takes(node.id === to ? { id: to, guards: wired } : node) !== runs) return failed;
        if (!runs) continue;
        const last = lastTurnAt(node, level);
        if (last > 0 && turn === turns.length) turns.push({ taken: 0, last });
        const taken = last > 0 ? turns[turn++]!.taken : 0;
        const hasFailed = taken > 0 && !isRouter(node);
        if (hasFailed) failed.push(node.id);
        for (const routes of [now, then])
          routes.ran(node.id, isRouter(node) ? taken : hasFailed ? 'error' : 'any');
      }
      while (turns.length > 0 && turns.at(-1)!.taken === turns.at(-1)!.last) turns.pop();
      if (turns.length > 0) turns.at(-1)!.taken++;
    } while (turns.length > 0);
    return null;
  }

  /** What `id` finds of `other`, which it doesn't come after: what that returned where it happens to be done, nothing where no run does both, or never anything, which fails it. */
  finds(id: string, other: string): 'perhaps' | 'nothing' | 'never' {
    const place = this.placeBeside(id, other);
    if (!place || upTo([other], place.level).has(place.id)) return 'never';
    const taken = onlyWay(place.id, place.level);
    const canBoth = [...onlyWay(other, place.level)].every(([step, way]) => (taken.get(step) ?? way) === way);
    return canBoth ? 'perhaps' : 'nothing';
  }

  /** What `id` can use in place of `other`, which is inside of it: the agent whose tool it is, or a loop; null where neither helps. */
  holderToUse(id: string, other: string): string | null {
    const around = this.loopsAround(id);
    const holders = [...this.agentsUsing(other), ...this.loopsAround(other)];
    const before = this.before(id);
    const usable = (holder: string): boolean =>
      holder !== id &&
      !around.includes(holder) &&
      (before.has(holder) || this.whereToWire(id, holder) !== null);
    return holders.find(usable) ?? null;
  }

  /** The agents `id` is only a tool of; none where it is a step of the flow. */
  agentsUsing(id: string): readonly string[] {
    return this.isInFlow(id) ? [] : (this.agentsOf.get(id) ?? []);
  }

  /** The loops in whose rounds `id` runs, the innermost first. */
  loopsAround(id: string): string[] {
    const loops = new Set<string>();
    for (const { inside } of this.placesOf(id)) {
      for (let around = inside; around; around = around.inside) if (isLoop(around)) loops.add(around.id);
    }
    return [...loops];
  }

  /** The steps of which one has to fail for `id` to run; none where it can run without. */
  failuresBefore(id: string): string[] {
    const places = this.placesOf(id);
    const holders = places.flatMap(({ inside }) => (inside && !isLoop(inside) ? [inside.id] : []));
    if (holders.length > 0) return [...new Set(holders)];
    const [place] = places;
    const failing = new Set<string>();
    const seen = new Set([id]);
    for (const step of seen) {
      const guards = place?.level.steps.get(step)?.guards ?? [];
      if (guards.length === 0) return [];
      for (const { source } of guards) {
        const failed = failureOf(source);
        if (failed === null) seen.add(source);
        else failing.add(failed);
      }
    }
    return [...failing];
  }

  private place({ nodes }: DagPlan, inside: Place | null): void {
    const level = levelOf(nodes);
    for (const node of level.steps.values()) {
      const place = { id: node.id, level, inside };
      const known = this.places.get(node.id);
      if (known) known.push(place);
      else this.places.set(node.id, [place]);
      for (const child of childPlans(node)) this.place(child, place);
    }
  }

  private placesOf(id: string): readonly Place[] {
    return this.runsAs(id).flatMap((step) => this.places.get(step) ?? []);
  }

  /** Where `id`, or what it is inside of, stands beside `other`. */
  private placeBeside(id: string, other: string): Place | null {
    let place = this.placesOf(id)[0] ?? null;
    while (place && !place.level.steps.has(other)) place = place.inside;
    return place;
  }

  private overAt({ id, level, inside }: Place, over: Set<string>): void {
    for (const step of upTo([id], level)) if (step !== id) over.add(step);
    if (inside === null) return;
    // A loop over items has returned nothing yet while its rounds run.
    if (nodeAt(inside).kind !== 'forEach') over.add(inside.id);
    this.overAt(inside, over);
  }
}

function levelOf(nodes: readonly DagNode[]): Level {
  const steps = new Map(nodes.filter(({ id }) => !isScopeStart(id)).map((node) => [node.id, node]));
  const forks = new Set(nodes.filter(isRouter).map(({ id }) => id));
  const normal = new Set<string>();
  // A plan has each step after those it waits for.
  for (const { id, guards } of steps.values()) {
    if (isAlways(guards) || guards.some(({ source }) => normal.has(source))) normal.add(id);
    for (const { source } of guards) if (failureOf(source) !== null) forks.add(failureOf(source)!);
  }
  return { steps, forks, normal };
}

/** Whether a run goes on in `level` past a failure of the step `id`. */
const isHandled = (id: string, { steps, forks }: Level): boolean => forks.has(id) && !isRouter(steps.get(id));

const stepOf = ({ source }: Guard): string => failureOf(source) ?? source;

const isAlways = (guards: readonly Guard[]): boolean =>
  guards.length === 0 || guards.some(({ source }) => isScopeStart(source));

/** The one of its step's outputs that `guard` waits for; null where a run always goes on by it. */
function outputOf({ source, port }: Guard, { steps, forks }: Level): string | null {
  if (isRouter(steps.get(source))) return `${source}:${port}`;
  return failureOf(source) !== null || forks.has(source) ? source : null;
}

/** `ids` and all they wait for, the nearest first. */
function upTo(ids: readonly string[], { steps }: Level): Set<string> {
  const found = new Set(ids);
  // A set takes in what is added while it is gone through.
  for (const step of found) {
    for (const guard of steps.get(step)!.guards) if (!isScopeStart(guard.source)) found.add(stepOf(guard));
  }
  return found;
}

/** `id` and all that waits for it. */
function from(id: string, { steps }: Level): Set<string> {
  const found = new Set([id]);
  // A plan has each step after those it waits for.
  for (const step of steps.values())
    if (step.guards.some((guard) => found.has(stepOf(guard)))) found.add(step.id);
  return found;
}

/** The steps that run only after `failing` failed and that no other such step comes after. */
function lastHandling(failing: string, { steps }: Level): string[] {
  const handling = new Set<string>();
  const followed = new Set<string>();
  for (const { id, guards } of steps.values()) {
    const isOnly = guards.every(
      ({ source }) => source === errorPortOf(failing) || handling.has(stepOf({ source })),
    );
    if (guards.length === 0 || !isOnly) continue;
    handling.add(id);
    for (const guard of guards) followed.add(stepOf(guard));
  }
  return [...handling].filter((id) => !followed.has(id) && !isRouter(steps.get(id)));
}

/** The number of the last of the turns a run can take at `node`: an output of an If or a Switch, or whether a failure that is handled came. */
function lastTurnAt(node: DagNode, { forks }: Level): number {
  if (node.kind === 'switch') return node.cases.length;
  return forks.has(node.id) ? 1 : 0;
}

/** The steps and outputs of which any one is enough for a step to run. */
interface Starting {
  steps: ReadonlySet<string>;
  outputs: ReadonlySet<string>;
}

/** What makes `id` run; null where every run does it. */
function whatStarts(id: string, level: Level): Starting | null {
  const steps = new Set([id]);
  const outputs = new Set<string>();
  for (const step of steps) {
    const { guards } = level.steps.get(step)!;
    if (isAlways(guards)) return null;
    for (const guard of guards) {
      const output = outputOf(guard, level);
      if (output === null) steps.add(guard.source);
      else outputs.add(output);
    }
  }
  return { steps, outputs };
}

/** Whether a run that comes to `id` has always been at one of `starting`. */
function everyWayPasses(id: string, starting: Starting, level: Level): boolean {
  const cameFrom = new Set([id]);
  for (const step of cameFrom) {
    if (starting.steps.has(step)) continue;
    const { guards } = level.steps.get(step)!;
    if (isAlways(guards)) return false;
    for (const guard of guards) {
      if (!starting.outputs.has(outputOf(guard, level) ?? '')) cameFrom.add(stepOf(guard));
    }
  }
  return true;
}

/** The output every run has taken at each step it can come to `id` by only one way. */
function onlyWay(id: string, level: Level): Map<string, string> {
  const taken = new Map<string, string>();
  for (let step = id; ;) {
    const [guard, more] = level.steps.get(step)!.guards;
    if (!guard || more || isScopeStart(guard.source)) return taken;
    const output = outputOf(guard, level);
    step = stepOf(guard);
    if (output !== null) taken.set(step, output);
  }
}

const nodeAt = ({ id, level }: Place): DagNode => level.steps.get(id)!;

const isLoop = (place: Place): boolean => ['forEach', 'while'].includes(nodeAt(place).kind);
