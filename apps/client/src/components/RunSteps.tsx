"use client";

import { Fragment, useMemo, useState, type ReactNode } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronRight, CircleDashed, CircleSlash, CircleX, User, X } from "lucide-react";
import type { RunDetail, RunStepInfo } from "@/api/client";
import { withheldSummary } from "@/lib/dryRun";
import { formatCount, formatDuration, timeAgo } from "@/lib/format";
import {
  endedTheRun,
  failedRounds,
  foldRounds,
  isCondition,
  isFailed,
  roundNumbered,
  roundsAround,
  roundsInOrder,
  roundsListed,
  roundsSaid,
  standingOf,
  tookMs,
  type Round,
  type RoundAt,
  type RunItem,
  type RunLoop,
  type RunNow,
  type Standing,
} from "@/lib/runRounds";
import { own } from "@/lib/own";
import { isActive } from "@/lib/runSoFar";
import { statusMeta } from "@/lib/runStatus";
import { useFoundRounds, useLoopRounds } from "@/lib/useLoopRounds";
import OpenEnvironmentsLink from "./OpenEnvironmentsLink";
import RefusedKeyNotice from "./RefusedKeyNotice";
import RunStepOutput from "./RunStepOutput";
import { waitingLabel } from "./RunWaitingNote";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { RetryLink } from "./ui/retry-link";

type MarkKind = "done" | "before" | "failed" | "past" | "cancelled" | "warned" | "withheld" | "running" | "waiting" | "idle";

const ICONS = {
  done: { Icon: Check, color: "var(--orchestr-success)" },
  // Done by the earlier run this one goes on from.
  before: { Icon: Check, color: "var(--orchestr-ink-subtle)" },
  failed: { Icon: X, color: "var(--orchestr-danger)" },
  // It failed, and the run went on.
  past: { Icon: CircleX, color: "var(--orchestr-ink-subtle)" },
  cancelled: { Icon: CircleSlash, color: "var(--orchestr-ink-subtle)" },
  warned: { Icon: AlertTriangle, color: "var(--orchestr-warning)" },
  withheld: { Icon: CircleDashed, color: "var(--orchestr-ink-subtle)" },
} as const;

// How a step, a round or a loop ended; a dot while it hasn't.
function Mark({ as }: { as: MarkKind }) {
  if (as in ICONS) {
    const { Icon, color } = ICONS[as as keyof typeof ICONS];
    return <Icon size={14} className="mt-0.5 shrink-0" style={{ color }} />;
  }
  const active = isActive(as);
  return (
    <span
      className={`mt-1.5 ml-0.5 mr-0.5 h-1.5 w-1.5 shrink-0 rounded-full ${active ? "animate-pulse" : ""}`}
      style={{ background: active ? statusMeta(as).color : "var(--orchestr-ink-faint)" }}
    />
  );
}

function markOf(step: RunStepInfo): MarkKind {
  if (step.withheld) return "withheld";
  if (step.status === "completed" || step.status === "success") return step.taken_over ? "before" : "done";
  if (step.cancelled) return "cancelled";
  if (step.cut_off || isFailed(step)) return step.continued ? "past" : "failed";
  return step.status === "running" || step.status === "waiting" ? step.status : "idle";
}

function markOfRound(round: Round, live: boolean): MarkKind {
  if (round.failed.length > 0) return endedTheRun(round) ? "failed" : "past";
  if (round.waiting) return "waiting";
  if (round.unfinished) return live ? "running" : "idle";
  if (round.cancelled) return "cancelled";
  if (round.warned) return "warned";
  if (round.withheld) return "withheld";
  return round.before ? "before" : "done";
}

/** In place of how long it took, on what the run took over; on a phone on a line of its own, so it cuts no name. */
function FromEarlier() {
  return (
    <span className="text-[11px] shrink-0 max-sm:order-1 max-sm:basis-full" style={{ color: "var(--orchestr-ink-subtle)" }}>
      from the earlier run
    </span>
  );
}

// Only what ended the run is red.
const failureColor = (endedIt: boolean): string => (endedIt ? "var(--orchestr-danger)" : "var(--orchestr-ink-muted)");

function stepDuration(step: RunStepInfo): string | null {
  if (!step.started_at || !step.finished_at) return null;
  const ms = new Date(step.finished_at).getTime() - new Date(step.started_at).getTime();
  return Number.isFinite(ms) && ms >= 0 ? formatDuration(ms) : null;
}

/** Why a step failed, with what puts it right: its owner's new key, a button where this `stoppedRun`, or whoever sets the environment's accounts. */
function Reason({ step, inEnvironment, stoppedRun }: { step: RunStepInfo; inEnvironment: boolean; stoppedRun: boolean }) {
  if (step.refused_key) return <RefusedKeyNotice refused={step.refused_key} asButton={stoppedRun} />;
  return (
    <>
      {step.error}
      {inEnvironment && step.fix === "key" && <OpenEnvironmentsLink className="block w-fit mt-1" />}
    </>
  );
}

function StepRow({ step, runId, inEnvironment }: { step: RunStepInfo; runId: string; inEnvironment: boolean }) {
  const [open, setOpen] = useState(false);
  const mark = markOf(step);
  const failure = failureColor(mark !== "past" && mark !== "cancelled");
  const withheld = step.withheld ?? null;
  const duration = stepDuration(step);
  const name = isCondition(step) ? "Condition" : step.name || step.node_id;
  const outputLabel = `Output of ${name}`;

  return (
    <li className="flex items-start gap-2.5 py-2">
      <Mark as={mark} />
      <div className="min-w-0 flex-1">
        <div className={`flex items-baseline gap-x-2 ${step.taken_over ? "max-sm:flex-wrap" : ""}`}>
          <span
            className={`text-[13px] truncate ${step.taken_over ? "max-sm:flex-1" : ""}`}
            title={name}
            style={{ color: mark === "past" || mark === "cancelled" || mark === "failed" ? failure : "var(--orchestr-ink)" }}
          >
            {name}
          </span>
          {step.taken_over && <FromEarlier />}
          {duration && !step.taken_over && (
            <span className="text-[11px] shrink-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {duration}
            </span>
          )}
          {step.has_output && !withheld && (
            <Button
              variant="ghost"
              size="xs"
              className="ml-auto -my-1"
              aria-expanded={open}
              aria-label={outputLabel}
              onClick={() => setOpen(!open)}
            >
              Output
              {open ? <ChevronDown /> : <ChevronRight />}
            </Button>
          )}
        </div>
        {step.waiting && (
          <p className="text-[12px] m-0 mt-1" style={{ color: "var(--orchestr-warning)" }} data-testid="run-step-waiting">
            {waitingLabel(step.waiting)}
          </p>
        )}
        {step.decided_by && (
          <p
            className="text-[11px] m-0 mt-1 flex items-center gap-1"
            style={{ color: "var(--orchestr-ink-subtle)" }}
            data-testid="run-step-decider"
          >
            <User size={11} className="shrink-0" />
            Resolved by {step.decided_by.name || step.decided_by.email || "a teammate"}
            {step.decided_at ? ` · ${timeAgo(step.decided_at)}` : ""}
          </p>
        )}
        {mark === "past" && !step.cut_off && (
          <p className="text-[12px] m-0 mt-1" style={{ color: failure }}>
            Failed, and the run went on.
          </p>
        )}
        {step.error && (
          <div className="text-[12px] mt-1 break-words" style={{ color: failure }}>
            {step.cancelled ? (
              "Cancelled"
            ) : (
              <Reason step={step} inEnvironment={inEnvironment} stoppedRun={mark === "failed" && roundsAround(step).length === 0} />
            )}
          </div>
        )}
        {withheld && (
          <p
            className="text-[12px] m-0 mt-1 break-words"
            style={{ color: "var(--orchestr-ink-muted)" }}
            data-testid="run-step-withheld"
          >
            {withheldSummary(withheld)}
          </p>
        )}
        {/* Non-fatal honesty notes: the step ran, but the rail ignored an input or
            a `{{ref}}` resolved to nothing. Amber, not error-red — a dropped input
            made visible. Null/empty → nothing renders. */}
        {step.warnings && step.warnings.length > 0 && (
          <div
            className="mt-1.5 rounded-lg px-2.5 py-1.5 flex items-start gap-1.5"
            style={{ background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" }}
            data-testid="run-step-warnings"
          >
            <AlertTriangle size={13} className="shrink-0 mt-[2px]" />
            <div className="min-w-0">
              {step.warnings.map((w, i) => (
                <p key={i} className={`text-[11px] leading-snug break-words m-0 ${i > 0 ? "mt-0.5" : ""}`}>
                  {w}
                </p>
              ))}
            </div>
          </div>
        )}
        {open && <RunStepOutput runId={runId} stepKey={step.step_key} label={outputLabel} />}
      </div>
    </li>
  );
}

/** What every row of one opened run needs of it. */
interface OpenedRun extends RunNow {
  id: string;
  /** Whether it ran in an environment, as the accounts set there. */
  inEnvironment: boolean;
  /** Its loops' names, by id. */
  names: Readonly<Record<string, string>>;
}

/** An opened run's step log, each loop one row that holds its rounds. */
export function RunSteps({ detail, runId }: { detail: RunDetail; runId: string }) {
  const items = useMemo(() => foldRounds(detail.steps), [detail.steps]);
  const run = {
    id: runId,
    inEnvironment: Boolean(detail.environment),
    names: detail.loop_names ?? {},
    live: isActive(detail.status),
    busy: detail.steps.some((step) => !step.finished_at),
    ended: new Set(detail.loops_ended),
  };
  return <Items items={items} run={run} />;
}

function Items({ items, run, className = "" }: { items: RunItem[]; run: OpenedRun; className?: string }) {
  return (
    <ul className={`list-none m-0 p-0 divide-y divide-white/5 ${className}`}>
      {items.map((item) =>
        item.kind === "step" ? (
          <StepRow key={item.step.step_key} step={item.step} runId={run.id} inEnvironment={run.inEnvironment} />
        ) : (
          <LoopRow key={item.key} loop={item} run={run} />
        ),
      )}
    </ul>
  );
}

// A row that opens onto what it holds.
function FoldedRow({ mark, name, open, onToggle, children }: { mark: MarkKind; name: string; open: boolean; onToggle: () => void; children: ReactNode }) {
  const failed = mark === "failed" || mark === "past";
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="w-full flex items-start gap-2.5 p-0 bg-transparent border-none rounded cursor-pointer text-left"
    >
      <Mark as={mark} />
      <span className="min-w-0 flex-1 flex flex-wrap items-baseline gap-x-2">
        <span
          className="text-[13px] min-w-0 truncate"
          title={name}
          style={{ color: failed ? failureColor(mark === "failed") : "var(--orchestr-ink)" }}
        >
          {name}
          {failed && <span className="sr-only">, failed</span>}
        </span>
        {children}
      </span>
      {open ? (
        <ChevronDown size={14} className="mt-0.5 shrink-0" style={{ color: "var(--orchestr-ink-subtle)" }} />
      ) : (
        <ChevronRight size={14} className="mt-0.5 shrink-0" style={{ color: "var(--orchestr-ink-subtle)" }} />
      )}
    </button>
  );
}

function Aside({ children, small = false }: { children: ReactNode; small?: boolean }) {
  return (
    <span
      className={`${small ? "text-[11px]" : "text-[12px]"} min-w-0 truncate`}
      style={{ color: small ? "var(--orchestr-ink-subtle)" : "var(--orchestr-ink-muted)" }}
    >
      {children}
    </span>
  );
}

const NO_ROUNDS: readonly number[] = [];

function LoopRow({ loop, run }: { loop: RunLoop; run: OpenedRun }) {
  const [open, setOpen] = useState(false);
  const { total = null } = useLoopRounds(run.id, loop.key, NO_ROUNDS);
  const failed = useMemo(() => failedRounds(loop), [loop]);
  const ended = endedTheRun(loop);
  const standing = standingOf(loop, total, run);
  const took = standing === "through" || standing === "cut" ? tookMs(loop) : null;

  return (
    <li className="py-2">
      <FoldedRow mark={markOfLoop(loop, standing)} name={own(run.names, loop.id) ?? loop.id} open={open} onToggle={() => setOpen(!open)}>
        <Aside>{roundsSaid(loop, total, standing)}</Aside>
        {/* The one that ended the run is what the row's own red says. */}
        {failed > (ended ? 1 : 0) && (
          <span className="text-[12px]" style={{ color: failureColor(ended) }}>
            {`${formatCount(failed)} failed`}
          </span>
        )}
        {took !== null && (loop.before ? <FromEarlier /> : <Aside small>{formatDuration(took)}</Aside>)}
      </FoldedRow>
      {open && <Rounds loop={loop} run={run} total={total} listed={roundsListed(loop, total, standing)} />}
    </li>
  );
}

function markOfLoop(loop: RunLoop, standing: Standing): MarkKind {
  if (endedTheRun(loop)) return "failed";
  if (standing === "going") return loop.waiting ? "waiting" : "running";
  if (loop.cancelled) return "cancelled";
  if (standing !== "through") return "idle";
  if (loop.withheld) return "withheld";
  return loop.before ? "before" : "done";
}

/** Rounds shown at first, and those a press adds; a loop with more has a field to find one. */
const ROUNDS = 50;

function Rounds({ loop, run, total, listed }: { loop: RunLoop; run: OpenedRun; total: number | null; listed: number }) {
  const [text, setText] = useState("");
  const [count, setCount] = useState(ROUNDS);
  const sought = text.trim();
  const search = useFoundRounds(run.id, loop.key, total === null ? "" : sought);
  const all = useMemo(() => roundsInOrder(loop, listed), [loop, listed]);

  const named = sought ? roundNumbered(sought) : null;
  const found = [...(named === null ? [] : [named]), ...(search.rounds ?? []).filter((round) => round !== named)];
  const rounds = sought ? found.filter((round) => round < listed) : all;
  const shown = rounds.slice(0, count);
  const { words } = useLoopRounds(run.id, loop.key, shown);
  const looking = sought !== "" && total !== null && search.rounds === null;

  return (
    <div className="ml-[6.5px] pl-[17px] mt-2 border-l" style={{ borderColor: "var(--orchestr-line)" }}>
      {listed > ROUNDS && (
        <Input
          aria-label="Find a round"
          placeholder={total === null ? "Round number" : "Round number or text"}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setCount(ROUNDS);
          }}
          className="h-8 max-w-[240px] mb-1"
        />
      )}
      {shown.length > 0 && (
        <ul className="list-none m-0 p-0">
          {shown.map((round) => (
            <RoundRow key={round} round={round} word={words.get(round) ?? null} loop={loop} run={run} />
          ))}
        </ul>
      )}
      {looking && search.failed && (
        <p role="alert" className="text-[12px] m-0 py-1" style={{ color: "var(--orchestr-ink-muted)" }}>
          {"The rounds couldn't be searched. "}
          <RetryLink retrying={false} onRetry={search.retry} className="text-[12px]" />
        </p>
      )}
      <p role="status" className="text-[12px] m-0 py-1 empty:hidden" style={{ color: "var(--orchestr-ink-muted)" }}>
        {looking && !search.failed ? "Looking…" : sought && !looking && rounds.length === 0 ? noneFound(sought, named, listed) : ""}
      </p>
      {rounds.length > shown.length && (
        <div className="flex items-center gap-2.5 pt-1.5">
          <Button variant="secondary" size="xs" onClick={() => setCount(count + ROUNDS)}>
            {`Show ${Math.min(ROUNDS, rounds.length - shown.length)} more`}
          </Button>
          <Aside>{`${formatCount(shown.length)} of ${formatCount(rounds.length)}`}</Aside>
        </div>
      )}
    </div>
  );
}

function noneFound(sought: string, named: number | null, listed: number): string {
  return named === null ? `No round with "${sought}".` : `No round ${formatCount(named + 1)}. The last one is round ${formatCount(listed)}.`;
}

function RoundRow({ round, word, loop, run }: { round: number; word: string | null; loop: RunLoop; run: OpenedRun }) {
  const [open, setOpen] = useState(false);
  const one = loop.rounds.get(round);
  const name = `Round ${formatCount(round + 1)}`;
  if (!one) {
    return (
      <li className="py-1.5 flex items-start gap-2.5">
        <Mark as="idle" />
        <span className="min-w-0 flex-1 flex flex-wrap items-baseline gap-x-2">
          <span className="text-[13px]" style={{ color: "var(--orchestr-ink-muted)" }}>
            {name}
          </span>
          {word && <Aside>{word}</Aside>}
          <Aside small>no step ran</Aside>
        </span>
      </li>
    );
  }
  const took = tookMs(one);
  return (
    <li className="py-1.5">
      <FoldedRow mark={markOfRound(one, run.live)} name={name} open={open} onToggle={() => setOpen(!open)}>
        {word && <Aside>{word}</Aside>}
        {one.before && <FromEarlier />}
        {took !== null && !one.before && (
          <span className="hidden sm:inline">
            <Aside small>{formatDuration(took)}</Aside>
          </span>
        )}
      </FoldedRow>
      {open ? (
        <Items items={one.items} run={run} className="pl-6 pt-1" />
      ) : (
        one.failed.length > 0 && <Failures failed={one.failed} within={loop.key} />
      )}
    </li>
  );
}

/** Reasons a closed round gives before it only counts the others. */
const REASONS = 2;

function Failures({ failed, within }: { failed: RunStepInfo[]; within: string }) {
  const more = failed.length - REASONS;
  return (
    <div className="pl-6 text-[12px]" style={{ color: failureColor(failed.some((step) => !step.continued)) }}>
      {failed.slice(0, REASONS).map((step) => (
        <p key={step.step_key} className="m-0 mt-0.5 break-words">
          {`${whereIn(step, within)}: ${step.error || "It failed without a reason."}`}
        </p>
      ))}
      {more > 0 && <p className="m-0 mt-0.5">{`And ${formatCount(more)} more ${more === 1 ? "step" : "steps"} that failed.`}</p>}
    </div>
  );
}

/** A failed step's name, with the rounds it ran in inside the round of the loop `within`. */
function whereIn(step: RunStepInfo, within: string): string {
  const around = roundsAround(step);
  const inside = around.slice(around.findIndex((at) => at.key === within) + 1);
  return [step.name || step.node_id, ...inside.map((at) => `round ${formatCount(at.round + 1)}`)].join(", ");
}

/** Above the step log: the step whose failure in a round ended the run, which round that was, and why. */
export function StoppedByARound({ step, runId, inEnvironment }: { step: RunStepInfo; runId: string; inEnvironment: boolean }) {
  return (
    <div className="text-[12px] mt-2 break-words" style={{ color: "var(--orchestr-danger)" }} data-testid="run-stopped-by">
      <strong className="font-semibold">
        {`${step.name || step.node_id} failed in `}
        {roundsAround(step).map((at, i) => (
          <Fragment key={at.key}>
            {i > 0 && ", and there in "}
            <RoundSaid at={at} runId={runId} />
          </Fragment>
        ))}
        .
      </strong>{" "}
      <Reason step={step} inEnvironment={inEnvironment} stoppedRun />
    </div>
  );
}

function RoundSaid({ at, runId }: { at: RoundAt; runId: string }) {
  const shown = useMemo(() => [at.round], [at.round]);
  const word = useLoopRounds(runId, at.key, shown).words.get(at.round);
  return <>{`round ${formatCount(at.round + 1)}${word ? `, ${word}` : ""}`}</>;
}
