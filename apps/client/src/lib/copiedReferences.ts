import { getIrNodes, type IrNode } from "@/lib/irGraph";

/** Every `{{…}}` in a text, as the run reads it. */
export const REFERENCE = /\{\{([^}]+)\}\}/g;
// `steps.a`, `steps?.a` and `steps["a"]`, but not the `steps` of something else, as in `run.steps.a`.
const STEP_IN_CODE = /(?<![\w$]|[^.]\.)steps(?:(\??\.)([A-Za-z_$][\w$]*)|((?:\?\.)?\[\s*["'`])([^"'`]+)(?=["'`]\s*\]))/g;

/** What a run fills in under these names comes before any step's output. */
function namesOfTheRun(nodes: IrNode[]): Set<string> {
  const names = new Set(["trigger"]);
  for (const { node_type, parameters } of nodes) {
    if (node_type !== "orchestr:loop") continue;
    const item = String(parameters?.item_var ?? "").trim() || "item";
    for (const name of [item, `${item}Index`, "loopRound", "loopPrev"]) names.add(name);
  }
  return names;
}

/** `pasted` with each reference to a step that was copied along pointing at its copy, and the names of the Code steps that may still read an original. */
export function referToCopies(
  pasted: IrNode[],
  copies: Map<string, string>,
  doc: Record<string, unknown>,
): { nodes: IrNode[]; unsure: string[] } {
  const ofTheRun = namesOfTheRun([...pasted, ...getIrNodes(doc)]);
  const copyOf = new Map([...copies].filter(([id]) => !ofTheRun.has(id)));

  const inValue = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value.replace(REFERENCE, (whole, content: string) => {
        const root = content.split(".")[0] ?? "";
        const copy = copyOf.get(root.trim());
        return copy ? `{{${root.replace(root.trim(), copy)}${content.slice(root.length)}}}` : whole;
      });
    }
    if (Array.isArray(value)) return value.map(inValue);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, inValue(inner)]));
  };
  const inCode = (code: string) =>
    code.replace(STEP_IN_CODE, (whole, dot: string, name: string, bracket: string, quoted: string) => {
      const copy = copyOf.get(name ?? quoted);
      if (!copy) return whole;
      if (bracket) return `steps${bracket}${copy}`;
      return /^\d/.test(copy) ? `steps${dot.replace(".", "") && "?."}["${copy}"]` : `steps${dot}${copy}`;
    });

  const unsure: string[] = [];
  const nodes = pasted.map((node) => {
    const parameters = inValue(node.parameters ?? {}) as Record<string, unknown>;
    const code = node.node_type === "orchestr:code" ? node.parameters?.code : null;
    if (typeof code === "string") {
      // Code goes to the run as it is written, so `{{…}}` in it is no reference.
      parameters.code = inCode(code);
      const words = new Set(code.replace(STEP_IN_CODE, "").split(/[^\w$-]+/));
      if (words.has("steps") && [...copyOf.keys()].some((id) => words.has(id))) unsure.push(node.name ?? node.id);
    }
    return { ...node, parameters };
  });
  return { nodes, unsure };
}
