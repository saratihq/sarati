import { getNodeCategory, isAppTriggerNode } from "@/lib/constants";
import { getIrNodes, type IrNode } from "@/lib/irGraph";
import { lookUp, pathsIn, REFERENCE, stepsOnPath } from "@/lib/referenceGrammar";
import { namesOfTheRun } from "@/lib/stepIds";

// `steps.a`, `steps?.a` and `steps["a"]`, but not the `steps` of something else, as in `run.steps.a`.
const STEP_IN_CODE = /(?<![\w$]|[^.]\.)steps(?:(\??\.)([A-Za-z_$][\w$]*)|((?:\?\.)?\[\s*["'`])([^"'`]+)(?=["'`]\s*\]))/g;

// `trigger.a` and `trigger["a"]`; a word of a comment has nothing to read after it.
const TRIGGER_IN_CODE = /(?<![\w$]|[^.]\.)trigger(?=\??\.[A-Za-z_$]|(?:\?\.)?\[)/;

/** Whether a step starts the workflow. */
export const isTriggerStep = ({ node_type, metadata }: IrNode) =>
  getNodeCategory(node_type ?? "") === "trigger" || isAppTriggerNode(node_type, metadata as Record<string, unknown> | undefined);
const codeOf = ({ node_type, parameters }: IrNode) =>
  node_type === "orchestr:code" && typeof parameters?.code === "string" ? parameters.code : "";
const textsIn = (value: unknown): string[] =>
  typeof value === "string" ? [value] : value !== null && typeof value === "object" ? Object.values(value).flatMap(textsIn) : [];

// Used as they are written, so `{{…}}` in them is no reference: a Code step's code, and an agent's instructions.
const AS_WRITTEN: Record<string, string | undefined> = { "orchestr:code": "code", "orchestr:agent": "system_prompt" };

/** What stands between the braces of each reference in the fields a run fills in. */
function referencesIn({ node_type, parameters }: IrNode): string[] {
  const asWritten = AS_WRITTEN[node_type ?? ""];
  const filledIn = textsIn(asWritten ? { ...parameters, [asWritten]: null } : parameters);
  return filledIn.flatMap((text) => [...text.matchAll(REFERENCE)].map(([, content]) => content!));
}

/** The names a step reads outright, and the words of code that may read more of them another way. */
function namesIn(node: IrNode): { read: Set<string>; words: Set<string> } {
  const code = codeOf(node);
  const read = new Set([
    ...referencesIn(node).flatMap((content) => pathsIn(content).map(([root]) => root?.name ?? "")),
    ...[...code.matchAll(STEP_IN_CODE)].map((found) => (found[2] ?? found[4])!),
  ]);
  const words = new Set(code.replace(STEP_IN_CODE, "").split(/[^\w$-]+/));
  return { read, words: words.has("steps") ? words : new Set() };
}

/** The names a step reads in a run that knows `outputs`: in its fields, as far as it looks there, in its code, and whether that code may read more of them another way. */
export function namesRead(node: IrNode, outputs: Record<string, unknown>): { read: string[]; inCode: string[]; mayReadMore: boolean } {
  const code = codeOf(node);
  const inCode = namesIn({ ...node, parameters: { code } });
  return {
    read: [...new Set(referencesIn(node).flatMap((content) => lookUp(content, outputs).names))].filter((name) => name && !name.startsWith("$")),
    inCode: [...inCode.read, ...(TRIGGER_IN_CODE.test(code) ? ["trigger"] : [])],
    mayReadMore: inCode.words.size > 0,
  };
}

/** Every name `pasted` reads, or may read, that none of its own steps has. */
export function namesLeftBehind(pasted: IrNode[]): Set<string> {
  const names = new Set(pasted.map(namesIn).flatMap(({ read, words }) => [...read, ...words]));
  for (const { id } of pasted) names.delete(id);
  return names;
}

/** `pasted` with each reference to a step that was copied along pointing at its copy, and which of them may still read an original: the Code steps that name one another way, and the steps that read one under a name the run fills in too. */
export function referToCopies(
  pasted: IrNode[],
  copies: Map<string, string>,
  doc: Record<string, unknown>,
): { nodes: IrNode[]; unsure: string[]; shared: { names: string[]; readers: string[] } } {
  const ofTheRun = namesOfTheRun([...pasted, ...getIrNodes(doc)]);
  const copyOf = new Map([...copies].filter(([id]) => !ofTheRun.has(id)));
  // A trigger step has no output, so its id in another step never means it.
  const triggers = new Set(pasted.filter(isTriggerStep).map((n) => n.id));
  const originals = [...copies].flatMap(([id, copy]) => (id === copy || triggers.has(copy) ? [] : [id]));

  const loopCopies = new Set(pasted.filter((n) => n.node_type === "orchestr:loop").map((n) => n.id));
  // The rounds of a loop that wasn't copied hold the originals.
  const loops = new Set([...copies].flatMap(([id, copy]) => (loopCopies.has(copy) ? [id] : [])));

  const inReference = (_: string, content: string) => {
    let copied = "";
    let from = 0;
    for (const { name, start, end } of pathsIn(content).flatMap((path) => stepsOnPath(path, { loops, filledIn: ofTheRun }))) {
      copied += content.slice(from, start) + (copyOf.get(name) ?? name);
      from = end;
    }
    return `{{${copied}${content.slice(from)}}}`;
  };
  const inValue = (value: unknown): unknown => {
    if (typeof value === "string") return value.replace(REFERENCE, inReference);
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
  const names = new Set<string>();
  const readers: string[] = [];
  const nodes = pasted.map((node) => {
    const { read, words } = namesIn(node);
    if (originals.some((id) => words.has(id))) unsure.push(node.name ?? node.id);
    const kept = originals.filter((id) => ofTheRun.has(id) && read.has(id));
    if (kept.length > 0) readers.push(node.name ?? node.id);
    for (const id of kept) names.add(id);
    const parameters = inValue(node.parameters ?? {}) as Record<string, unknown>;
    const code = codeOf(node);
    if (code) parameters.code = inCode(code);
    return { ...node, parameters };
  });
  return { nodes, unsure, shared: { names: [...names], readers } };
}
