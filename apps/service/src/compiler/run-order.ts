import { type DagNode, type DagPlan, failureOf, isScopeStart } from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';

/** One place a step has in a plan: the steps beside it, by id, and the step it is inside of, a loop or one whose error output it handles. */
interface Place {
  id: string;
  beside: ReadonlyMap<string, DagNode>;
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

  /** The step that has to stand after `other` for `id` to come after it: `id` itself, its agent, or the loop around it; null where none can. */
  whatToMove(id: string, other: string): string | null {
    for (let place = this.placesOf(id)[0] ?? null; place; place = place.inside) {
      if (place.beside.has(other)) return place.id === other ? null : place.id;
    }
    return null;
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
      const guards = place?.beside.get(step)?.guards ?? [];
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
    const beside = new Map(nodes.filter(({ id }) => !isScopeStart(id)).map((node) => [node.id, node]));
    for (const node of beside.values()) {
      const place = { id: node.id, beside, inside };
      const known = this.places.get(node.id);
      if (known) known.push(place);
      else this.places.set(node.id, [place]);
      for (const child of childPlans(node)) this.place(child, place);
    }
  }

  private placesOf(id: string): readonly Place[] {
    return this.places.get(id) ?? this.places.get(this.agentOf.get(id) ?? '') ?? [];
  }

  private overAt({ id, beside, inside }: Place, over: Set<string>): void {
    const waitedFor = new Set([id]);
    // A set takes in what is added while it is gone through.
    for (const step of waitedFor) {
      for (const { source } of beside.get(step)!.guards) {
        if (!isScopeStart(source)) waitedFor.add(failureOf(source) ?? source);
      }
    }
    waitedFor.delete(id);
    for (const step of waitedFor) over.add(step);
    if (inside === null) return;
    // A loop over items has returned nothing yet while its rounds run.
    if (nodeAt(inside).kind !== 'forEach') over.add(inside.id);
    this.overAt(inside, over);
  }
}

const nodeAt = ({ id, beside }: Place): DagNode => beside.get(id)!;

const isLoop = (place: Place): boolean => ['forEach', 'while'].includes(nodeAt(place).kind);
