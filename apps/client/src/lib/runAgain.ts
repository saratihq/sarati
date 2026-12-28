import type { AgainOffer, AgainPart, AgainVersion, ListedRun } from "@/api/client";
import { formatCount } from "@/lib/format";

/** What the dialog says for one choice; every line whole. */
export interface AgainWords {
  title: string;
  /** Under the title, in the muted colour; null where the notes say enough. */
  message: string | null;
  /** Over the names in `done`, where `message` says something else. */
  intro: string | null;
  done: string[];
  /** What else is different from the earlier run. */
  notes: AgainNote[];
  /** What happens twice, or may. */
  twice: AgainNote[];
}

/** What to know before pressing; `names` are what it is about, at its end. */
export interface AgainNote {
  text: string;
  names: string[];
}

const quoted = (name: string): string => `"${name}"`;
const upperFirst = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** "A", "A and B", "A, B and C". */
function listed(names: string[]): string {
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

const versionName = ({ version_number }: AgainVersion): string => (version_number === null ? "this version" : `v${version_number}`);

/** What each choice of version reads. */
export const versionLabel = (version: AgainVersion): string => `${version.live ? "Live" : "As before"}, ${versionName(version)}`;

const partName = ({ name, rounds }: AgainOffer["done"][number]): string =>
  rounds === null ? name : `${formatCount(rounds)} ${rounds === 1 ? "round" : "rounds"} of ${name}`;

const isWorkDone = ({ done, agents }: AgainOffer): boolean => done.length > 0 || agents.length > 0;

/** Whether anything is over that going on leaves as it is. */
export const isAnythingOver = (offer: AgainOffer): boolean => isWorkDone(offer) || offer.failed.length > 0;

/** The version a run goes on with unless another is chosen: the live one, else the one it had; null where none can. */
export const goesOnWith = ({ versions }: AgainOffer): AgainVersion | null => versions.find(({ goes_on }) => goes_on) ?? null;

/** Why the live version can't go on, where it can't, or none can. */
function inTheWayOf(offer: AgainOffer): string | null {
  const stopped = offer.versions.filter(({ in_the_way }) => in_the_way);
  const version = stopped.find(({ live }) => live) ?? (goesOnWith(offer) ? undefined : stopped[0]);
  if (!version?.in_the_way) return null;
  const { why, step } = version.in_the_way;
  if (why === "too_large") return tooLarge(step);
  const cannot = `${version.live ? "the live " : ""}${versionName(version)} can't go on from here`;
  if (why === "asked_again") return `${upperFirst(cannot)}: ${quoted(step)} would ask again, but a later loop has begun.`;
  if (why === "new_value") return `A variable of ${quoted(step)} was changed since, so ${cannot}.`;
  return `${quoted(step)} was ${why === "moved" ? "moved" : "changed"} since, so ${cannot}.`;
}

function introOf({ done, agents, failed }: AgainOffer): string | null {
  if (done.length === 0 && agents.length === 0) return failed.length > 0 ? null : "No step is done yet, so every step runs.";
  if (done.some(({ rounds }) => rounds !== null) || agents.length > 0) return "This is done and won't run again:";
  return done.length === 1 ? "This step is done and won't run again:" : `These ${done.length} steps are done and won't run again:`;
}

const doneNames = ({ done, agents }: AgainOffer): string[] => [
  ...done.map(partName),
  ...agents.map(({ name, parts }) => `${listed(parts)} by ${quoted(name)}`),
];

function titleOf(offer: AgainOffer, version: AgainVersion): string {
  if (inTheWayOf(offer)) return `Run again with ${versionName(version)}?`;
  const { from, done } = offer;
  if (!from) return "Run again?";
  if (version.goes_on?.gone.includes(from.name)) {
    const last = done.at(-1);
    return last ? `Run again after ${quoted(last.name)}?` : "Run again?";
  }
  return from.round === null ? `Run again from ${quoted(from.name)}?` : `Run again from round ${formatCount(from.round)}?`;
}

const tooLarge = (step: string): string => `${quoted(step)} worked, but its result was too large to keep. Unless it returns less now, the run stops there again.`;

function mayHaveWorked(steps: AgainOffer["unsure"]): AgainNote[] {
  const lines = steps.map(({ name, app, no_answer, too_large }) => {
    if (too_large) return tooLarge(name);
    // "HTTP" is nobody to look at.
    const who = app === null || app === "HTTP" ? quoted(name) : app;
    if (!no_answer || app === null) return `${quoted(name)} may have worked before it failed. Check that first.`;
    return who === app ? `${who} didn't answer, but it may have worked. Look there first.` : `${who} got no answer, but it may have worked. Check that first.`;
  });
  return [...new Set(lines)].map((text) => ({ text, names: [] }));
}

const runsTwice = (parts: AgainPart[], words: (step: string, these: string) => string): AgainNote[] =>
  parts.map(({ name, parts: names }) => ({ text: words(quoted(name), names.length === 1 ? "This runs" : "These run"), names }));

function stayFailed({ failed }: AgainOffer): AgainNote[] {
  const said = (may: boolean): AgainNote[] => {
    const names = failed.filter(({ may_have_worked }) => may_have_worked === may).map(({ name }) => quoted(name));
    if (names.length === 0) return [];
    const [it, them] = names.length === 1 ? ["it", "it"] : ["they", "them"];
    const text = `${listed(names)} won't run again: ${it} failed, and the run went on without ${them}.`;
    return [{ text: may ? `${text} ${upperFirst(it)} may still have worked, so check that.` : text, names: [] }];
  };
  return [...said(false), ...said(true)];
}

function changedSince(names: string[]): AgainNote[] {
  if (names.length === 0) return [];
  const text = names.length === 1 ? "was changed since. It keeps its old result." : "were changed since. They keep their old results.";
  return [{ text: `${listed(names.map(quoted))} ${text}`, names: [] }];
}

function newValues(names: string[], who: string): AgainNote[] {
  if (names.length === 0) return [];
  const one = names.length === 1;
  return [{ text: `Variable${one ? "" : "s"} ${listed(names.map(quoted))} ${one ? "was" : "were"} changed since: ${who} the new value${one ? "" : "s"}.`, names: [] }];
}

const otherAccount = (offer: AgainOffer): AgainNote[] =>
  !isAnythingOver(offer)
    ? []
    : offer.other_account.map((app) => ({
        text: `The key for ${app} was replaced and may be another account's now. What is done there was done with the old key.`,
        names: [],
      }));

const cannotStart = ({ cannot_start }: AgainVersion): AgainNote[] => (cannot_start ? [{ text: cannot_start, names: [] }] : []);

/** What going on from where the run stopped does, with `version`. */
export function goingOnWords(offer: AgainOffer, version: AgainVersion): AgainWords {
  const { changed = [], added = [], gone = [], asked_again = [] } = version.goes_on ?? {};
  const inTheWay = inTheWayOf(offer);
  const intro = introOf(offer);
  return {
    title: isAnythingOver(offer) ? titleOf(offer, version) : "Run again?",
    message: inTheWay ?? intro,
    intro: inTheWay ? intro : null,
    done: doneNames(offer),
    notes: [
      ...otherAccount(offer),
      ...stayFailed(offer),
      ...changedSince(changed),
      ...(added.length > 0 ? [{ text: "Added since, will run too:", names: added }] : []),
      ...gone.map((name) => ({ text: `${quoted(name)} is no longer in the workflow.`, names: [] })),
      ...asked_again.map((name) => ({ text: `${quoted(name)} will ask again, because something after it was changed.`, names: [] })),
      ...newValues(version.variables, "the remaining steps use"),
      ...cannotStart(version),
    ],
    twice: [...mayHaveWorked(offer.unsure), ...runsTwice(offer.called, (step, these) => `${step} starts over. ${these} twice:`)],
  };
}

function happensTwice(offer: AgainOffer): AgainNote[] {
  const { done, agents, called, failed } = offer;
  const counted = done.every(({ rounds }) => rounds === null) && agents.length === 0;
  const text = !counted ? "This happens twice:" : done.length === 1 ? "This one happens twice:" : `These ${done.length} happen twice:`;
  const inside = [...called, ...failed].filter(({ parts }) => parts.length > 0);
  if (!isWorkDone(offer)) return runsTwice(inside, (step) => `This happens twice, inside ${step}:`);
  return [{ text, names: doneNames(offer) }, ...runsTwice(inside, (step) => `Also twice, inside ${step}:`)];
}

/** What starting over does, with `version`. */
export function startingOverWords(offer: AgainOffer, version: AgainVersion): AgainWords {
  const all = "Every step runs again.";
  const inTheWay = goesOnWith(offer) ? null : inTheWayOf(offer);
  return {
    title: "Run again from the beginning?",
    message: inTheWay ?? all,
    intro: inTheWay ? all : null,
    done: [],
    notes: [...otherAccount(offer), ...newValues(version.variables, "the new run uses"), ...cannotStart(version)],
    twice: [...happensTwice(offer), ...mayHaveWorked([...offer.failed.filter(({ may_have_worked }) => may_have_worked).map((step) => ({ ...step, too_large: false })), ...offer.unsure])],
  };
}

type Refusal = NonNullable<AgainOffer["refusal"]>;

const WHY_NOT: Partial<Record<Refusal, (run: AgainRun, offer: AgainOffer) => string>> = {
  never_began: () => "This run never began. Run the earlier one again.",
  no_data: () => "This run can't be run again: its data isn't stored. To repeat all of it, start it the way it started before.",
  cannot_tell: () => "This run can't be run again: it isn't certain which steps are done. Check the apps it uses before you start it anew.",
  at_work: (_, { at_work: steps }) => {
    const one = steps.length < 2;
    return `${steps.length === 0 ? "One step" : listed(steps.map(quoted))} ${one ? "is" : "are"} still working. Once ${one ? "it is" : "they are"} done, you can run this again.`;
  },
  environment_deleted: () => "This run can't be run again: its environment was deleted. Promote the workflow to another one and start it there.",
  personal: ({ triggered_by: { name } }) =>
    name
      ? `Only ${name} can run this again: it uses ${name}'s own accounts.`
      : "Only the person who started this run can run it again: it uses their own accounts.",
  called: () => "Another workflow called this run: run that one again.",
  no_promote: ({ environment }) => `Only someone who may promote to ${upperFirst(environment ?? "Default")} can run this again.`,
};

/** What a run's own row tells of it. */
type AgainRun = Pick<ListedRun, "triggered_by" | "environment">;

/** Why `run` has no button, in the one sentence shown in its place; null where that goes without saying, or the page has a link in it. */
export const whyNotAgain = (offer: AgainOffer, run: AgainRun): string | null => (offer.refusal && WHY_NOT[offer.refusal]?.(run, offer)) || null;
