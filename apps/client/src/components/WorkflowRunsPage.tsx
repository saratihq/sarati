"use client";

import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  CircleSlash,
  CircleX,
  CornerDownRight,
  CornerUpLeft,
  User,
  X,
} from "lucide-react";
import * as api from "@/api/client";
import type { AgainOffer, ListedRun, RunDetail, RunStepInfo } from "@/api/client";
import { DRY_RUN_EXPLAINED, withheldSummary } from "@/lib/dryRun";
import { formatDuration, timeAgo } from "@/lib/format";
import { isActive } from "@/lib/runSoFar";
import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { useAuth } from "@/store/useAuth";
import { mayEditWorkflows, useOrgs, useWorkspace } from "@/store/useOrgs";
import CancelRunDialog from "./CancelRunDialog";
import { AgainUnknown, RunAgainButton, RunAgainLinks, WhyNotAgain } from "./RunAgain";
import RunStepOutput from "./RunStepOutput";
import RunWaitingNote, { waitingLabel } from "./RunWaitingNote";
import { SaratiLoader } from "./SaratiLogo";
import { Button } from "./ui/button";
import { ChipGroup, type Chip } from "./ui/chip-group";
import { RetryRegion } from "./ui/retry-region";
import { useWorkflowContext } from "./WorkflowDetail";
import WorkflowFailureEmails from "./WorkflowFailureEmails";

const LIST_POLL_MS = 3000;
/** How often an ended run is asked for again while a step of it still closes: a cancelled one's wait takes up to ten seconds. */
const CLOSING_POLLS = 20;

const offerOf = (id: string): Promise<AgainOffer | "unknown"> => api.getRunAgainOffer(id).catch(() => "unknown" as const);

// Status presentation — one source for the dot, label, and text color.
const STATUS_META: Record<api.RunStatus, { label: string; color: string }> = {
  completed: { label: "Completed", color: "var(--orchestr-success)" },
  error: { label: "Failed", color: "var(--orchestr-danger)" },
  cancelled: { label: "Cancelled", color: "var(--orchestr-ink-muted)" },
  running: { label: "Running", color: "var(--orchestr-ai-bright)" },
  waiting: { label: "Waiting", color: "var(--orchestr-warning)" },
};

// A dry run sent nothing, so it never borrows the word or the green of a run that did.
function statusMeta(status: string, dry = false) {
  const meta = (STATUS_META as Record<string, { label: string; color: string }>)[status] ?? {
    label: status,
    color: "var(--orchestr-ink-muted)",
  };
  if (!dry) return meta;
  if (status === "completed") return { label: "Dry run", color: "var(--orchestr-ink-muted)" };
  if (status === "error") return { label: "Dry run failed", color: meta.color };
  return meta;
}

function StatusDot({ status, dry = false }: { status: string; dry?: boolean }) {
  const meta = statusMeta(status, dry);
  return (
    <span className="flex items-center gap-1.5 min-w-0" title={dry ? DRY_RUN_EXPLAINED : undefined}>
      <span
        className={`w-1.5 h-1.5 rounded-full shrink-0 ${isActive(status) ? "animate-pulse" : ""}`}
        style={{ background: meta.color }}
      />
      <span className="text-[12px] font-medium" style={{ color: meta.color }}>
        {meta.label}
      </span>
    </span>
  );
}

function stepDuration(step: RunStepInfo): string | null {
  if (!step.started_at || !step.finished_at) return null;
  const ms = new Date(step.finished_at).getTime() - new Date(step.started_at).getTime();
  return Number.isFinite(ms) && ms >= 0 ? formatDuration(ms) : null;
}

function StepRow({ step, runId }: { step: RunStepInfo; runId: string }) {
  const [open, setOpen] = useState(false);
  const cancelled = step.cancelled === true;
  const failed = step.status === "failed" || step.status === "error" || step.status === "crashed";
  const wentOn = failed && step.continued === true;
  // Only a step that ended its run is red.
  const quiet = cancelled || wentOn ? "var(--orchestr-ink-muted)" : null;
  const withheld = step.withheld ?? null;
  const succeeded = !withheld && (step.status === "completed" || step.status === "success");
  const duration = stepDuration(step);
  const name = step.name || step.node_id;
  const outputLabel = `Output of ${name}`;

  return (
    <li className="flex items-start gap-2.5 py-2">
      {withheld ? (
        <CircleDashed size={14} className="mt-0.5 shrink-0" style={{ color: "var(--orchestr-ink-subtle)" }} />
      ) : succeeded ? (
        <Check
          size={14}
          className="mt-0.5 shrink-0"
          style={{ color: step.taken_over ? "var(--orchestr-ink-subtle)" : "var(--orchestr-success)" }}
        />
      ) : cancelled ? (
        <CircleSlash size={14} className="mt-0.5 shrink-0" style={{ color: "var(--orchestr-ink-subtle)" }} />
      ) : wentOn ? (
        <CircleX size={14} className="mt-0.5 shrink-0" style={{ color: "var(--orchestr-ink-subtle)" }} />
      ) : failed ? (
        <X size={14} className="mt-0.5 shrink-0" style={{ color: "var(--orchestr-danger)" }} />
      ) : (
        <span
          className={`mt-1.5 ml-0.5 mr-0.5 h-1.5 w-1.5 shrink-0 rounded-full ${
            isActive(step.status) ? "animate-pulse" : ""
          }`}
          style={{ background: isActive(step.status) ? statusMeta(step.status).color : "var(--orchestr-ink-faint)" }}
        />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span
            className="text-[13px] truncate"
            title={name}
            style={{ color: quiet ?? (failed ? "var(--orchestr-danger)" : "var(--orchestr-ink)") }}
          >
            {name}
          </span>
          {(duration || step.taken_over) && (
            <span className="text-[11px] shrink-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {step.taken_over ? "from the earlier run" : duration}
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
        {wentOn && !step.cut_off && (
          <p className="text-[12px] m-0 mt-1" style={{ color: "var(--orchestr-ink-muted)" }}>
            Failed, and the run went on.
          </p>
        )}
        {step.error && (
          <p className="text-[12px] m-0 mt-1 break-words" style={{ color: quiet ?? "var(--orchestr-danger)" }}>
            {cancelled ? "Cancelled" : step.error}
          </p>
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

/**
 * Both ends of a sub-workflow call. A nested run lives under the workflow that ran, so
 * this is the only path between them — without it "why did that step fail?" has nowhere to go.
 */
function SubWorkflowLinks({ detail }: { detail: RunDetail }) {
  const calls = detail.calls ?? [];
  const calledBy = detail.called_by ?? null;
  if (!calledBy && calls.length === 0) return null;

  const linkStyle = { color: "var(--orchestr-accent)" };
  return (
    <div className="mt-2 space-y-1" data-testid="sub-workflow-links">
      {calledBy && (
        <p className="text-[11px] m-0 inline-flex items-center gap-1" style={{ color: "var(--orchestr-ink-subtle)" }}>
          <CornerUpLeft size={11} />
          Run by{" "}
          {calledBy.workflow_id ? (
            <Link href={`/workflows/${calledBy.workflow_id}/runs?run=${encodeURIComponent(calledBy.run_id)}`} style={linkStyle}>
              {calledBy.workflow_name ?? "another workflow"}
            </Link>
          ) : (
            (calledBy.workflow_name ?? "another workflow")
          )}
          {calledBy.step_key ? ` · step "${calledBy.step_name ?? calledBy.step_key}"` : ""}
        </p>
      )}
      {calls.map((call) => (
        <p
          key={call.run_id}
          className="text-[11px] m-0 flex items-center gap-1"
          style={{ color: "var(--orchestr-ink-subtle)" }}
        >
          <CornerDownRight size={11} className="shrink-0" />
          {call.step_key ? `"${call.step_name ?? call.step_key}" ran ` : "Ran "}
          {call.workflow_id ? (
            <Link href={`/workflows/${call.workflow_id}/runs?run=${encodeURIComponent(call.run_id)}`} style={linkStyle}>
              {call.workflow_name ?? "a workflow"}
            </Link>
          ) : (
            (call.workflow_name ?? "a workflow")
          )}
          <span style={{ color: call.status === "error" ? "var(--orchestr-danger)" : undefined }}>
            · {statusMeta(call.status).label}
          </span>
        </p>
      ))}
    </div>
  );
}

// The expanded panel under a clicked run — its step log.
function RunDetailPanel({
  runId,
  detail,
  error,
  notAgain,
  onOpenRun,
}: {
  runId: string;
  detail: RunDetail | null;
  error: string | null;
  /** Why the run can't be run again, where that has to be said. */
  notAgain: ReactNode;
  /** Opens a run of this page; false for one it doesn't hold. */
  onOpenRun: (runId: string) => boolean;
}) {
  if (error) {
    return (
      <div
        className="mx-3.5 mb-3 py-2 px-3 rounded-lg text-[11px]"
        style={{ background: "var(--orchestr-danger-tint)", color: "var(--orchestr-danger)" }}
      >
        {error}
      </div>
    );
  }
  if (!detail) {
    return (
      <div className="flex items-center justify-center py-4">
        <SaratiLoader size={22} />
      </div>
    );
  }
  return (
    <div className="px-3.5 pb-3">
      <div className="pt-1 border-t" style={{ borderColor: "var(--orchestr-line)" }}>
        {detail.dry_run && (
          <p className="text-[12px] m-0 mt-2" style={{ color: "var(--orchestr-ink-muted)" }}>
            A dry run. {DRY_RUN_EXPLAINED}
          </p>
        )}
        <RunAgainLinks detail={detail} onOpen={onOpenRun} />
        {notAgain}
        {detail.waiting && (
          <p className="text-[12px] m-0 mt-2" style={{ color: "var(--orchestr-ink-muted)" }} data-testid="run-waiting">
            {`${waitingLabel(detail.waiting)}.`} <RunWaitingNote waiting={detail.waiting} />
          </p>
        )}
        {/* The run error usually copies the failing step's — only render it when it adds something. */}
        {detail.error && !detail.steps.some((s) => s.error === detail.error && !s.continued) && (
          <div
            className="mt-2 py-2 px-3 rounded-lg text-[12px] break-words"
            style={{ background: "var(--orchestr-danger-tint)", color: "var(--orchestr-danger)" }}
          >
            {detail.error}
          </div>
        )}
        {detail.steps.length === 0 ? (
          <p className="text-[12px] m-0 mt-2" style={{ color: "var(--orchestr-ink-muted)" }}>
            No step log for this run.
          </p>
        ) : (
          <ul className="list-none m-0 p-0 divide-y divide-white/5">
            {detail.steps.map((step) => (
              <StepRow key={step.step_key} step={step} runId={runId} />
            ))}
          </ul>
        )}
        {detail.unattributed_decision && (
          <p
            className="text-[11px] m-0 mt-2 flex items-center gap-1"
            style={{ color: "var(--orchestr-ink-subtle)" }}
            data-testid="run-decider"
          >
            <User size={11} className="shrink-0" />
            Resolved by{" "}
            {detail.unattributed_decision.decided_by?.name || detail.unattributed_decision.decided_by?.email || "a teammate"}
            {detail.unattributed_decision.decided_at ? ` · ${timeAgo(detail.unattributed_decision.decided_at)}` : ""}
          </p>
        )}
        <SubWorkflowLinks detail={detail} />
        <p className="text-[10px] m-0 mt-2 break-all" style={{ color: "var(--orchestr-ink-subtle)" }}>
          Run ID: {runId}
        </p>
      </div>
    </div>
  );
}

// Only a person's own run names them: a trigger's belongs to whoever set it up, who may have been asleep.
const STARTED_BY_A_PERSON: ReadonlySet<string | null> = new Set(["manual", "api", "mcp", "review_test"]);

/** "Ada", "Ada’s key Nightly" or "your assistant Grok Build"; null for a run you started yourself. */
function whoStarted(run: ListedRun, userId: string | null): string | null {
  const by = run.started_by;
  // Whoever ran it again, whatever started the run before it.
  if (by?.kind === "person" && by.id) return by.id === userId ? null : by.name || by.email || "a teammate";
  if (userId === null || !STARTED_BY_A_PERSON.has(run.source)) return null;
  const yours = run.triggered_by.id === userId;
  const person = run.triggered_by.name || run.triggered_by.email || "a teammate";
  if (!by || by.kind === "person") return yours ? null : person;
  const what = by.kind === "agent" ? "assistant" : "key";
  return [yours ? "your" : `${person}’s`, what, by.name].filter(Boolean).join(" ");
}

/** What names a run to the API for this person: the short `run_id` only finds their own. */
const handleOf = (run: ListedRun, userId: string | null): string =>
  run.triggered_by.id === userId ? run.run_id : run.id;

/** The list's columns, from 768 px on; below that a run is two lines, with its error under them. */
const COLUMNS = "md:grid-cols-[110px_minmax(90px,1fr)_90px_60px_90px_80px_minmax(0,2fr)_20px]";

// One run of the list; open, with its step log under it.
function RunRow({
  run,
  handle,
  startedBy,
  isOpen,
  onToggle,
  onCancel,
  detail,
  error,
  again,
  onAgain,
  onStale,
  onOpenRun,
}: {
  run: ListedRun;
  handle: string;
  startedBy: string | null;
  isOpen: boolean;
  onToggle: () => void;
  /** Asks whether to cancel it; left out where it can't be cancelled here. */
  onCancel?: () => void;
  detail: RunDetail | null;
  error: string | null;
  /** What running it again would do, `unknown` where that couldn't be read; null until it is, and for a run that didn't fail. */
  again: AgainOffer | "unknown" | null;
  onAgain: (newRunId: string) => void;
  onStale: () => Promise<void>;
  onOpenRun: (runId: string) => boolean;
}) {
  const known = again === "unknown" ? null : again;
  const offer = isOpen && known?.refusal === null ? known : null;
  return (
    <li id={`run-${run.id}`} className="relative" style={{ borderColor: "var(--orchestr-line)" }}>
      <button
        onClick={onToggle}
        className={`w-full flex flex-wrap gap-x-2.5 gap-y-1.5 md:grid ${COLUMNS} md:gap-3 items-center py-2.5 px-3.5 bg-transparent border-none cursor-pointer text-left hover:bg-[var(--orchestr-accent-tint)] transition-colors`}
        aria-expanded={isOpen}
      >
        <StatusDot status={run.status} dry={run.dry_run === true} />
        <span className={`order-2 basis-full min-w-0 flex flex-wrap items-baseline gap-x-2.5 gap-y-1 md:contents ${onCancel && !isOpen ? "pr-18" : ""}`}>
          <span className="min-w-0 max-md:flex max-md:items-baseline max-md:gap-1.5">
            {run.source && (
              <span
                className="text-[9px] py-[1px] px-1.5 rounded font-semibold uppercase"
                style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" }}
              >
                {run.source.replace("_", " ")}
              </span>
            )}
            {startedBy && (
              <span
                className="text-[11px] line-clamp-2 wrap-anywhere md:mt-0.5"
                style={{ color: "var(--orchestr-ink-subtle)" }}
                title={startedBy}
              >
                {`by ${startedBy}`}
              </span>
            )}
          </span>
          {/* null environment = the Default pool — labeled, never blank. */}
          <span className="min-w-0 max-md:flex">
            <span
              className="text-[9px] py-[1px] px-1.5 rounded font-semibold uppercase"
              style={{
                background: "var(--orchestr-accent-tint)",
                color: "var(--orchestr-ink-muted)",
              }}
            >
              {run.environment ?? "Default"}
            </span>
          </span>
          {/* != null also covers the field being absent (service half may lag this UI). */}
          <span
            className={`text-[12px] font-mono ${run.version_number == null ? "max-md:hidden" : ""}`}
            style={{
              color:
                run.version_number != null ? "var(--orchestr-ink-muted)" : "var(--orchestr-ink-subtle)",
            }}
          >
            {run.version_number != null ? `v${run.version_number}` : "—"}
          </span>
        </span>
        <span className="text-[12px] whitespace-nowrap" style={{ color: "var(--orchestr-ink-muted)" }}>
          {timeAgo(run.started_at)}
        </span>
        <span
          className={`text-[12px] font-mono ${run.duration_ms == null ? "max-md:hidden" : ""}`}
          style={{ color: "var(--orchestr-ink-muted)" }}
        >
          {formatDuration(run.duration_ms)}
        </span>
        <span
          className={`order-3 basis-full md:order-none text-[12px] truncate max-md:empty:hidden ${offer ? "md:mr-20" : ""}`}
          style={{ color: "var(--orchestr-danger)" }}
          title={run.error ?? undefined}
        >
          {run.error ?? ""}
        </span>
        {isOpen ? (
          <ChevronDown size={14} className="order-1 ml-auto md:order-none md:ml-0" style={{ color: "var(--orchestr-ink-subtle)" }} />
        ) : (
          <ChevronRight size={14} className="order-1 ml-auto md:order-none md:ml-0" style={{ color: "var(--orchestr-ink-subtle)" }} />
        )}
      </button>
      {onCancel && !isOpen && (
        <Button
          variant="secondary"
          size="xs"
          // The ::before makes the 24 px button a 44 px target on a phone.
          className="absolute right-3.5 bottom-2 md:right-12 md:bottom-auto md:top-1/2 md:-translate-y-1/2 max-md:before:absolute max-md:before:inset-x-0 max-md:before:-top-3.5 max-md:before:-bottom-2 max-md:before:content-['']"
          aria-label={`Cancel the run started ${timeAgo(run.started_at)}`}
          onClick={onCancel}
        >
          Cancel
        </Button>
      )}
      {onCancel && isOpen && (
        <div className="flex flex-wrap items-center gap-2 px-3.5 pt-1.5 pb-3">
          <Button variant="secondary" size="sm" onClick={onCancel}>
            Cancel run
          </Button>
        </div>
      )}
      {offer && <RunAgainButton runId={run.id} offer={offer} onStarted={onAgain} onStale={onStale} />}
      {isOpen && <RunDetailPanel runId={handle} detail={detail} error={error} notAgain={again === "unknown" ? <AgainUnknown onRetry={onStale} /> : known && <WhyNotAgain offer={known} run={run} />} onOpenRun={onOpenRun} />}
    </li>
  );
}

/** Runs a press of "Load more" adds, and the most the service lists at once. */
const PAGE = 50;
const MOST = 200;

type Shown = "everyone" | "me";
const SHOWN: readonly Chip<Shown>[] = [
  { value: "everyone", label: "Everyone's runs", short: "Everyone" },
  { value: "me", label: "Runs I started", short: "Mine" },
];

/** The run a link names, by its `id` or the `run_id` alone. */
const runNamed = (runs: ListedRun[], link: string): ListedRun | undefined =>
  runs.find((r) => r.id === link) ?? runs.find((r) => r.run_id === link);

// Run history for one workflow, newest first — polls while any run is in
// flight and goes quiet once everything has settled.
export default function WorkflowRunsPage() {
  const { workflowId, workflowName } = useWorkflowContext();
  useDocumentTitle("Runs", workflowName);

  const userId = useAuth((s) => s.user?.id ?? null);
  const [runs, setRuns] = useState<ListedRun[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [again, setAgain] = useState<{ of: string; offer: AgainOffer | "unknown" } | null>(null);
  const [shown, setShown] = useState<Shown>("everyone");
  const [count, setCount] = useState(PAGE);
  const [more, setMore] = useState<"loading" | "failed" | null>(null);
  const workspace = useWorkspace();
  const mayEdit = useOrgs(mayEditWorkflows);
  const [cancelling, setCancelling] = useState<ListedRun | null>(null);
  const [asked, setAsked] = useState(0);

  const searchParams = useSearchParams();
  const runParam = searchParams.get("run");
  // The run to open and scroll to, once the list holds it: at first the one the ?run=<id> link names.
  const [wanted, setWanted] = useState<string | null>(runParam);
  useEffect(() => setWanted(runParam), [runParam]);
  // The linked run when the list doesn't hold it.
  const [linked, setLinked] = useState<ListedRun | "gone" | null>(null);
  const latestLoad = useRef(0);

  /** Loads the newest `limit` runs; false when that failed. */
  const load = useCallback(async (limit: number): Promise<boolean> => {
    const turn = ++latestLoad.current;
    try {
      const { runs: listed } = await api.listRuns({ workflowId, limit, startedByMe: shown === "me" });
      const beside =
        runParam && !runNamed(listed, runParam)
          ? (runNamed((await api.listRuns({ workflowId, run: runParam })).runs, runParam) ?? "gone")
          : null;
      if (turn !== latestLoad.current) return true;
      setRuns(listed);
      setLinked(beside);
      setListError(null);
      return true;
    } catch (e) {
      if (turn !== latestLoad.current) return true;
      // Keep any data we already have — surface the error only when there's nothing to show.
      setRuns((prev) => {
        if (prev === null) setListError(e instanceof Error ? e.message : "Failed to load runs");
        return prev ?? [];
      });
      return false;
    }
  }, [workflowId, runParam, shown]);

  useEffect(() => {
    setRuns(null);
    setLinked(null);
    setListError(null);
    setExpanded(null);
    setCount(PAGE);
    setMore(null);
    void load(PAGE);
  }, [load]);

  const loadMore = async () => {
    setMore("loading");
    setCount(count + PAGE);
    const loaded = await load(count + PAGE);
    if (!loaded) setCount(count);
    setMore(loaded ? null : "failed");
  };

  // Auto-refresh while anything is running/waiting; stop once all settled.
  const linkedRun = linked === "gone" ? null : linked;
  const anyActive = [...(runs ?? []), ...(linkedRun ? [linkedRun] : [])].some((r) => isActive(r.status));
  useEffect(() => {
    if (!anyActive) return;
    const t = setInterval(() => void load(count), LIST_POLL_MS);
    return () => clearInterval(t);
  }, [anyActive, load, count]);

  useEffect(() => {
    if (!wanted || !runs) return;
    const target = runNamed(runs, wanted) ?? (wanted === runParam ? linkedRun : null);
    if (!target) return;
    setWanted(null);
    setDetail(null);
    setDetailError(null);
    setExpanded(target.id);
    requestAnimationFrame(() => {
      document.getElementById(`run-${target.id}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  }, [wanted, runParam, runs, linkedRun]);

  // Expanded run: fetch its step log, and keep re-fetching until it has ended.
  useEffect(() => {
    if (!expanded) return;
    let cancelled = false;
    let next: ReturnType<typeof setTimeout> | undefined;
    let closing = CLOSING_POLLS;
    const fetchDetail = async () => {
      try {
        const d = await api.getRun(expanded, { stepOutputs: false });
        if (cancelled) return;
        setDetail(d);
        setDetailError(null);
        if (!isActive(d.status) && (!d.steps.some((s) => isActive(s.status)) || closing-- === 0)) return;
      } catch (e) {
        if (cancelled) return;
        setDetail((prev) => {
          if (prev === null) setDetailError(e instanceof Error ? e.message : "Failed to load the run");
          return prev;
        });
      }
      next = setTimeout(fetchDetail, LIST_POLL_MS);
    };
    void fetchDetail();
    return () => {
      cancelled = true;
      clearTimeout(next);
    };
  }, [expanded, asked]);

  const mayRunAgain =
    detail !== null && (detail.status === "error" || detail.status === "cancelled") && !detail.dry_run && !detail.run_again;
  const askAgain = useCallback(async (id: string) => setAgain({ of: id, offer: await offerOf(id) }), []);
  useEffect(() => {
    setAgain(null);
    if (!expanded || !mayRunAgain) return;
    let closed = false;
    void offerOf(expanded).then((offer) => {
      if (!closed) setAgain({ of: expanded, offer });
    });
    return () => {
      closed = true;
    };
  }, [expanded, mayRunAgain]);

  // Whoever asked last: a step still at work is asked about until it has ended.
  const atWork = again?.of === expanded && again.offer !== "unknown" && again.offer.refusal === "at_work";
  useEffect(() => {
    if (!expanded || !atWork) return;
    let closed = false;
    const ask = async () => {
      const offer = await offerOf(expanded);
      if (closed) return;
      // While it asks every few seconds, the run reads as it did before.
      if (offer !== "unknown") setAgain({ of: expanded, offer });
      if (offer === "unknown" || offer.refusal === "at_work") next = setTimeout(() => void ask(), LIST_POLL_MS);
      // The run itself is asked for again only so often, so the step's end may not have been read.
      else setAsked((n) => n + 1);
    };
    let next = setTimeout(() => void ask(), LIST_POLL_MS);
    return () => {
      closed = true;
      clearTimeout(next);
    };
  }, [expanded, atWork]);

  const openRun = (runId: string): boolean => {
    if (!runs || !runNamed(runs, runId)) return false;
    setWanted(runId);
    return true;
  };

  const toggle = (id: string) => {
    setDetail(null);
    setDetailError(null);
    setExpanded((cur) => (cur === id ? null : id));
  };

  const cancelled = () => {
    setCancelling(null);
    setAsked((n) => n + 1);
    void load(count);
  };

  /** The list and the opened run are read on timers of their own; the buttons of an open row go by the run. */
  const statusOf = (run: ListedRun) => (expanded === run.id && detail ? detail.status : run.status);

  const rowOf = (run: ListedRun) => ({
    run,
    handle: handleOf(run, userId),
    startedBy: whoStarted(run, userId),
    isOpen: expanded === run.id,
    onToggle: () => toggle(run.id),
    // A called run ends only with the run that called it.
    onCancel: mayEdit && isActive(statusOf(run)) && run.source !== "sub_workflow" ? () => setCancelling(run) : undefined,
    detail,
    error: detailError,
    again: expanded === run.id && again?.of === run.id ? again.offer : null,
    onAgain: (newRunId: string) => {
      setAgain(null);
      setWanted(newRunId);
      void load(count);
    },
    onStale: () => askAgain(run.id),
    onOpenRun: openRun,
  });

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-2 min-h-8 text-[12px]">
        {(workspace.kind === "team" || anyActive) && (
          <p className="flex-auto m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {workspace.kind === "team" && `Everyone in ${workspace.name ?? "your team"} sees these runs and what each step returned.`}
            {anyActive && <span className={workspace.kind === "team" ? "ml-3" : undefined}>auto-refreshing…</span>}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 md:ml-auto">
          <WorkflowFailureEmails key={workflowId} workflowId={workflowId} />
          {workspace.kind === "team" && <ChipGroup kind="filter" label="Whose runs" chips={SHOWN} value={shown} onChange={setShown} />}
        </div>
      </div>

      {linked && (
        <div
          className="rounded-xl overflow-hidden mb-4"
          style={{ background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)" }}
        >
          <p className="text-[12px] m-0 py-2 px-3.5" style={{ color: "var(--orchestr-ink-muted)" }}>
            {linkedRun ? "The run your link opens" : "The run your link points to is gone, or you can't open it."}
          </p>
          {linkedRun && (
            <ul className="list-none m-0 p-0 border-t" style={{ borderColor: "var(--orchestr-line)" }}>
              <RunRow {...rowOf(linkedRun)} />
            </ul>
          )}
        </div>
      )}

      {runs === null ? (
        <div className="flex items-center justify-center py-16">
          <SaratiLoader size={32} />
        </div>
      ) : (
        <RetryRegion error={listError} onRetry={() => load(count)}>
          {runs.length === 0 ? (
            <div
              className="rounded-xl py-10 text-center text-[13px]"
              style={{
                background: "var(--orchestr-surface-card)",
                border: "1px solid var(--orchestr-line)",
                color: "var(--orchestr-ink-muted)",
              }}
            >
              {shown === "me" ? (
                "You haven't started a run of this workflow yet."
              ) : (
                <>
                  No runs yet — start one with{" "}
                  <span className="font-semibold" style={{ color: "var(--orchestr-ink)" }}>
                    Run
                  </span>{" "}
                  in the{" "}
                  <Link
                    href={`/workflows/${workflowId}/edit`}
                    className="underline underline-offset-2"
                    style={{ color: "var(--orchestr-ink)" }}
                  >
                    editor
                  </Link>
                  .
                </>
              )}
            </div>
          ) : (
            <div
              className="rounded-xl overflow-hidden"
              style={{ background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)" }}
            >
              {/* Column header */}
              <div
                className={`hidden md:grid ${COLUMNS} gap-3 items-center py-2 px-3.5 text-[10px] uppercase tracking-[1px] font-semibold border-b`}
                style={{ color: "var(--orchestr-ink-subtle)", borderColor: "var(--orchestr-line)" }}
              >
                <span>Status</span>
                <span>Source</span>
                <span>Environment</span>
                <span>Version</span>
                <span>Started</span>
                <span>Duration</span>
                <span>Error</span>
                <span />
              </div>
              <ul className="list-none m-0 p-0 divide-y" style={{ borderColor: "var(--orchestr-line)" }}>
                {runs.map((run) => (
                  <RunRow key={run.id} {...rowOf(run)} />
                ))}
              </ul>
            </div>
          )}
          {(runs.length >= count || more !== null) && (
            <RetryRegion error={more === "failed" ? "Couldn't load more runs." : null} onRetry={loadMore} className="mt-6">
              <div className="flex flex-col items-center gap-2 text-xs" style={{ color: "var(--orchestr-ink-subtle)" }}>
                {count < MOST || more === "loading" ? (
                  <>
                    <Button variant="secondary" onClick={loadMore} pending={more === "loading"}>
                      {more === "loading" ? "Loading…" : "Load more"}
                    </Button>
                    <span>Showing the newest {runs.length} runs</span>
                  </>
                ) : (
                  <span>These are the newest {MOST} runs. Older ones aren&apos;t listed here.</span>
                )}
              </div>
            </RetryRegion>
          )}
        </RetryRegion>
      )}

      {cancelling && (
        <CancelRunDialog
          run={cancelling}
          lineOfRun={() => document.getElementById(`run-${cancelling.id}`)?.querySelector("button")}
          onClose={() => setCancelling(null)}
          onCancelled={cancelled}
        />
      )}
    </div>
  );
}
