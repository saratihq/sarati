import { appDisplayName } from "@/lib/connections";
import { getNodeCategory, getNodeTypeLabel } from "@/lib/constants";
import { triggerKindLabel } from "@/lib/triggerKind";

const startsTheWorkflow = (type: unknown): boolean => typeof type === "string" && getNodeCategory(type) === "trigger";

/** What a step is, in words: how it starts the workflow, or what it does and with which app, since two apps can share an action's name. */
export function stepTypeLabel(type: string): string {
  if (startsTheWorkflow(type)) return triggerKindLabel(type);
  const dot = type.indexOf(".");
  return dot > 0 ? `${appDisplayName(type.slice(0, dot))} · ${getNodeTypeLabel(type)}` : getNodeTypeLabel(type);
}

/** What to call the changed field at `path`: a step's type and its version by a name, any other as it is written. */
export function fieldInWords(path: string, ...values: unknown[]): string {
  if (path === "type_version") return "Type version";
  if (path !== "node_type") return path;
  return values.some(startsTheWorkflow) ? "Trigger" : "Type";
}

/** The value at `path` as a person reads it: a step's type in words, any other as it is. */
export function typeInWords(path: string | null | undefined, value: unknown): unknown {
  return path === "node_type" && typeof value === "string" ? stepTypeLabel(value) : value;
}
