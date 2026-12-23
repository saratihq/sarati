import type { IrNode } from "@/lib/irGraph";

/** What a run fills in under these names comes before any step's output. */
export function namesOfTheRun(nodes: IrNode[]): Set<string> {
  const names = new Set(["trigger"]);
  for (const { node_type, parameters } of nodes) {
    if (node_type !== "orchestr:loop") continue;
    const item = String(parameters?.item_var ?? "").trim() || "item";
    for (const name of [item, `${item}Index`, "loopRound", "loopPrev"]) names.add(name);
  }
  return names;
}

/** An id for a new step called `name`: none in `taken`, and no name a run of `nodes` fills in itself, the `item` of a loop added later included. */
export function freeStepId(name: string, taken: Iterable<string>, nodes: IrNode[]): string {
  const used = new Set([...taken, "item", ...namesOfTheRun(nodes)]);
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40) || "step";
  let id = base;
  for (let i = 2; used.has(id); i += 1) id = `${base}_${i}`;
  return id;
}
