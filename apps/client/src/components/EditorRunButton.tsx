"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { CircleDashed, Play, X } from "lucide-react";
import * as api from "@/api/client";
import { useWorkspace } from "@/store/useOrgs";
import { useWorkflow } from "@/store/useWorkflow";
import { runPinsFor, useStepSamples } from "@/store/useStepSamples";
import { Button } from "@/components/ui/button";
import RunWaitingNote, { waitingLabel } from "@/components/RunWaitingNote";
import { newId } from "@/lib/newId";
import { DRY_RUN_EXPLAINED, dryRunMarkerOf, withheldSummary } from "@/lib/dryRun";
import { REAL_RUN_CONSEQUENCE } from "@/lib/realRun";
import { useMissingRequired } from "@/lib/workflow-validation";
import { firstRunOf, hasRunForReal, templateOf } from "@/lib/firstRun";
import type { TemplateDetail } from "@/api/templates";
import FirstRunWindow from "@/components/FirstRunWindow";

const RUN_POLL_MS = 3000;
const RUN_POLL_CAP_MS = 5 * 60_000;

interface RunView {
  status: "running" | "waiting" | "completed" | "failed" | "cancelled" | "refused";
  dry: boolean;
  /** The run in the workflow's history, once it is known to be there. */
  recorded?: string;
  /** The step whose failure ended it. */
  failedStep?: string | null;
  /** What a waiting run waits for, as the service reports it. */
  waiting?: api.RunWaiting | null;
  outputs?: Record<string, unknown>;
  /** The ordered step log — a dry run's accounts for steps that have no output, such as a wait. */
  trace?: api.RunTraceEntry[];
  error?: string | null;
}

const VIEW_META: Record<RunView["status"], { label: string; color: string }> = {
  running: { label: "Running…", color: "var(--orchestr-ai-bright)" },
  waiting: { label: "Waiting", color: "var(--orchestr-warning)" },
  completed: { label: "Completed", color: "var(--orchestr-success)" },
  failed: { label: "Failed", color: "var(--orchestr-danger)" },
  cancelled: { label: "Cancelled", color: "var(--orchestr-ink-muted)" },
  refused: { label: "Not started", color: "var(--orchestr-warning)" },
};

// A dry run sent nothing, so it never borrows the word or the green of a run that did.
const DRY_VIEW_META: Record<RunView["status"], { label: string; color: string }> = {
  ...VIEW_META,
  running: { label: "Dry run in progress…", color: "var(--orchestr-ai-bright)" },
  completed: { label: "Dry run complete", color: "var(--orchestr-ink-muted)" },
  failed: { label: "Dry run failed", color: "var(--orchestr-danger)" },
};

/**
 * Runs the WORKING DRAFT on the canvas, not a committed version — for real, or as a dry run. A real run
 * is one sync `runWorkflowIr` call, which stays open while the run is parked on a wait; `getRun` is
 * polled meanwhile so the panel can say so. A dry run never parks, so it is that call alone.
 */
export default function EditorRunButton({
  besidePanel = false,
  onOpenStep,
}: {
  /** Whether a panel is open at the canvas's right edge: the result then stands beside it. */
  besidePanel?: boolean;
  onOpenStep?: (nodeId: string) => void;
}) {
  const workflowJson = useWorkflow((s) => s.workflowJson);
  const workflowId = useWorkflow((s) => s.workflowId);
  const noteRealRun = useWorkflow((s) => s.noteRealRun);
  const workspace = useWorkspace();

  // Same per-node gate as Save: a draft missing a required field would run for real and fail obscurely.
  const missing = useMissingRequired(workflowJson);

  const [view, setView] = useState<RunView | null>(null);
  const [open, setOpen] = useState(false);
  // The run in flight. The ref is the same fact for the sync call's continuation, which outlives renders.
  const [active, setActive] = useState<{ id: string; dry: boolean } | null>(null);
  const activeRun = useRef<string | null>(null);

  // Whichever learns the outcome first settles the run: the sync call, or the watcher below.
  const settle = useCallback((runId: string, outcome: RunView) => {
    if (activeRun.current !== runId) return;
    activeRun.current = null;
    setActive(null);
    setView(outcome);
  }, []);

  // Watches a real run while its sync call is still open; that call settles the common case itself.
  useEffect(() => {
    if (!active || active.dry) return;
    const runId = active.id;
    const startedAt = Date.now();
    const interval = setInterval(async () => {
      try {
        const d = await api.getRun(runId);
        if (d.status === "waiting" || d.status === "running") {
          if (activeRun.current === runId) setView({ status: d.status, dry: false, waiting: d.waiting });
        } else if (d.status === "completed") {
          settle(runId, { status: "completed", dry: false, recorded: runId, outputs: d.outputs ?? undefined });
        } else if (d.status === "cancelled") {
          settle(runId, { status: "cancelled", dry: false, recorded: runId });
        } else if (d.status === "error") {
          settle(runId, {
            status: "failed",
            dry: false,
            recorded: runId,
            failedStep: d.steps.find((s) => s.status === "error" && !s.continued)?.node_id,
            outputs: d.outputs ?? undefined,
            error: d.error ?? "The run failed.",
          });
        }
      } catch {
        // Run row not written yet, or a transient failure — keep trying.
      }
      if (Date.now() - startedAt >= RUN_POLL_CAP_MS) clearInterval(interval);
    }, RUN_POLL_MS);
    return () => clearInterval(interval);
  }, [active, settle]);

  const templateSlug = useWorkflow((s) => s.templateSlug);
  // The first real Run of a template's workflow says what it does before it does it.
  const [asking, setAsking] = useState<{ of: string | null; template: TemplateDetail } | null>(null);
  const [looking, setLooking] = useState<"dry" | "real" | null>(null);
  const blocked = active !== null || looking !== null || !workflowJson || missing.length > 0;
  const runButton = useRef<HTMLButtonElement>(null);
  const template = asking && asking.of === workflowId ? asking.template : null;
  const firstRun = useMemo(() => firstRunOf(template, workflowJson), [template, workflowJson]);
  useEffect(() => {
    if (templateSlug) void templateOf(templateSlug).catch(() => undefined);
  }, [templateSlug]);

  const onPage = useRef(false);
  useEffect(() => {
    onPage.current = true;
    return () => {
      onPage.current = false;
    };
  }, []);

  const press = async (dry: boolean) => {
    if (blocked) return;
    setAsking(null);
    // Pressed again, Run closes its window.
    if (firstRun && !dry) return;
    if (!templateSlug) return run(dry);
    setLooking(dry ? "dry" : "real");
    try {
      const template = await templateOf(templateSlug);
      const plan = firstRunOf(template, useWorkflow.getState().workflowJson);
      const tells = !dry && plan !== null && (plan.does.length > 0 || plan.addedSteps);
      const asks = tells && !useWorkflow.getState().ranForReal && !(workflowId && (await hasRunForReal(workflowId)));
      if (!onPage.current || useWorkflow.getState().workflowId !== workflowId) return;
      if (!asks || !template) return void run(dry, plan?.start);
      setOpen(false);
      setAsking({ of: workflowId, template });
    } catch {
      setOpen(true);
      setView({ status: "refused", dry, error: "Couldn't look up what this workflow starts with. Check your connection, then try again." });
    } finally {
      setLooking(null);
    }
  };
  const cancel = () => {
    setAsking(null);
    runButton.current?.focus();
  };

  const run = async (dry: boolean, start?: Record<string, unknown>) => {
    const { workflowJson } = useWorkflow.getState();
    if (!workflowJson || activeRun.current || missing.length > 0) return;
    if (!dry) noteRealRun();
    const runId = newId();
    activeRun.current = runId;
    setActive({ id: runId, dry });
    setOpen(true);
    setView({ status: "running", dry });
    // True pinning: pinned steps replay their captured output, scope-guarded to this doc.
    const samples = useStepSamples.getState();
    const scopeKey =
      workflowId ?? (typeof workflowJson.name === "string" && workflowJson.name ? workflowJson.name : "draft");
    const pinMap = samples.scopeKey === scopeKey ? runPinsFor(samples) : {};
    const pins = Object.keys(pinMap).length > 0 ? pinMap : undefined;
    try {
      const res = await api.runWorkflowIr(workflowJson, start, {
        workflowId: workflowId ?? undefined,
        runId,
        pins,
        dryRun: dry || undefined,
      });
      settle(runId, { status: "completed", dry, recorded: runId, outputs: res.outputs, trace: res.trace });
    } catch (e) {
      settle(runId, failedView(e, dry));
    }
  };

  const missingTitle =
    missing.length > 0
      ? `Fill ${missing.length} required field${missing.length !== 1 ? "s" : ""} before running`
      : undefined;
  const meta = view ? metaOf(view) : null;
  const nameOf = stepNames(workflowJson);
  const withheld = view?.dry ? withheldSteps(view.trace, nameOf) : [];
  const failedStep = view?.failedStep && nameOf.has(view.failedStep) ? view.failedStep : null;

  return (
    // Below 1024 px the result hangs from the toolbar's row: the button is too far left to hold it.
    <div className={`${besidePanel ? "" : "lg:relative"} shrink-0 flex items-center gap-2`}>
      {/* A draft never saved is in no workspace's list. */}
      {workspace.kind === "team" && workflowId && (
        <span className="hidden xl:block max-w-[260px] truncate text-[11px] mr-1" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {`Everyone in ${workspace.name ?? "your team"} sees these runs`}
        </span>
      )}
      <Button
        variant="secondary"
        size="sm"
        onClick={() => void press(true)}
        disabled={blocked}
        focusableWhenDisabled={active !== null || looking !== null}
        pending={active?.dry === true || looking === "dry"}
        title={missingTitle ?? DRY_RUN_EXPLAINED}
      >
        <CircleDashed size={12} />
        {active?.dry ? "Dry run…" : "Dry run"}
      </Button>
      <Button
        ref={runButton}
        variant="secondary"
        size="sm"
        className={firstRun ? "bg-[var(--orchestr-accent-tint-strong)]" : undefined}
        aria-expanded={firstRun ? true : undefined}
        onClick={() => void press(false)}
        disabled={blocked}
        focusableWhenDisabled={active !== null || looking !== null}
        pending={active?.dry === false || looking === "real"}
        title={missingTitle}
      >
        <Play size={12} />
        {active && !active.dry ? "Running…" : "Run"}
      </Button>

      {firstRun && (
        <Popover besidePanel={besidePanel}>
          <FirstRunWindow
            firstRun={firstRun}
            blocked={blocked}
            onCancel={cancel}
            onRun={() => {
              cancel();
              void run(false, firstRun.start);
            }}
          />
        </Popover>
      )}
      {open && view && meta && (
        <Popover besidePanel={besidePanel}>
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[11px] font-medium" style={{ color: meta.color }}>
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  view.status === "running" || view.status === "waiting" ? "animate-pulse" : ""
                }`}
                style={{ background: meta.color }}
              />
              {meta.label}
            </div>
            <button
              onClick={() => setOpen(false)}
              aria-label="Dismiss run result"
              className="bg-transparent border-none p-0 cursor-pointer shrink-0"
              style={{ color: "var(--orchestr-ink-subtle)" }}
            >
              <X size={13} />
            </button>
          </div>

          <p className="text-[11px] m-0 mt-1.5" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {view.dry ? (
              <>A dry run of the draft on your canvas. {DRY_RUN_EXPLAINED}</>
            ) : (
              <>
                Runs the draft on your canvas for real on your connected accounts — it just isn&apos;t saved
                as a version. {REAL_RUN_CONSEQUENCE}
              </>
            )}
          </p>

          {view.error && (
            <div
              className="mt-2 p-2 rounded-lg text-[11px] leading-relaxed break-words"
              style={{ background: "var(--orchestr-danger-tint)", color: "var(--orchestr-ink)" }}
            >
              {failedStep && (
                <p className="m-0 mb-0.5">
                  At the step{" "}
                  <button
                    type="button"
                    onClick={() => onOpenStep?.(failedStep)}
                    className="bg-transparent border-none p-0 cursor-pointer font-medium underline underline-offset-2 text-left"
                    style={{ color: "inherit" }}
                  >
                    {nameOf.get(failedStep)}
                  </button>
                </p>
              )}
              {view.error}
            </div>
          )}

          {view.status === "waiting" && view.waiting && view.waiting.kind !== "decided" && (
            <p className="text-[11px] m-0 mt-2" style={{ color: "var(--orchestr-ink-muted)" }}>
              <RunWaitingNote waiting={view.waiting} />
            </p>
          )}

          {withheld.length > 0 && (
            <ul className="list-none m-0 mt-2 p-0 space-y-1" data-testid="dry-run-withheld">
              {withheld.map((step) => (
                <li key={step.id} className="text-[11px] leading-snug break-words">
                  <span className="font-medium" style={{ color: "var(--orchestr-ink)" }}>
                    {step.name}
                  </span>{" "}
                  <span style={{ color: "var(--orchestr-ink-muted)" }}>{step.summary}</span>
                </li>
              ))}
            </ul>
          )}

          {view.outputs && Object.keys(view.outputs).length > 0 && (
            <pre
              className="mt-2 p-2.5 rounded-lg text-[10px] leading-relaxed overflow-x-auto max-h-56 overflow-y-auto"
              style={{ background: "var(--orchestr-field-strong)", color: "var(--orchestr-ink-muted)" }}
            >
              {JSON.stringify(view.outputs, null, 2)}
            </pre>
          )}

          {workflowId && view.status !== "running" && view.status !== "waiting" && view.status !== "refused" && (
            <p className="text-[11px] m-0 mt-2">
              <Link
                href={`/workflows/${workflowId}/runs${view.recorded ? `?run=${view.recorded}` : ""}`}
                className="hover:underline underline-offset-2"
                style={{ color: "var(--orchestr-ink-subtle)" }}
              >
                View in runs history →
              </Link>
            </p>
          )}
        </Popover>
      )}
    </div>
  );
}

/** What hangs from the run buttons, beside the panel at the canvas's edge where there is one. */
function Popover({ besidePanel, children }: { besidePanel: boolean; children: ReactNode }) {
  return (
    <div
      className={`absolute right-0 top-full mt-2 w-[340px] max-w-[calc(100vw-1rem)] rounded-xl p-3 z-30 shadow-xl ${
        besidePanel ? "lg:right-[308px] lg:max-w-[calc(100%-308px)]" : ""
      }`}
      style={{ background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)" }}
    >
      {children}
    </div>
  );
}

// A run its workspace had no room for was never recorded: it did not fail, and history holds nothing of it.
function failedView(e: unknown, dry: boolean): RunView {
  // What the service answers for a run it recorded.
  const told = (e instanceof api.ApiError ? e.body : null) as { run_id?: string; failed_node_id?: string | null } | null | undefined;
  const recorded = told?.run_id;
  if (e instanceof api.ApiError && e.code === "run_cancelled") return { status: "cancelled", dry, recorded };
  const error = e instanceof Error ? e.message : "Run failed";
  if (e instanceof api.ApiError && e.code === "workspace_run_limit") return { status: "refused", dry, error };
  return { status: "failed", dry, recorded, failedStep: told?.failed_node_id, error };
}

function metaOf(view: RunView): { label: string; color: string } {
  const meta = (view.dry ? DRY_VIEW_META : VIEW_META)[view.status];
  return view.status === "waiting" ? { ...meta, label: waitingLabel(view.waiting) } : meta;
}

/** The name of each step on the canvas, by its id. */
function stepNames(workflowJson: Record<string, unknown> | null): Map<string, string> {
  const nodes = Array.isArray(workflowJson?.nodes)
    ? (workflowJson.nodes as Array<{ id?: unknown; name?: unknown }>)
    : [];
  return new Map(nodes.map((n) => [String(n.id), typeof n.name === "string" && n.name ? n.name : String(n.id)]));
}

/** The steps a dry run did not carry out, in the order it reached them, each with what it did instead. */
function withheldSteps(
  trace: api.RunTraceEntry[] | undefined,
  nameOf: Map<string, string>,
): Array<{ id: string; name: string; summary: string }> {
  return (trace ?? []).flatMap((entry, i) => {
    const marker = dryRunMarkerOf(entry.output);
    if (!marker) return [];
    const node = entry.node ?? entry.nodeId;
    return [
      {
        id: `${entry.nodeId}:${i}`,
        name: nameOf.get(node) ?? node,
        summary: withheldSummary(marker),
      },
    ];
  });
}
