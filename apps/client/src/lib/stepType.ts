import { appDisplayName } from "@/lib/connections";
import { getNodeCategory, getNodeTypeLabel } from "@/lib/constants";
import { humanizeKey } from "@/lib/format";
import { keysOfPath } from "@/lib/keysOfPath";
import { triggerKindLabel } from "@/lib/triggerKind";

const startsTheWorkflow = (type: unknown): boolean => typeof type === "string" && getNodeCategory(type) === "trigger";

/** What a step is, in words: how it starts the workflow, or what it does and with which app, since two apps can share an action's name. */
export function stepTypeLabel(type: string): string {
  if (startsTheWorkflow(type)) return triggerKindLabel(type);
  const dot = type.indexOf(".");
  return dot > 0 ? `${appDisplayName(type.slice(0, dot))} · ${getNodeTypeLabel(type)}` : getNodeTypeLabel(type);
}

// A step's own; one of its settings can have the same name.
const OF_THE_STEP: Readonly<Record<string, string>> = { name: "Step name", type_version: "Type version" };
const HOLDS_FIELDS = new Set(["parameters", "settings"]);

/** What to call the changed field at `path`: the field by a name, and the keys inside its value as they are written. */
export function fieldInWords(path: string, ...values: unknown[]): string {
  if (path === "node_type") return values.some(startsTheWorkflow) ? "Trigger" : "Type";
  if (Object.hasOwn(OF_THE_STEP, path)) return OF_THE_STEP[path];
  const keys = keysOfPath(path);
  if (!keys) return path;
  const [field, ...inside] = keys.length > 1 && HOLDS_FIELDS.has(keys[0]) ? keys.slice(1) : keys;
  return [humanizeKey(field), ...inside].join(" › ");
}

/** The value at `path` as a person reads it: a step's type in words, any other as it is. */
export function typeInWords(path: string | null | undefined, value: unknown): unknown {
  return path === "node_type" && typeof value === "string" ? stepTypeLabel(value) : value;
}
