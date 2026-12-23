import { isTriggerNode } from '../compiler/compile-ir';
import { edgeKey } from '../ir/diff';
import type { ConflictEntry, LedStep, MergeResolution } from '../ir/merge';
import { nodeById, type WorkflowIR } from '../ir/models';

type Sides = { ancestor: WorkflowIR; source: WorkflowIR; target: WorkflowIR };

/** The conflicts, each deletion among them with the steps that accepting it can leave with nothing before them. */
export function withStepsLeftAlone(
  conflicts: ConflictEntry[],
  sides: Sides,
  resolutions: MergeResolution[] = [],
): ConflictEntry[] {
  const asked = new Set(conflicts.filter((c) => c.kind === 'edit_delete').map((c) => c.node_id));
  if (asked.size === 0) return conflicts;
  const kept = resolutions.filter((r) => r.choice === 'keep').map((r) => r.node_id);
  const ledTo = new Map<string, LedStep[]>([...asked].map((id) => [id, []]));
  for (const [step, before] of waysIn(sides, new Set([...asked, ...kept]))) {
    // What only a trigger leads to runs on every start already.
    if (!before.every((id) => asked.has(id)) || before.every((id) => isTrigger(id, sides))) continue;
    for (const id of before) {
      const also_from = before.filter((other) => other !== id);
      ledTo.get(id)!.push({ node_id: step, node_name: nameOf(step, sides), also_from });
    }
  }
  return conflicts.map((c) => (c.kind === 'edit_delete' ? { ...c, leads_to: ledTo.get(c.node_id) } : c));
}

/** For every step the merge holds while each one in `held` stays, the steps that lead to it. */
function waysIn({ ancestor, source, target }: Sides, held: ReadonlySet<string>): Map<string, string[]> {
  const merged = <T>(
    of: (side: WorkflowIR) => Map<string, T>,
    isHeld: (item: T) => boolean,
  ): Map<string, T> => {
    const [before, a, b] = [of(ancestor), of(source), of(target)];
    // On one side only, it stays when that side added it.
    return new Map(
      [...a, ...b].filter(([key, item]) => isHeld(item) || (a.has(key) && b.has(key)) || !before.has(key)),
    );
  };
  const steps = merged(
    (side) => new Map(side.nodes.map((n) => [n.id, n])),
    (n) => held.has(n.id),
  );
  const edges = merged(
    (side) => new Map(side.edges.map((e) => [JSON.stringify(edgeKey(e)), e])),
    (e) => held.has(e.source_node_id) || held.has(e.target_node_id),
  );
  const found = new Map<string, Set<string>>();
  for (const { source_node_id: from, target_node_id: to } of edges.values()) {
    if (!steps.has(from) || !steps.has(to)) continue;
    found.set(to, (found.get(to) ?? new Set()).add(from));
  }
  return new Map([...found].map(([to, from]) => [to, [...from]]));
}

function isTrigger(id: string, { source, target }: Sides): boolean {
  const node = nodeById(source, id) ?? nodeById(target, id);
  return node !== undefined && isTriggerNode(node);
}

/** The name the merge gives a step: the one a side changed it to, else the one it had. */
function nameOf(id: string, { ancestor, source, target }: Sides): string {
  const had = nodeById(ancestor, id)?.name;
  const names = [source, target].flatMap((side) => nodeById(side, id)?.name ?? []);
  return names.find((name) => name !== had) ?? names[0] ?? id;
}
