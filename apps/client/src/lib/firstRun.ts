import { ApiError, listRuns, type StepAccount } from "@/api/client";
import { getTemplate, type TemplateDetail, type TemplateFirstRun, type TemplateSentence, type TemplateSetupNote } from "@/api/templates";
import { formatTimeOfDay } from "@/lib/format";
import { loopsAround } from "@/lib/irGraph";
import { dayTimeOf, scheduleInWords, scheduleOf } from "@/lib/schedule";
import { own } from "@/lib/own";
import { findTriggerNode } from "@/lib/triggerKind";
import { isEmpty, type MissingField } from "@/lib/workflow-validation";

type StepNode = Record<string, unknown>;

/** What Run does with the workflow on the canvas, as the template it came from tells it. */
export interface FirstRun {
  /** What it starts with; undefined for a start without anything, or once the template's own trigger is gone. */
  start?: Record<string, unknown>;
  begins?: TemplateFirstRun["begins"];
  /** The template's lines whose steps are still there, in our words where the canvas has a step do something else. */
  does: TemplateFirstRun["does"];
  later?: string;
  result?: TemplateFirstRun["result"];
  /** What the template says comes next, as far as that is still to do. */
  next?: TemplateFirstRun["next"];
  /** The fields the template leaves blank for whoever uses it, each with what to put there, whose steps are still there. */
  blanks: TemplateSetupNote[];
  /** There are steps the template didn't bring, which it can say nothing of. */
  addedSteps: boolean;
  /** A step one of the template's lines tells of is gone, so what it says of the whole no longer holds. */
  removedSteps: boolean;
}

const templates = new Map<string, Promise<TemplateDetail | null>>();

/** The template of that slug, asked for once; null for one this release doesn't carry, whose workflows run as any other. */
export function templateOf(slug: string): Promise<TemplateDetail | null> {
  const asked = templates.get(slug);
  if (asked) return asked;
  const answer = getTemplate(slug).catch((e: unknown) => {
    if (e instanceof ApiError && e.status === 404) return null;
    templates.delete(slug);
    throw e;
  });
  templates.set(slug, answer);
  return answer;
}

const stepsOf = (doc: Record<string, unknown> | null): StepNode[] => (Array.isArray(doc?.nodes) ? (doc.nodes as StepNode[]) : []);

/** What a schedule says for itself, by the time that is set now; nothing for any other trigger. */
function saidBySchedule({ node_type, parameters }: StepNode): Pick<FirstRun, "begins" | "later"> {
  if (node_type !== "orchestr:schedule") return {};
  const schedule = scheduleOf((parameters ?? {}) as StepNode);
  const at = schedule.cron && dayTimeOf(schedule.cron);
  const words = scheduleInWords(schedule);
  return {
    begins: { says: `Runs now, without waiting for ${at ? formatTimeOfDay(at.time) : "its schedule"}.` },
    later: `Once you publish, it runs ${words[0]!.toLowerCase()}${words.slice(1)}.`,
  };
}

const same = (a: StepNode, b: StepNode) => a.id === b.id && a.node_type === b.node_type;

/** What the template says of `step`'s fields, by field, as long as it is the template's step. */
export function notesOn(template: TemplateDetail | null | undefined, step: StepNode): Map<string, string> {
  const brought = template && stepsOf(template.workflow).some((n) => same(n, step));
  return new Map(brought ? template.setup.filter((note) => note.node_id === step.id).map(({ field, note }) => [field, note]) : []);
}

const quoted = ({ name, id }: StepNode): string => `“${String(name || id)}”`;

/** What a step does, and once it is done did, as the canvas has it, where that isn't what the template says of it; null where it is. */
function saidByCanvas(template: TemplateDetail, doc: Record<string, unknown>, step: StepNode, pinned: Record<string, unknown>): { says: string; did: TemplateSentence } | null {
  const id = String(step.id);
  const loops = loopsAround(doc, id);
  const replayed = [...loops, step].find((s) => Object.hasOwn(pinned, String(s.id)));
  if (replayed) {
    const name = quoted(replayed as StepNode);
    return { says: `${name} uses its pinned answer`, did: { says: `${name} used its pinned answer` } };
  }
  const namesOf = (around: { id: string }[]) => around.map((loop) => loop.id).join("\n");
  if (namesOf(loops) === namesOf(loopsAround(template.workflow, id))) return null;
  const inner = loops.at(-1);
  const once = `once${inner ? ` per round of ${quoted(inner as unknown as StepNode)}` : ""}`;
  return { says: `${quoted(step)} runs ${once}`, did: { says: `${quoted(step)} ran ${once}` } };
}

/** `sentence` of the step `here`, naming the place in its own field once that was changed: the template looks it up in another step, which it was filled from. */
function placedByStep<S extends TemplateSentence>(sentence: S, brought: StepNode, here: StepNode): S {
  const { where } = sentence;
  if (!where?.node_id) return sentence;
  const [was, is] = [brought, here].map((n) => (n.parameters as StepNode | undefined)?.[where.field]);
  return was === is ? sentence : { ...sentence, where: { ...where, node_id: undefined } };
}

/** What the template says comes next in `now`: its button goes with its step, and once the field it is about was changed. */
function stillNext({ opens, ...told }: NonNullable<TemplateFirstRun["next"]>, brought: StepNode[], now: StepNode[]): FirstRun["next"] {
  const step = opens && brought.find((n) => n.id === opens.node_id);
  const here = step && now.find((n) => same(n, step));
  const [was, is] = [step, here].map((n) => (opens?.field ? (n?.parameters as StepNode | undefined)?.[opens.field] : undefined));
  return { ...told, opens: here && was === is ? opens : undefined };
}

/** What a Run of `doc` says and starts with, given its template and the steps that are pinned; null when the template says nothing of it. */
export function firstRunOf(
  template: TemplateDetail | null,
  doc: Record<string, unknown> | null,
  pinned: Record<string, unknown> = {},
): FirstRun | null {
  const said = template?.first_run;
  if (!said) return null;
  const [brought, now] = [stepsOf(template.workflow), stepsOf(doc)];
  const isThere = (step: StepNode | null | undefined) => !!step && now.some((n) => same(n, step));
  const trigger = findTriggerNode(now);
  const own = trigger ? saidBySchedule(trigger) : {};
  const bringer = (line: TemplateFirstRun["does"][number]) => brought.find((n) => n.id === line.node_id);
  const does = said.does.flatMap((line) => {
    const step = bringer(line);
    const here = step && now.find((n) => same(n, step));
    if (!here) return [];
    const says = saidByCanvas(template, doc!, here, pinned);
    if (says) return [{ node_id: line.node_id, ...says }];
    const placed = placedByStep(line, step, here);
    return [line.did ? { ...placed, did: placedByStep(line.did, step, here) } : placed];
  });
  const { result, next } = said;
  return {
    ...(isThere(findTriggerNode(brought)) ? { start: said.start, begins: said.begins ?? own.begins, later: said.later ?? own.later } : {}),
    // Two lines of the template can have become the same one.
    does: does.filter(({ says, where }, i) => where || does.findIndex((line) => line.says === says) === i),
    result: result?.from && !isThere(brought.find((n) => n.id === result.from!.node_id)) ? { says: result.says } : result,
    next: next && stillNext(next, brought, now),
    blanks: template.setup.filter((note) => note.blocks_save && isThere(brought.find((n) => n.id === note.node_id))),
    addedSteps: now.some((n) => n !== trigger && !brought.some((b) => same(n, b))),
    removedSteps: !said.does.every((line) => isThere(bringer(line))),
  };
}

/** The empty fields a run waits for that the window of `plan` doesn't ask for. */
export function notAskedFor(missing: MissingField[], plan: FirstRun | null): MissingField[] {
  return missing.filter(({ nodeId, field, listed }) => !listed || !plan?.blanks.some((blank) => blank.node_id === nodeId && blank.field === field));
}

/** Those of `steps` with a blank picked from the same list as `blank`, its own among them: the same field of the same app, for the same account. */
export function sameList<Step extends { id: string }>(blank: TemplateSetupNote, steps: Step[], accounts: Record<string, StepAccount | null>, blanks: TemplateSetupNote[]): Step[] {
  const mine = own(accounts, blank.node_id);
  if (!mine?.connection_id) return [];
  return steps.filter(({ id }) => {
    const account = own(accounts, id);
    return account?.app === mine.app && account.connection_id === mine.connection_id && blanks.some((b) => b.node_id === id && b.field === blank.field);
  });
}

/** What a first run still needs from the person: an app connected, an account picked in its step, or one of the template's blanks filled. */
export type Ask = { is: "connect"; app: string } | { is: "account"; step: StepAccount } | { is: "blank"; blank: TemplateSetupNote };

/** The first thing `doc` still needs, going through its steps in order and at each its account first; null once nothing is missing. */
export function nextAsk(doc: Record<string, unknown> | null, accounts: Record<string, StepAccount | null>, blanks: TemplateSetupNote[]): Ask | null {
  for (const { id, node_type, parameters } of stepsOf(doc)) {
    const account = String(node_type).includes(".") ? own(accounts, String(id)) : null;
    if (account?.state === "none" && !account.refused_key) return { is: "connect", app: account.app };
    if (account?.message) return { is: "account", step: account };
    const blank = blanks.find((b) => b.node_id === id && isEmpty((parameters as StepNode | undefined)?.[b.field]));
    if (blank) return { is: "blank", blank };
  }
  return null;
}

/** Whether a real run of this saved workflow ever completed, started by hand or by its trigger; false when that can't be learned, so it is asked about once more. */
export async function hasRunForReal(workflowId: string): Promise<boolean> {
  try {
    return (await listRuns({ workflowId })).runs.some((run) => !run.dry_run && run.status === "completed");
  } catch {
    return false;
  }
}

/** What somebody put in a field themselves; null while it is empty or filled by an earlier step. */
export function typedIn(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" && !value.includes("{{") ? value.trim() : null;
}

/** What to call the place a field names while its name isn't known: `words`, the template's, unless an expression decides it. */
export function unnamedPlace(value: unknown, words: string): string {
  if (value === undefined || value === null || value === "") return words.replace(/ you picked$/, " you pick");
  if (typeof value !== "string" || !value.includes("{{")) return words;
  const by = /\{\{(?!\s*\$vars\b)/.test(value) ? "an earlier step" : "a variable";
  return `${/^(.+) you pick(?:ed)?$/.exec(words)?.[1] ?? "the place"} ${by} names`;
}

/** The place a typed field names: the tab for a sheet's range, "Leads" in "Leads!A2:C"; null for cells alone. */
export function placeIn(typed: string): string | null {
  const named = /^(?:'((?:[^']|'')+)'|([^'!]+))!/.exec(typed);
  if (named) return named[1]?.replaceAll("''", "'") ?? named[2]!;
  return /^\$?[A-Z]{0,3}\$?\d*:|^\$?[A-Z]{1,3}\$?\d+$/i.test(typed) ? null : typed;
}
