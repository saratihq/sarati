import { findTriggerNode } from "@/lib/triggerKind";

const RECEIVES: ReadonlySet<unknown> = new Set(["orchestr:webhook", "orchestr:chat", "orchestr:tool_trigger"]);

/** Whether `doc` is started by something that brings data: a webhook, a chat, another workflow or an app, and not by hand or by a schedule. */
export function receivesAnEvent(doc: Record<string, unknown> | null): boolean {
  const type = findTriggerNode(doc?.nodes as Array<Record<string, unknown>> | undefined)?.node_type;
  return RECEIVES.has(type) || (typeof type === "string" && type.includes("."));
}

/** Whether a sample event holds anything; a run by hand leaves an empty one. */
export const holdsData = (sample: unknown): boolean =>
  sample != null && (typeof sample !== "object" || Object.keys(sample).length > 0);

/** Whether a run can be started with a sample event: one with fields, as the service takes nothing else. */
export const canStartARun = (sample: unknown): sample is Record<string, unknown> =>
  holdsData(sample) && typeof sample === "object" && !Array.isArray(sample);

/** What a run starts with: the sample given to its trigger, its template's example, or, where neither is there for a trigger that brings data, an empty event. */
export interface RunStart {
  is: "sample" | "example" | "empty";
  event: Record<string, unknown>;
}

/** What a run of `doc` starts with; null for one by hand or by a schedule, which brings nothing. */
export function runStartOf(doc: Record<string, unknown> | null, given: unknown, example: Record<string, unknown> | undefined): RunStart | null {
  const receives = receivesAnEvent(doc);
  if (receives && canStartARun(given)) return { is: "sample", event: given };
  if (example) return { is: "example", event: example };
  return receives ? { is: "empty", event: {} } : null;
}

const EMAIL = /[^\s<>"'(),;:@]+@[^\s<>"'(),;:@]+\.[a-z]{2,}/i;
const NAME = /^(full|first|customer)?_?name$/i;
const LOOKED_AT = 500;
const LONGEST = 320;

/** Whose data an event may hold: the email address nearest to its top, else a name. */
export function personIn(event: unknown): string | null {
  let name: string | null = null;
  const within = [event];
  for (let i = 0; i < Math.min(within.length, LOOKED_AT); i++) {
    for (const [key, value] of Object.entries(within[i] ?? {})) {
      if (typeof value === "object") within.push(value);
      if (typeof value !== "string" || value.length > LONGEST) continue;
      const email = EMAIL.exec(value);
      if (email) return email[0];
      if (NAME.test(key)) name ??= value.trim() || null;
    }
  }
  return name;
}
