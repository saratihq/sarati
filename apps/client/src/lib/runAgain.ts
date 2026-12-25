import type { AgainOffer, AgainPart, AgainVersion } from "@/api/client";
import { formatCount } from "@/lib/format";

/** What the dialog says for one choice; every line whole. */
export interface AgainWords {
  title: string;
  /** Under the title, in the muted colour. */
  message: string;
  /** Over the names in `done`, where `message` says something else. */
  intro: string | null;
  done: string[];
  notes: AgainNote[];
}

/** What to know before pressing; `names` are what it is about, at its end. */
export interface AgainNote {
  text: string;
  names: string[];
}

const quoted = (name: string): string => `"${name}"`;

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

/** Whether anything is done that going on keeps. */
export const isAnythingDone = ({ done, agents }: AgainOffer): boolean => done.length > 0 || agents.length > 0;

/** The version a run goes on with unless another is chosen: the live one, else the one it had; null where none can. */
export const goesOnWith = ({ versions }: AgainOffer): AgainVersion | null => versions.find(({ goes_on }) => goes_on) ?? null;

/** Why the live version can't go on, where it can't. */
function inTheWayOf({ versions, done }: AgainOffer): string | null {
  const live = versions.find((version) => version.live && version.in_the_way);
  if (!live?.in_the_way) return null;
  const { why, step } = live.in_the_way;
  const rounds = done.find((part) => part.name === step)?.rounds ?? null;
  const cannot = `so the live ${versionName(live)} can't go on ${rounds === null ? "from here" : `after round ${formatCount(rounds)}`}.`;
  if (why === "asked_again") return `${quoted(step)} would have to be asked again, and a loop after it has begun, ${cannot}`;
  return `${quoted(step)} was ${why === "moved" ? "moved" : "changed"} since, ${cannot}`;
}

function introOf({ done, agents }: AgainOffer): string {
  if (done.some(({ rounds }) => rounds !== null) || agents.length > 0) return "This is done and won't run again:";
  return done.length === 1 ? "This step is done and won't run again:" : `These ${done.length} steps are done and won't run again:`;
}

const doneNames = ({ done, agents }: AgainOffer): string[] => [
  ...done.map(partName),
  ...agents.map(({ name, parts }) => `${listed(parts)} of ${quoted(name)}`),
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

function mayHaveWorked({ unsure }: AgainOffer): AgainNote[] {
  const lines = unsure.map(({ name, app, no_answer }) => {
    // "HTTP" is nobody to look at.
    const who = app === null || app === "HTTP" ? quoted(name) : app;
    return no_answer && app !== null
      ? `${who} ${who === app ? "didn't answer" : "got no answer"}, but it may have worked. Look there first.`
      : `${quoted(name)} may have worked before it failed. Look there first.`;
  });
  return [...new Set(lines)].map((text) => ({ text, names: [] }));
}

const twice = (parts: AgainPart[], is: string): AgainNote[] =>
  parts.map(({ name, parts: names }) => ({ text: `${quoted(name)} ${is}starts over. ${names.length === 1 ? "This runs" : "These run"} twice:`, names }));

function changedSince(names: string[], one: string, more: string): AgainNote[] {
  if (names.length === 0) return [];
  const text = names.length === 1 ? `was changed since. ${one}` : `were changed since. ${more}`;
  return [{ text: `${listed(names.map(quoted))} ${text}`, names: [] }];
}

/** What going on from where the run stopped does, with `version`. */
export function goingOnWords(offer: AgainOffer, version: AgainVersion): AgainWords {
  const { changed = [], added = [], gone = [], asked_again = [] } = version.goes_on ?? {};
  const inTheWay = inTheWayOf(offer);
  const anything = isAnythingDone(offer);
  const intro = anything ? introOf(offer) : "No step of it is done, so all of them run.";
  return {
    title: anything ? titleOf(offer, version) : "Run again?",
    message: inTheWay ?? intro,
    intro: inTheWay ? intro : null,
    done: doneNames(offer),
    notes: [
      ...mayHaveWorked(offer),
      ...twice(offer.called, "is a workflow and "),
      ...changedSince(changed, "It keeps its old result.", "They keep their old results."),
      ...(added.length > 0 ? [{ text: "New since then, runs now:", names: added }] : []),
      ...gone.map((name) => ({ text: `${quoted(name)} is no longer in the workflow.`, names: [] })),
      ...asked_again.map((name) => ({ text: `${quoted(name)} is asked again: a step after it was changed since.`, names: [] })),
      ...changedSince(version.variables, "The steps still to run use the new value.", "The steps still to run use the new values."),
      ...(version.cannot_start ? [{ text: version.cannot_start, names: [] }] : []),
    ],
  };
}

/** What starting over does, with `version`. */
export function startingOverWords(offer: AgainOffer, version: AgainVersion): AgainWords {
  const { done, agents } = offer;
  const counted = done.every(({ rounds }) => rounds === null) && agents.length === 0;
  const what = !counted ? "what is done" : done.length === 1 ? "the one that is done" : `the ${done.length} that are done`;
  const intro = `Every step runs again, including ${what}:`;
  const inTheWay = goesOnWith(offer) ? null : inTheWayOf(offer);
  return {
    title: "Run again from the beginning?",
    message: inTheWay ?? intro,
    intro: inTheWay ? intro : null,
    done: doneNames(offer),
    notes: [
      ...mayHaveWorked(offer),
      ...twice(offer.called, "is a workflow and "),
      ...changedSince(version.variables, "The new run uses the new value.", "The new run uses the new values."),
      ...(version.cannot_start ? [{ text: version.cannot_start, names: [] }] : []),
    ],
  };
}

const WHY_NOT: Partial<Record<NonNullable<AgainOffer["refusal"]>, string>> = {
  no_data: "This run can't be run again: its data wasn't stored.",
  cannot_tell: "This run can't be run again: what it did can't be told for certain.",
  environment_deleted: "This run can't be run again: its environment was deleted.",
  personal: "Only the person who started this run can run it again: it uses their own accounts.",
};

/** Why there is no button, in the one sentence shown in its place; null where that goes without saying. */
export const whyNotAgain = ({ refusal }: AgainOffer): string | null => (refusal ? (WHY_NOT[refusal] ?? null) : null);
