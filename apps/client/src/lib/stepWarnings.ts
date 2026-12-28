import type { SaveWarning } from "@/api/client";
import { countOf } from "@/lib/save-warnings";

/** What the label under a step's card says, by the code of the warning. */
const IN_SHORT: Record<string, string | undefined> = {
  reads_failed_step: "Value may be missing",
  reads_too_soon: "Value may be missing",
  reply_too_soon: "Value may be missing",
  broken_reference: "Broken reference",
  waits_when_nothing_fails: "Waits longer",
  wire_not_followed: "Wire not followed",
  error_wire_not_followed: "Wire not followed",
  error_outputs_end_the_run: "Run ends after a failure",
  tool_not_given: "Tool not given",
  two_last_steps: "Two last steps",
  chat_ends_in_loop: "Reply is a raw list",
  chat_waits_too_long: "No reply in time",
  nothing_leads_here: "Nothing leads here",
  two_replies: "Two replies",
  reply_unheard: "Nobody hears it",
  reply_in_loop: "First round replies",
  way_without_reply: "A way has no reply",
  reply_then_waits: "Caller waits longer",
  loop_without_list: "No list to go through",
  time_limit_not_used: "Time limit not used",
  fails_on_one_click: "Fails on one-click accounts",
  trigger_type_unverified: "Trigger not checked",
  reserved_node_id: "Id is taken",
};

/** A step's warnings in a few words: the first, and how many kinds more. */
export function inShort(warnings: readonly SaveWarning[]): string {
  const [first = "", ...rest] = new Set(warnings.map(({ code }) => IN_SHORT[code] ?? "Has a warning"));
  return rest.length > 0 ? `${first} +${rest.length}` : first;
}

interface WarnedStep {
  id: string;
  name: string;
}

type Doc = Record<string, unknown> | null;

const stepsOf = (doc: Doc) => (Array.isArray(doc?.nodes) ? (doc.nodes as Array<{ id: string; name?: string }>) : []);

/** What of `warnings` has no step in `doc` to be shown at, as a variable an environment lacks. */
export function atNoStep(doc: Doc, warnings: readonly SaveWarning[] = []): SaveWarning[] {
  const ids = new Set(stepsOf(doc).map(({ id }) => id));
  return warnings.filter(({ code, node_id }) => code !== "and_more" && !(node_id && ids.has(node_id)));
}

export interface Warned {
  /** The document's steps with a warning, in its order. */
  steps: WarnedStep[];
  /** Every warning about one of them, with those a long list leaves out. */
  count: number;
  said: string[];
}

/** What of `warnings` is about a step `doc` still has. */
export function warnedIn(doc: Doc, warnings: readonly SaveWarning[]): Warned {
  const nodes = stepsOf(doc);
  const ids = new Set(nodes.map(({ id }) => id));
  const here = warnings.filter(({ node_id }) => node_id && ids.has(node_id));
  const about = new Set(here.map(({ node_id }) => node_id));
  const leftOut = warnings.filter(({ code }) => code === "and_more").reduce((sum, { message }) => sum + countOf(message), 0);
  return {
    steps: nodes.filter(({ id }) => about.has(id)).map(({ id, name }) => ({ id, name: name || id })),
    count: here.length > 0 ? here.length + leftOut : 0,
    said: here.map(({ message }) => message),
  };
}
