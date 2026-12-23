import { isTriggerNode } from '../compiler/compile-ir';
import { nameSaid } from '../common/said';
import { edgeKey } from '../ir/diff';
import type { ConflictEntry, MergeResolution, ResolutionChoice } from '../ir/merge';
import { nodeById, type WorkflowIR } from '../ir/models';

/** A step that only deletions asked about lead to, said once however many do; with all of them accepted it runs on every start. */
export interface LedStep {
  node_id: string;
  node_name: string;
  name_shared?: boolean;
  /** The deletions that lead to it: it keeps something before it while one of them is not accepted. */
  from: string[];
  /** Picks that keep something before it, each on its own: the version of `node_id`, a step both branches added, that this side gave it, or one written by hand. */
  unless_picked: SidePick[];
}

/** One side's version of a step both branches added; the connections that side gave the step come with it. */
export interface SidePick {
  node_id: string;
  side: 'source' | 'target';
}

type Sides = { ancestor: WorkflowIR; source: WorkflowIR; target: WorkflowIR };

/** What leads to a step: the steps before it whatever is picked, and the picks that put another one there. */
interface WaysIn {
  before: Set<string>;
  picks: Map<string, SidePick>;
}

/** A step or connection the merge holds, and the side that alone has it, if one does. */
interface Held<T> {
  item: T;
  only: SidePick['side'] | null;
}

/** The steps that accepting the deletions among `conflicts` can leave with nothing before them. */
export function stepsLeftAlone(
  conflicts: ConflictEntry[],
  sides: Sides,
  resolutions: MergeResolution[] = [],
): LedStep[] {
  const asked = new Set(conflicts.filter((c) => c.kind === 'edit_delete').map((c) => c.node_id));
  if (asked.size === 0) return [];
  const kept = resolutions.filter((r) => r.choice === 'keep').map((r) => r.node_id);
  const twice = addedTwice(conflicts, sides, resolutions);
  const ways = waysIn(sides, new Set([...asked, ...kept]), twice);
  return [...ways].flatMap(([step, { before, picks }]): LedStep[] => {
    const from = [...before];
    // What only a trigger leads to runs on every start already.
    if (!from.every((id) => asked.has(id)) || from.every((id) => isTrigger(id, sides))) return [];
    const unless_picked = [...picks.values()];
    // Whichever version of one step is picked, something leads here.
    if (new Set(unless_picked.map((pick) => pick.node_id)).size < unless_picked.length) return [];
    const node_name = nameSaid(nameOf(step, sides, twice.get(step) ?? otherSideOf(picks, step)));
    return [{ node_id: step, node_name, from, unless_picked }];
  });
}

/** The steps both branches added, each its own way, with the version already picked, or undefined while it is asked about. */
function addedTwice(
  conflicts: ConflictEntry[],
  { ancestor, source, target }: Sides,
  resolutions: MergeResolution[],
): Map<string, ResolutionChoice | undefined> {
  const isAddedTwice = (id: string): boolean =>
    !nodeById(ancestor, id) && nodeById(source, id) !== undefined && nodeById(target, id) !== undefined;
  const answered = resolutions.filter((r) => r.field_path == null && isAddedTwice(r.node_id));
  const open = conflicts.filter((c) => c.kind === 'field' && c.field_path === null);
  return new Map([
    ...answered.map((r) => [r.node_id, r.choice] as const),
    ...open.map((c) => [c.node_id, undefined] as const),
  ]);
}

/** For every step the merge holds while each one in `held` stays, what leads to it. */
function waysIn(
  { ancestor, source, target }: Sides,
  held: ReadonlySet<string>,
  twice: ReadonlyMap<string, ResolutionChoice | undefined>,
): Map<string, WaysIn> {
  const merged = <T>(of: (side: WorkflowIR) => Map<string, T>, isHeld: (item: T) => boolean): Held<T>[] => {
    const [before, a, b] = [of(ancestor), of(source), of(target)];
    return [...new Map([...a, ...b])].flatMap(([key, item]): Held<T>[] => {
      if (isHeld(item) || (a.has(key) && b.has(key))) return [{ item, only: null }];
      // On one side only, it stays when that side added it.
      return before.has(key) ? [] : [{ item, only: a.has(key) ? 'source' : 'target' }];
    });
  };
  const steps = new Set(
    merged(
      (side) => new Map(side.nodes.map((n) => [n.id, n])),
      (n) => held.has(n.id),
    ).map(({ item }) => item.id),
  );
  const edges = merged(
    (side) => new Map(side.edges.map((e) => [JSON.stringify(edgeKey(e)), e])),
    (e) => held.has(e.source_node_id) || held.has(e.target_node_id),
  );
  const found = new Map<string, WaysIn>();
  for (const { item, only } of edges) {
    const { source_node_id: from, target_node_id: to } = item;
    if (!steps.has(from) || !steps.has(to)) continue;
    const ways = found.get(to) ?? { before: new Set(), picks: new Map() };
    found.set(to, ways);
    const picks = only === null ? null : picksGiving(only, [from, to], twice);
    if (picks === null) ways.before.add(from);
    else for (const id of picks) ways.picks.set(pickKey(id, only!), { node_id: id, side: only! });
  }
  return found;
}

/** The steps among a connection's two `ends` whose version from `side` brings it along, the side that alone has it; null when it is there whatever is picked. */
function picksGiving(
  side: SidePick['side'],
  ends: string[],
  twice: ReadonlyMap<string, ResolutionChoice | undefined>,
): string[] | null {
  const asked = ends.filter((id) => twice.has(id));
  const isGiven = asked.some((id) => twice.get(id) === side || twice.get(id) === 'custom');
  return asked.length === 0 || isGiven ? null : asked.filter((id) => twice.get(id) === undefined);
}

const pickKey = (nodeId: string, side: SidePick['side']): string => JSON.stringify([nodeId, side]);

function isTrigger(id: string, { source, target }: Sides): boolean {
  const node = nodeById(source, id) ?? nodeById(target, id);
  return node !== undefined && isTriggerNode(node);
}

/** The side whose version of `step` can be left alone, where the other side's can't. */
function otherSideOf(picks: ReadonlyMap<string, SidePick>, step: string): SidePick['side'] | undefined {
  if (picks.has(pickKey(step, 'source'))) return 'target';
  return picks.has(pickKey(step, 'target')) ? 'source' : undefined;
}

/** The name the merge gives a step: its `version`'s where one side's is meant, else the one a side changed it to, else the one it had. */
function nameOf(id: string, { ancestor, source, target }: Sides, version?: ResolutionChoice): string {
  if (version === 'source' || version === 'target') {
    return nodeById(version === 'source' ? source : target, id)?.name ?? id;
  }
  const had = nodeById(ancestor, id)?.name;
  const names = [source, target].flatMap((side) => nodeById(side, id)?.name ?? []);
  return names.find((name) => name !== had) ?? names[0] ?? id;
}
