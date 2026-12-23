import { type DagNode, type DagPlan, type DagWaitForEventNode, failureOf } from './dag-plan';

/** The prefix of a step's own receive, which no authored wait may use. */
export const EVENT_TOPIC_PREFIX = 'orchestr:wait:';
// Past this many outcomes of the IF/SWITCH nodes upstream of either of two unordered waits, they count as able to run at once.
const MAX_ROUTER_OUTCOMES = 4096;

/** The DBOS topic a wait-for-event step receives on when another wait could share its topic's — its own. */
export function eventTopicFor(stepKey: string): string {
  return `${EVENT_TOPIC_PREFIX}${stepKey}`;
}

/** Whether `topic` is spelled like a step's own receive, which no authored wait may use. */
export function isStepTopic(topic: string): boolean {
  return topic.startsWith(EVENT_TOPIC_PREFIX);
}

/** An event with no payload travels as `undefined`, so a receive's `null` always means no event arrived. */
export function eventMessage(payload: unknown): unknown {
  return payload ?? undefined;
}

type Waits = Map<string, DagWaitForEventNode[]>;
type Together = (i: number, j: number) => boolean;
interface InPlanGuard {
  source: number;
  port: number;
}

/** Waits another wait on their topic can be parked beside; frozen for runs carrying `sharedTopicsByStep` (a change needs a new arg). */
export function waitsRoutedByStep(plan: DagPlan): ReadonlySet<DagWaitForEventNode> {
  const routed = new Set<DagWaitForEventNode>();
  scan(plan, routed);
  return routed;
}

/** Every wait in `plan`, nested ones included: a run on the sequenced engine receives each on its own step's topic. */
export function everyWait(plan: DagPlan): ReadonlySet<DagWaitForEventNode> {
  return new Set([...waitsIn(plan.nodes).values()].flat());
}

function scan(plan: DagPlan, routed: Set<DagWaitForEventNode>): void {
  const waits = plan.nodes.map((n) => waitsIn([n]));
  if (shareTopic(waits)) markShared(waits, togetherIn(plan, new Map()), routed);
  for (const node of plan.nodes) {
    if (node.kind === 'parallel') {
      markShared(
        node.branches.map((b) => waitsIn(b.nodes)),
        () => true,
        routed,
      );
    }
    childPlans(node).forEach((child) => scan(child, routed));
  }
}

function shareTopic(groups: Waits[]): boolean {
  const seen = new Set<string>();
  return groups.some((group) => {
    const again = [...group.keys()].some((topic) => seen.has(topic));
    group.forEach((_, topic) => seen.add(topic));
    return again;
  });
}

// Waits on one topic in two groups that can run together can be parked together.
function markShared(groups: Waits[], together: Together, routed: Set<DagWaitForEventNode>): void {
  const holding = groups.flatMap((group, i) => (group.size > 0 ? [i] : []));
  for (const i of holding) {
    const open = new Map(groups[i]);
    for (const j of holding) {
      if (open.size === 0) break;
      if (i === j || !together(i, j)) continue;
      for (const [topic, nodes] of open) {
        if (!groups[j]!.has(topic)) continue;
        nodes.forEach((n) => routed.add(n));
        open.delete(topic);
      }
    }
  }
}

/**
 * The pairs of `plan.nodes` indexes in `sharing` that can run at once: neither waits on the other, and some router
 * outcome runs both — with each router in `taken` held to the port it took.
 */
export function runTogether(
  plan: DagPlan,
  sharing: ReadonlyArray<readonly [number, number]>,
  taken: ReadonlyMap<number, number> = new Map(),
): Array<readonly [number, number]> {
  const together = togetherIn(plan, taken);
  return sharing.filter(([i, j]) => together(i, j));
}

/** Each of `plan.nodes`' indexes, the in-plan nodes it waits on, directly or not. */
export function planAncestors(plan: DagPlan): ReadonlyArray<ReadonlySet<number>> {
  return ancestorsOf(inPlanGuards(plan)).map((row) => {
    const found = new Set<number>();
    eachBit(row, (i) => found.add(i));
    return found;
  });
}

function togetherIn(plan: DagPlan, taken: ReadonlyMap<number, number>): Together {
  const guards = inPlanGuards(plan);
  const before = ancestorsOf(guards);
  const ports = plan.nodes.map((node, i) => portsOf(node, taken.has(i)));
  const live = liveTogether(plan, guards, ports, taken);
  const routers = before.map((row) => {
    const found: number[] = [];
    // One port multiplies nothing, and past this many routers the count is over its cap whatever else follows.
    eachBit(row, (i) => {
      if (ports[i]! > 1 && 2 ** found.length <= MAX_ROUTER_OUTCOMES) found.push(i);
    });
    return found;
  });
  const manyOutcomes: Together = (i, j) => {
    let outcomes = 1;
    for (const r of routers[i]!) outcomes *= ports[r]!;
    for (const r of routers[j]!) {
      if (outcomes > MAX_ROUTER_OUTCOMES) return true;
      if (!hasBit(before[i]!, r)) outcomes *= ports[r]!;
    }
    return outcomes > MAX_ROUTER_OUTCOMES;
  };
  return (i, j) =>
    !hasBit(before[j]!, i) &&
    !hasBit(before[i]!, j) &&
    (manyOutcomes(i, j) || (i < j ? live(j, i) : live(i, j)));
}

// How many ports a router can take, one when it is held to the port it took; 0 for a node that is no router.
function portsOf(node: DagNode, held: boolean): number {
  if (node.kind !== 'if' && node.kind !== 'switch') return 0;
  if (held) return 1;
  return node.kind === 'if' ? 2 : node.cases.length + 1;
}

// A guard counts only when its source sits earlier in this plan; any other source never runs here.
function inPlanGuards(plan: DagPlan): InPlanGuard[][] {
  const index = new Map(plan.nodes.map((n, i) => [n.id, i]));
  return plan.nodes.map((node, i) =>
    node.guards.flatMap((g) => {
      const source = index.get(failureOf(g.source) ?? g.source);
      return source !== undefined && source < i ? [{ source, port: g.port }] : [];
    }),
  );
}

function ancestorsOf(guards: InPlanGuard[][]): Uint32Array[] {
  const before: Uint32Array[] = [];
  guards.forEach((own, i) => {
    const row = bits(guards.length);
    for (const { source } of own) {
      if (hasBit(row, source)) continue;
      orInto(row, before[source]!);
      setBit(row, source);
    }
    before[i] = row;
  });
  return before;
}

/**
 * Whether some router outcome runs both `later` and `earlier`, for `earlier` sitting before `later`: each has a way back
 * to a root, and the two leave every router they share by the same port. Each pair is answered from pairs behind it by
 * stepping back from the later of the two, so both ways reach a router they share at the same time.
 */
function liveTogether(
  plan: DagPlan,
  guards: InPlanGuard[][],
  ports: number[],
  taken: ReadonlyMap<number, number>,
): Together {
  const size = plan.nodes.length;
  // One exit for each node, whatever port it leaves by, then one for each port a guard reads off a router.
  const exitNode = plan.nodes.map((_, i) => i);
  const exitsOf = plan.nodes.map((_, i) => [i]);
  const exitOfPort = new Map<string, number>();
  const exitFor = ({ source, port }: InPlanGuard): number | null => {
    if (ports[source] === 0) return source;
    const possible = taken.has(source)
      ? port === taken.get(source)
      : Number.isInteger(port) && port >= 0 && port < ports[source]!;
    if (!possible) return null;
    const key = `${source}:${port}`;
    let exit = exitOfPort.get(key);
    if (exit === undefined) {
      exit = exitNode.push(source) - 1;
      exitOfPort.set(key, exit);
      exitsOf[source]!.push(exit);
    }
    return exit;
  };
  const entries = guards.map((own) => [...new Set(own.map(exitFor).filter((exit) => exit !== null))]);

  const runs = plan.nodes.map(() => false);
  // The exits of earlier nodes each node can run with, and for each exit the later nodes that can run with it.
  const beside = plan.nodes.map(() => bits(exitNode.length));
  const nodesBeside = exitNode.map(() => bits(size));
  plan.nodes.forEach((node, i) => {
    const row = beside[i]!;
    const withEveryExit = (other: number): void => exitsOf[other]!.forEach((exit) => setBit(row, exit));
    if (node.guards.length === 0) {
      runs[i] = true;
      for (let other = 0; other < i; other++) if (runs[other]) withEveryExit(other);
    }
    for (const exit of entries[i]!) {
      const source = exitNode[exit]!;
      if (!runs[source]) continue;
      runs[i] = true;
      orInto(row, beside[source]!);
      setBit(row, source);
      setBit(row, exit);
      eachBit(nodesBeside[exit]!, withEveryExit);
    }
    eachBit(row, (exit) => setBit(nodesBeside[exit]!, i));
  });
  return (later, earlier) => hasBit(beside[later]!, earlier);
}

function bits(size: number): Uint32Array {
  return new Uint32Array(Math.ceil(size / 32));
}

function hasBit(row: Uint32Array, i: number): boolean {
  return ((row[i >> 5]! >>> (i & 31)) & 1) === 1;
}

function setBit(row: Uint32Array, i: number): void {
  row[i >> 5]! |= 1 << (i & 31);
}

function orInto(row: Uint32Array, other: Uint32Array): void {
  for (let w = 0; w < other.length; w++) row[w]! |= other[w]!;
}

function eachBit(row: Uint32Array, visit: (i: number) => void): void {
  for (let w = 0; w < row.length; w++) {
    for (let word = row[w]!; word !== 0; word &= word - 1) visit(w * 32 + 31 - Math.clz32(word & -word));
  }
}

/** Whether a run of `plan` could pause for an event, in a loop, a branch or an error lane as well. */
export function pausesForEvent(plan: DagPlan): boolean {
  return waitsIn(plan.nodes).size > 0;
}

function waitsIn(nodes: DagNode[], found: Waits = new Map()): Waits {
  for (const n of nodes) {
    if (n.kind === 'waitForEvent') {
      const onTopic = found.get(n.topic);
      if (onTopic) onTopic.push(n);
      else found.set(n.topic, [n]);
    }
    childPlans(n).forEach((child) => waitsIn(child.nodes, found));
  }
  return found;
}

/** The plans nested in `node`: a loop's body, a parallel's branches, or its error lane. */
export function childPlans(node: DagNode): DagPlan[] {
  if (node.kind === 'forEach' || node.kind === 'while') return [node.body];
  if (node.kind === 'parallel') return node.branches;
  return 'onErrorBranch' in node && node.onErrorBranch ? [node.onErrorBranch] : [];
}
