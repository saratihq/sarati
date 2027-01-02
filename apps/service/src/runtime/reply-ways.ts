import { type DagNode, type DagPlan, type DagReplyNode, failureOf, type Guard, hasOutput } from './dag-plan';
import { childPlans } from './event-wait';
import { isRouter } from './terminal-output';

/** One turn a run takes: which way an If or a Switch went, or whether a step whose failure is handled failed. */
export interface Turn {
  step: string;
  took: number | 'failed' | 'went on';
}

/** The turns that lead to a step, by the step each is taken at. */
type Way = ReadonlyMap<string, Turn['took']>;

// Past this many ways to a step, or turns on one, or ways tried, no more is worked out and nothing is said.
const MOST_WAYS = 32;
const MOST_TRIES = 2_000;

const isReply = (node: DagNode): node is DagReplyNode => node.kind === 'reply';

/** What a plan's Reply steps, those inside its loops aside, do in a run. */
export class ReplyWays {
  private readonly byId: ReadonlyMap<string, DagNode>;
  private readonly handled: ReadonlySet<string>;
  private readonly ways: ReadonlyMap<string, readonly Way[]>;
  readonly replies: readonly DagReplyNode[];

  constructor(private readonly plan: DagPlan) {
    this.byId = new Map(plan.nodes.map((node) => [node.id, node]));
    this.handled = new Set(
      plan.nodes.flatMap(({ guards }) => guards.map((g) => failureOf(g.source) ?? [])).flat(),
    );
    this.ways = this.waysToEach();
    this.replies = plan.nodes.filter(isReply);
  }

  /** One that nobody hears, with those that answer in its place: any run that comes to it has come to one of them, or, side by side, comes to both; null for none, or where it can't be told. */
  runTogether(): { first: string[]; second: string; follows: boolean } | null {
    for (const [i, first] of this.replies.entries()) {
      for (const second of this.replies.slice(i + 1)) {
        const follows = this.before(second.id).has(first.id);
        const together = follows
          ? this.bringsAlong(second.id, [first.id])
          : this.meet(first.id, second.id) || this.meet(second.id, first.id);
        if (together) return { first: [first.id], second: second.id, follows };
      }
    }
    for (const { id: second } of this.replies) {
      const before = this.before(second);
      const first = this.replies.map(({ id }) => id).filter((id) => before.has(id));
      if (this.bringsAlong(second, first)) return { first, second, follows: true };
    }
    return null;
  }

  /** The last turn on a way a run can take past every one of them, or `turn` null where it needs none; null when each way has one, or where it can't be told. */
  wayWithout(): { turn: Turn | null } | null {
    // One in a loop has a warning of its own, so its loop counts as answering.
    const around = this.plan.nodes.filter((node) => childPlans(node).some(holdsReply));
    const answers = [...this.replies, ...around].map(({ id }) => this.ways.get(id));
    if (answers.some((ways) => ways?.length === 0)) return null;
    let tries = 0;
    const past = (ways: readonly Way[], turns: readonly Turn[]): readonly Turn[] | null => {
      if (ways.some((way) => way.size === 0) || ++tries > MOST_TRIES) return null;
      if (ways.length === 0) return turns;
      const [step] = ways[0]!.keys();
      for (const took of this.turnsAt(step!)) {
        const open = ways.filter((way) => (way.get(step!) ?? took) === took);
        const left = open.map((way) => new Map([...way].filter(([at]) => at !== step)));
        const found = past(left, [...turns, { step: step!, took }]);
        if (found) return found;
      }
      return null;
    };
    const found = past(
      answers.flatMap((ways) => ways ?? []),
      [],
    );
    return found && { turn: found.at(-1) ?? null };
  }

  /** Whether one of `ids` runs whenever `other` does. */
  bringsAlong(other: string, ids: readonly string[]): boolean {
    const ways = this.ways.get(other) ?? [];
    const theirs = ids.flatMap((id) => this.ways.get(id) ?? []);
    return ways.length > 0 && ways.every((way) => theirs.some((x) => isWithin(x, way)));
  }

  /** The steps a run may take before `id`, `id` left out. */
  before(id: string): ReadonlySet<string> {
    const found = new Set<string>();
    const open = [id];
    for (let next = open.pop(); next !== undefined; next = open.pop()) {
      for (const source of this.sourcesOf(next)) {
        if (found.has(source)) continue;
        found.add(source);
        open.push(source);
      }
    }
    return found;
  }

  private sourcesOf(id: string): string[] {
    return (this.byId.get(id)?.guards ?? []).map(({ source }) => failureOf(source) ?? source);
  }

  private meet(a: string, b: string): boolean {
    return (this.ways.get(a) ?? []).some((x) => (this.ways.get(b) ?? []).some((y) => isWithin(x, y)));
  }

  private turnsAt(step: string): Turn['took'][] {
    const node = this.byId.get(step)!;
    if (!isRouter(node)) return ['went on', 'failed'];
    const outputs = node.kind === 'switch' ? node.cases.length + 1 : 2;
    return Array.from({ length: outputs }, (_, port) => port);
  }

  private turnOf({ source, port }: Guard): Turn | null {
    const failed = failureOf(source);
    if (failed !== null) return { step: failed, took: 'failed' };
    if (this.handled.has(source)) return { step: source, took: 'went on' };
    return isRouter(this.byId.get(source)) ? { step: source, took: port ?? 0 } : null;
  }

  // Each step's ways, a plan's steps standing after those they wait for: none for one no run comes to, an empty list where there are too many to tell.
  private waysToEach(): Map<string, readonly Way[]> {
    const ways = new Map<string, readonly Way[]>();
    for (const { id, guards } of this.plan.nodes) {
      const followed = guards.filter((guard) => this.leadsOn(guard, ways));
      if (guards.length > 0 && followed.length === 0) continue;
      ways.set(id, this.joined(guards.length === 0 ? null : followed, ways));
    }
    return ways;
  }

  private leadsOn({ source, port }: Guard, ways: ReadonlyMap<string, unknown>): boolean {
    const from = failureOf(source) ?? source;
    return ways.has(from) && (from !== source || hasOutput(this.byId.get(source)!, port));
  }

  private joined(guards: readonly Guard[] | null, ways: ReadonlyMap<string, readonly Way[]>): readonly Way[] {
    if (!guards) return [new Map()];
    const found = new Map<string, Way>();
    for (const guard of guards) {
      const turn = this.turnOf(guard);
      const before = ways.get(failureOf(guard.source) ?? guard.source)!;
      if (before.length === 0) return [];
      for (const way of before) {
        if (turn && (way.get(turn.step) ?? turn.took) !== turn.took) continue;
        const next = new Map(turn ? [...way, [turn.step, turn.took] as const] : way);
        if (next.size > MOST_WAYS) return [];
        found.set(JSON.stringify([...next].sort(([a], [b]) => (a < b ? -1 : 1))), next);
      }
      if (found.size > MOST_WAYS) return [];
    }
    return [...found.values()];
  }
}

const isWithin = (inner: Way, outer: Way): boolean =>
  [...inner].every(([step, took]) => outer.get(step) === took);

const holdsReply = (plan: DagPlan): boolean =>
  plan.nodes.some((node) => isReply(node) || childPlans(node).some(holdsReply));

/** The Reply steps inside the loops of `plan`, each with the loop around it. */
export function repliesInLoops(plan: DagPlan, loop: string | null = null): { reply: string; loop: string }[] {
  return plan.nodes.flatMap((node) => {
    if (isReply(node)) return loop === null ? [] : [{ reply: node.id, loop }];
    const around = node.kind === 'forEach' || node.kind === 'while' ? node.id : loop;
    return childPlans(node).flatMap((child) => repliesInLoops(child, around));
  });
}
