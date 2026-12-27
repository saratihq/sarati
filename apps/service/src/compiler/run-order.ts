import { type DagNode, type DagPlan, failureOf, type Guard, isScopeStart } from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';
import { isRouter } from '../runtime/terminal-output';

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

/** What a run of a plan has done by the time it comes to each step. `agentOf` gives the agent of each step that is only a tool. */
export class RunOrder {
  private readonly places = new Map<string, Place[]>();

  constructor(
    plan: DagPlan,
    private readonly agentOf: ReadonlyMap<string, string>,
  ) {
    this.place(plan, null);
  }

  /** Whether the step `id` runs by itself, not only when an agent asks. */
  isInFlow(id: string): boolean {
    return this.places.has(id);
  }

  /** Whether the step `id` runs at all, an agent's tool included. */
  has(id: string): boolean {
    return this.placesOf(id).length > 0;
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

  /** The step a wire from `other` has to lead to for `id` to wait for it, and to run when it does now: `id` itself, what it is inside of, or the nearest step before that; null where no wire does it. */
  whereToWire(id: string, other: string): string | null {
    const place = this.placeBeside(id, other);
    if (!place) return null;
    const { level } = place;
    const ruledOut = upTo(other, level);
    for (const step of upTo(place.id, level)) {
      if (ruledOut.has(step)) continue;
      const starting = whatStarts(step, level);
      if (starting === null) {
        // Compiled, a step nothing but failures leads to waits for one, though the trigger is wired to it.
        if (level.normal.has(other) || level.steps.get(step)!.guards.length > 0) return step;
        continue;
      }
      if (everyWayPasses(other, starting, level)) return step;
      for (const earlier of starting.steps) ruledOut.add(earlier);
    }
    return null;
  }

  /** Whether `id` can find what `other` returned though nothing makes it wait for that. */
  mayFind(id: string, other: string): boolean {
    const place = this.placeBeside(id, other);
    if (!place || upTo(other, place.level).has(place.id)) return false;
    const taken = onlyWay(place.id, place.level);
    return [...onlyWay(other, place.level)].every(([step, way]) => (taken.get(step) ?? way) === way);
  }

  /** What `id` can use in place of `other`, which is inside of it: the agent whose tool it is, or a loop; null where neither helps. */
  holderToUse(id: string, other: string): string | null {
    const agent = this.agentUsing(other);
    const around = this.loopsAround(id);
    const holders = [...(agent === null ? [] : [agent]), ...this.loopsAround(other)];
    const before = this.before(id);
    const usable = (holder: string): boolean =>
      holder !== id &&
      !around.includes(holder) &&
      (before.has(holder) || this.whereToWire(id, holder) !== null);
    return holders.find(usable) ?? null;
  }

  /** The agent `id` is only a tool of; null where it is a step of the flow. */
  agentUsing(id: string): string | null {
    return this.isInFlow(id) ? null : (this.agentOf.get(id) ?? null);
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
    return this.places.get(id) ?? this.places.get(this.agentOf.get(id) ?? '') ?? [];
  }

  /** Where `id`, or what it is inside of, stands beside `other`. */
  private placeBeside(id: string, other: string): Place | null {
    let place = this.placesOf(id)[0] ?? null;
    while (place && !place.level.steps.has(other)) place = place.inside;
    return place;
  }

  private overAt({ id, level, inside }: Place, over: Set<string>): void {
    for (const step of upTo(id, level)) if (step !== id) over.add(step);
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

const stepOf = ({ source }: Guard): string => failureOf(source) ?? source;

const isAlways = (guards: readonly Guard[]): boolean =>
  guards.length === 0 || guards.some(({ source }) => isScopeStart(source));

/** The one of its step's outputs that `guard` waits for; null where a run always goes on by it. */
function outputOf({ source, port }: Guard, { steps, forks }: Level): string | null {
  if (isRouter(steps.get(source))) return `${source}:${port}`;
  return failureOf(source) !== null || forks.has(source) ? source : null;
}

/** `id` and all it waits for, the nearest first. */
function upTo(id: string, { steps }: Level): Set<string> {
  const found = new Set([id]);
  // A set takes in what is added while it is gone through.
  for (const step of found) {
    for (const guard of steps.get(step)!.guards) if (!isScopeStart(guard.source)) found.add(stepOf(guard));
  }
  return found;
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
