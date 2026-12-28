import type { RunStepInfo } from "@/api/client";
import { formatCount } from "@/lib/format";
import { own } from "@/lib/own";

/** What is said of a round, or of a whole loop, from the steps that ran in it. */
interface Held {
  /** The steps that failed, in the order they ran. */
  failed: RunStepInfo[];
  /** The first step that waits for someone or something. */
  waiting: RunStepInfo | null;
  warned: boolean;
  /** Whether a dry run left a step in it undone. */
  withheld: boolean;
  /** Whether a step in it is still at work. */
  unfinished: boolean;
  /** Whether a cancel stopped a step in it. */
  cancelled: boolean;
  /** Whether all of it was done by the earlier run this one goes on from. */
  before: boolean;
  started: number | null;
  finished: number | null;
}

/** One round of a loop in which a step ran; `round` counts from 0. */
export interface Round extends Held {
  round: number;
  items: RunItem[];
}

/** A loop of a run, with the rounds in which a step ran. */
export interface RunLoop extends Held {
  kind: "loop";
  /** The loop's own key in the run: a round's steps have theirs under it. */
  key: string;
  id: string;
  rounds: Map<number, Round>;
  /** How many rounds began, as far as their steps tell. */
  begun: number;
}

/** What stands in a run's step log: a step, or a loop with all its rounds. */
export type RunItem = { kind: "step"; step: RunStepInfo } | RunLoop;

/** Where a round's steps ran: in which loop, and in which round of it. */
export interface RoundAt {
  key: string;
  id: string;
  round: number;
}

/** What of a run tells how its loops stand. */
export interface RunNow {
  live: boolean;
  /** Whether a step anywhere in it is unfinished. */
  busy: boolean;
  /** The loops the service knows to be through, by key. */
  ended: ReadonlySet<string>;
}

/** How a loop stands; `unsure` where its next round could begin or none is left, and nobody can tell. */
export type Standing = "going" | "through" | "cut" | "unsure";

/** Whether the step failed by itself, rather than being stopped by a cancel or cut off by a restart, whose status is `error` too. */
export const isFailed = ({ status, cancelled, cut_off }: Pick<RunStepInfo, "status" | "cancelled" | "cut_off">): boolean =>
  (status === "failed" || status === "error" || status === "crashed") && !cancelled && !cut_off;

const heldNothing = (): Held => ({
  failed: [],
  waiting: null,
  warned: false,
  withheld: false,
  unfinished: false,
  cancelled: false,
  before: true,
  started: null,
  finished: null,
});

type StepAt = Pick<RunStepInfo, "step_key" | "node_id">;

/** Whether this is what a loop that repeats asked after a round, kept where a value it reads wasn't there. */
export const isCondition = ({ step_key }: Pick<RunStepInfo, "step_key">): boolean => /#\d+:condition$/.test(step_key);

function pathOf(step: StepAt): string {
  const { step_key, node_id } = step;
  if (isCondition(step)) return step_key.replace(/:condition$/, "/");
  return step_key.endsWith(node_id) ? step_key.slice(0, -node_id.length) : step_key.slice(0, step_key.lastIndexOf("/") + 1);
}

/** The rounds a step ran in, outermost first. */
export function roundsAround(step: StepAt): RoundAt[] {
  const around: RoundAt[] = [];
  let before = "";
  for (const part of pathOf(step).split("/").slice(0, -1)) {
    const [, id, round] = /^(.+)#(\d+)$/.exec(part) ?? [];
    if (id && round) around.push({ key: `${before}${id}`, id, round: Number(round) });
    before += `${part}/`;
  }
  return around;
}

/** A run's steps in the order they began, each loop once, where its first step stands. */
export function foldRounds(steps: readonly RunStepInfo[]): RunItem[] {
  const top: RunItem[] = [];
  const loops = new Map<string, RunLoop>();
  for (const step of steps) {
    let into = top;
    for (const { key, id, round } of roundsAround(step)) {
      let loop = loops.get(key);
      if (!loop) {
        loop = { kind: "loop", key, id, rounds: new Map(), begun: 0, ...heldNothing() };
        loops.set(key, loop);
        into.push(loop);
      }
      let one = loop.rounds.get(round);
      if (!one) {
        one = { round, items: [], ...heldNothing() };
        loop.rounds.set(round, one);
        loop.begun = Math.max(loop.begun, round + 1);
      }
      note(loop, step);
      note(one, step);
      into = one.items;
    }
    into.push({ kind: "step", step });
  }
  return top;
}

function note(held: Held, step: RunStepInfo): void {
  const [started, finished] = [timeOf(step.started_at), timeOf(step.finished_at)];
  if (isFailed(step)) held.failed.push(step);
  if (step.waiting) held.waiting ??= step;
  if (step.warnings?.length) held.warned = true;
  if (step.withheld) held.withheld = true;
  if (finished === null) held.unfinished = true;
  if (step.cancelled) held.cancelled = true;
  if (!step.taken_over) held.before = false;
  if (started !== null) held.started = Math.min(held.started ?? started, started);
  if (finished !== null) held.finished = Math.max(held.finished ?? finished, finished);
}

function timeOf(at: string | null | undefined): number | null {
  const time = at ? new Date(at).getTime() : NaN;
  return Number.isFinite(time) ? time : null;
}

/** How long a finished round or loop took, in milliseconds. */
export const tookMs = ({ started, finished, unfinished }: Held): number | null =>
  unfinished || started === null || finished === null ? null : Math.max(0, finished - started);

/** Whether a failure in it ended the run, rather than being gone past. */
export const endedTheRun = ({ failed }: Held): boolean => failed.some((step) => !step.continued);

/** How the loop stands; `total` is null where nobody knows how many rounds it has. A round in which no step ran leaves nothing to tell it by. */
export function standingOf(loop: RunLoop, total: number | null, { live, busy, ended }: RunNow): Standing {
  if (ended.has(loop.key)) return "through";
  if (endedTheRun(loop) || !live) return "cut";
  if (loop.unfinished) return "going";
  if (total !== null && loop.begun >= total) return "through";
  // With nothing at work in it, a run that goes on is between two steps.
  return busy ? "unsure" : "going";
}

/** How many rounds the loop's list shows: those that began, and once it is through, also the ones no step ran in. */
export const roundsListed = (loop: RunLoop, total: number | null, standing: Standing): number =>
  standing === "through" ? Math.max(total ?? 0, loop.begun) : loop.begun;

/** How far the loop is, or came, in words. */
export function roundsSaid(loop: RunLoop, total: number | null, standing: Standing): string {
  const at = `round ${formatCount(loop.begun)}${total === null ? "" : ` of ${formatCount(total)}`}`;
  if (standing === "going") return at;
  // Only a step that failed, was cancelled or never ended proves that it stopped there; else no step may have been due in the rounds left.
  if (standing === "cut" && (loop.unfinished || loop.cancelled || endedTheRun(loop))) return `stopped at ${at}`;
  if (standing === "cut" && total !== null) return `${formatCount(loop.begun)} of ${formatCount(total)} rounds ran`;
  const count = roundsListed(loop, total, standing);
  return `${count === 1 ? "1 round" : `${formatCount(count)} rounds`}${standing === "unsure" ? " so far" : ""}`;
}

/** The loop's first `listed` rounds as they are listed: those that failed, wait or have a warning first, then the others. */
export function roundsInOrder(loop: RunLoop, listed: number): number[] {
  const [failed, waiting, warned, others]: number[][] = [[], [], [], []];
  for (let round = 0; round < listed; round++) {
    const one = loop.rounds.get(round);
    (one?.failed.length ? failed : one?.waiting ? waiting : one?.warned ? warned : others).push(round);
  }
  return [...failed, ...waiting, ...warned, ...others];
}

/** The round a person's `text` names by its number, counted from 0; null when it names none. */
export function roundNumbered(text: string): number | null {
  const digits = text.trim().replace(/^round\s+/i, "").replace(/[,.\s]/g, "");
  return /^[1-9]\d{0,8}$/.test(digits) ? Number(digits) - 1 : null;
}

export const failedRounds = (loop: RunLoop): number => [...loop.rounds.values()].filter((round) => round.failed.length > 0).length;

/** The rounds of a run's loops that failed, in words, such as `1 round of "Each order" failed`; null where none did. */
export function roundsThatFailed(steps: readonly RunStepInfo[], names: Record<string, string> = {}): string | null {
  const said = foldRounds(steps).flatMap((item) => {
    const failed = item.kind === "loop" ? failedRounds(item) : 0;
    return item.kind === "loop" && failed > 0 ? [`${formatCount(failed)} ${failed === 1 ? "round" : "rounds"} of "${own(names, item.id) || item.id}"`] : [];
  });
  return said.length > 0 ? `${new Intl.ListFormat("en").format(said)} failed` : null;
}

/** The step in a loop whose failure ended the run, which then carries the same error. */
export function endedInARound(steps: readonly RunStepInfo[], error: string | null | undefined): RunStepInfo | null {
  if (!error) return null;
  return steps.findLast((step) => isFailed(step) && !step.continued && step.error === error && roundsAround(step).length > 0) ?? null;
}
