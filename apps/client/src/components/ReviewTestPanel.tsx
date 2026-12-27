"use client";

import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { AlertTriangle, ArrowRight, CheckCircle2, ExternalLink, FlaskConical, XCircle } from "lucide-react";
import * as api from "@/api/client";
import type { NamedVersion, ReviewTestReadiness, ReviewTestRun, ReviewTestSummary, ShownVersions } from "@/api/client";
import type { EnvironmentSummary } from "@/api/environments";
import ChangedValue from "@/components/ChangedValue";
import RefusedKeyNotice from "@/components/RefusedKeyNotice";
import StepId from "@/components/StepId";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { readableJson } from "@/lib/changedValue";
import { timeAgo } from "@/lib/format";
import { REAL_RUN_CONSEQUENCE } from "@/lib/realRun";
import { toast } from "@/lib/toast";
import { canMoveEnvPointers, ENV_POINTER_GATE, useOrgs } from "@/store/useOrgs";

// Sentinel for the "Default (your connections)" option — an empty string can
// never collide with a real env id.
const DEFAULT_ENV = "";

interface ReviewTestPanelProps {
  workflowId: string;
  reviewId: string;
  /** The branch under review — where its steps' accounts are picked. */
  sourceBranch: string;
  /** The versions on the card, the only ones a test may run; null until it has loaded them. */
  shown: ShownVersions | null;
  /** Named environments to scope the test to; null = list unavailable (Default only). */
  environments: EnvironmentSummary[] | null;
  /** The persisted / latest test result to render, or null if never tested. */
  result: ReviewTestSummary | null;
  /** Called as a confirmed test starts. */
  onStart: () => void;
  /** Called with the refusal when a branch has changed since the card was loaded: nothing ran. */
  onMoved: (refusal: unknown) => void;
  /** Lift a fresh result up, so every card asks the service for the gate's answer again. */
  onResult: (r: ReviewTestSummary) => void;
  /** Whether `result` tested the branches as they are now; false once either has moved on. */
  current?: boolean;
  /** For a protected target: whether a conclusive failing test blocks this merge right now. */
  gate?: { blocked: boolean } | null;
  /** False once the review is merged/closed — the result stays, running is off. */
  canRun: boolean;
}

// A collapsed run of array entries — one row instead of one per index.
function EntryCountCell({ count, added, sample }: { count: number; added: boolean; sample: unknown }) {
  return (
    <span
      className="inline-block py-0.5 px-1.5 rounded text-[10px] align-middle"
      title={readableJson(sample)}
      style={{
        background: added ? "var(--orchestr-success-tint)" : "var(--orchestr-danger-tint)",
        color: added ? "var(--orchestr-success)" : "var(--orchestr-danger)",
      }}
    >
      {count} {count === 1 ? "entry" : "entries"} {added ? "added" : "removed"}
    </span>
  );
}

// A step by its name, with its id where another has the name too; by its id alone once it is gone from both versions.
function StepName({ id, steps }: { id: string; steps: ReviewTestSummary["steps"] }) {
  const step = steps?.[id];
  if (!step) return <span className="font-mono">{id}</span>;
  return (
    <>
      <span>{step.name}</span>
      {step.name_shared && (
        <>
          {" "}
          <StepId id={id} />
        </>
      )}
    </>
  );
}

// One step's chip for whole outputs that appeared / disappeared head-vs-baseline.
function StepChip({ id, steps, tone }: { id: string; steps: ReviewTestSummary["steps"]; tone: "added" | "removed" }) {
  const added = tone === "added";
  return (
    <span
      className="inline-block py-0.5 px-1.5 rounded text-[11px]"
      style={{
        background: added ? "var(--orchestr-success-tint)" : "var(--orchestr-danger-tint)",
        color: added ? "var(--orchestr-success)" : "var(--orchestr-danger)",
      }}
    >
      <StepName id={id} steps={steps} />
    </span>
  );
}

// One side of the replay — links to its run and shows how it landed.
function RunSideRow({
  label,
  workflowId,
  run,
}: {
  label: string;
  workflowId: string;
  run: ReviewTestRun;
}) {
  const errored = run.status === "error";
  return (
    <div className="flex items-start gap-2 text-[11px]">
      <span className="shrink-0 font-semibold" style={{ color: "var(--orchestr-ink-muted)" }}>
        {label}
      </span>
      <span
        className="shrink-0"
        style={{ color: errored ? "var(--orchestr-danger)" : "var(--orchestr-success)" }}
      >
        {errored ? "errored" : "completed"}
      </span>
      <Link
        href={`/workflows/${workflowId}/runs?run=${run.run_id}`}
        className="inline-flex items-center gap-1 underline underline-offset-2 shrink-0"
        style={{ color: "var(--orchestr-ink-subtle)" }}
      >
        <span className="font-mono">{run.run_id.slice(0, 8)}</span>
        <ExternalLink size={10} />
      </Link>
      {errored && run.error && (
        <span className="min-w-0 break-words" style={{ color: "var(--orchestr-danger)" }}>
          {run.error}
        </span>
      )}
    </div>
  );
}

// What the test would refuse before it runs, in the run's own words, and where each is fixed.
function TestReadiness({
  readiness,
  workflowId,
  sourceBranch,
  onReplaced,
}: {
  readiness: ReviewTestReadiness;
  workflowId: string;
  sourceBranch: string;
  onReplaced: () => void;
}) {
  const { blocked } = readiness;
  if (blocked.length === 0) return null;
  const toPick = blocked.filter((step) =>
    ["several", "stale", "wrong_app", "needs_managed", "inactive"].includes(step.reason),
  ).length;
  const toConnect = blocked.some(
    (step) =>
      !step.refused_key &&
      ["none", "needs_managed", "empty_slot", "wrong_app_slot", "needs_managed_slot", "inactive_slot"].includes(step.reason),
  );
  return (
    <div
      role="status"
      data-testid="test-readiness"
      className="rounded-lg py-2 px-2.5 text-[12px] space-y-1"
      style={{ background: "var(--orchestr-warning-tint)", color: "var(--orchestr-warning)" }}
    >
      {blocked.map((step) =>
        step.refused_key ? (
          <RefusedKeyNotice key={step.node_id} refused={step.refused_key} where={step.node_name} onReplaced={onReplaced} />
        ) : (
          <div key={step.node_id}>{step.message}</div>
        ),
      )}
      {toPick > 0 && (
        <Link
          href={`/workflows/${workflowId}/edit?branch=${encodeURIComponent(sourceBranch)}`}
          className="inline-block mr-3 underline underline-offset-2 font-semibold"
        >
          {`Open "${sourceBranch}" to pick ${toPick === 1 ? "its account" : "their accounts"}`}
        </Link>
      )}
      {toConnect && (
        <Link href="/integrations" className="inline-block underline underline-offset-2 font-semibold">
          Open Integrations
        </Link>
      )}
    </div>
  );
}

const versionLabel = ({ branch, version_number }: NamedVersion) => `${branch ? `${branch} ` : ""}v${version_number}`;

function testedLine({ source_version, target_version, tested_at }: ReviewTestSummary): string {
  if (!source_version || !target_version) return `Tested ${timeAgo(tested_at)}`;
  return `Tested ${versionLabel(source_version)} against ${versionLabel(target_version)} · ${timeAgo(tested_at)}`;
}

function TestResult({
  result,
  workflowId,
  current,
  gate,
  canRun,
}: {
  result: ReviewTestSummary;
  workflowId: string;
  current: boolean;
  gate: { blocked: boolean } | null;
  canRun: boolean;
}) {
  const inconclusive = isInconclusive(result);
  const green = result.verdict === "green" && !inconclusive;
  const { changed, added, removed } = result.regression;
  const noChanges = changed.length === 0 && added.length === 0 && removed.length === 0;
  const Icon = green ? CheckCircle2 : inconclusive ? AlertTriangle : XCircle;
  const token = green ? "success" : inconclusive ? "warning" : "danger";
  // In the verdict's color only beside the versions it is about.
  const look = current
    ? { background: `var(--orchestr-${token}-tint)`, color: `var(--orchestr-${token})` }
    : { background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink-muted)" };
  // Where this result stands for merging: the gate reads the newest conclusive test of the current versions.
  const standing = !current
    ? canRun
      ? "This tested earlier versions of these branches — re-test to check them as they are now."
      : "This tested earlier versions of these branches."
    : inconclusive && gate?.blocked
      ? "A failing conclusive test of these versions still blocks merging."
      : !green && !inconclusive && gate && !gate.blocked
        ? "A newer passing test of these versions has lifted this, so it no longer blocks merging."
        : null;

  return (
    <div className="space-y-2.5">
      <div className="flex items-center gap-2 flex-wrap">
        <span
          className="inline-flex items-center gap-1.5 py-0.5 px-2 rounded-full text-[11px] font-semibold"
          style={look}
          data-testid="test-verdict"
        >
          <Icon size={13} />
          {green ? "Passed" : inconclusive ? "Inconclusive" : "Failing"}
        </span>
        <span className="text-[11px] min-w-0 wrap-anywhere" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {testedLine(result)}
        </span>
      </div>

      {standing && (
        <p className="text-[11px] m-0" style={{ color: "var(--orchestr-ink-subtle)" }} data-testid="test-standing">
          {standing}
        </p>
      )}

      {inconclusive && (
        <div className="rounded-lg py-2 px-2.5 text-[12px]" style={look}>
          <div className="font-semibold">The target failed too, so this test can&apos;t tell.</div>
          <div className="mt-0.5">
            {canRun ? "It doesn't count for merging — re-test once the cause is resolved." : "It didn't count for merging."}
          </div>
        </div>
      )}

      {!green && !inconclusive && (
        <div className="rounded-lg py-2 px-2.5 text-[12px]" style={look}>
          <div className="font-semibold">This branch {current ? "introduces" : "introduced"} a new failure.</div>
          {result.head.error && <div className="mt-0.5 break-words">{result.head.error}</div>}
        </div>
      )}

      {/* Field-level output regression, styled like the review diff cells. */}
      {noChanges ? (
        <div className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
          No output changes.
        </div>
      ) : (
        <div className="space-y-1.5">
          {changed.map((c) => (
            <div key={`${c.node_id}:${c.path}`} className="flex items-center gap-1.5 flex-wrap text-[11px]">
              <span style={{ color: "var(--orchestr-ink-muted)" }}>
                <StepName id={c.node_id} steps={result.steps} />
              </span>
              <span style={{ color: "var(--orchestr-ink-subtle)" }}>·</span>
              <span className="font-mono" style={{ color: "var(--orchestr-ink-subtle)" }}>
                {c.path}
              </span>
              {c.count === undefined ? (
                <>
                  <ChangedValue before={c.before} after={c.after} side="before" />
                  <ArrowRight size={11} style={{ color: "var(--orchestr-ink-subtle)" }} />
                  <ChangedValue before={c.before} after={c.after} side="after" />
                </>
              ) : (
                <EntryCountCell
                  count={c.count}
                  added={c.before === null}
                  sample={c.before === null ? c.after : c.before}
                />
              )}
            </div>
          ))}
          {added.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
              <span style={{ color: "var(--orchestr-ink-subtle)" }}>Added output:</span>
              {added.map((id) => (
                <StepChip key={id} id={id} steps={result.steps} tone="added" />
              ))}
            </div>
          )}
          {removed.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
              <span style={{ color: "var(--orchestr-ink-subtle)" }}>Removed output:</span>
              {removed.map((id) => (
                <StepChip key={id} id={id} steps={result.steps} tone="removed" />
              ))}
            </div>
          )}
        </div>
      )}

      <div className="space-y-1 pt-0.5">
        <RunSideRow label={result.target_version ? versionLabel(result.target_version) : "The target"} workflowId={workflowId} run={result.base} />
        <RunSideRow label={result.source_version ? versionLabel(result.source_version) : "This branch"} workflowId={workflowId} run={result.head} />
      </div>
    </div>
  );
}

export default function ReviewTestPanel({
  workflowId,
  reviewId,
  sourceBranch,
  shown,
  environments,
  result,
  onStart,
  onMoved,
  onResult,
  canRun,
  current = true,
  gate = null,
}: ReviewTestPanelProps) {
  const [pickedEnvId, setPickedEnvId] = useState<string>(DEFAULT_ENV);
  // Testing under an environment takes the right to promote there, so without it only Default is offered.
  const mayTestUnderEnvs = useOrgs(canMoveEnvPointers);
  const envId = mayTestUnderEnvs ? pickedEnvId : DEFAULT_ENV;
  const envGateId = useId();
  const [payloadSource, setPayloadSource] = useState<"latest" | "paste">("latest");
  const [payloadText, setPayloadText] = useState("");
  const [payloadError, setPayloadError] = useState<string | null>(null);
  // Kept from the press on, so a card that refreshes under the question can't change what is run.
  const [confirming, setConfirming] = useState<ShownVersions | null>(null);
  const [running, setRunning] = useState(false);
  // Keyed by what it was asked for, so a stale answer never speaks for a new pick or another version.
  const [readiness, setReadiness] = useState<
    { asked: string; value: ReviewTestReadiness } | { asked: string; error: string } | null
  >(null);
  const [checks, setChecks] = useState(0);
  const checkAgain = () => setChecks((n) => n + 1);

  useEffect(() => {
    if (!canRun) return;
    // A slot assigned or a step picked in another tab is seen once this one has focus back.
    const askAgain = () => setChecks((n) => n + 1);
    window.addEventListener("focus", askAgain);
    return () => window.removeEventListener("focus", askAgain);
  }, [canRun]);

  const loaded = shown !== null;
  const sourceHead = shown?.source;
  const asked = `${sourceHead}:${envId}`;
  useEffect(() => {
    if (!canRun || !loaded) return;
    let cancelled = false;
    api
      .getReviewTestReadiness(workflowId, reviewId, { source: sourceHead }, envId === DEFAULT_ENV ? undefined : envId)
      .then((value) => {
        if (!cancelled) setReadiness({ asked, value });
      })
      .catch((e: unknown) => {
        if (!cancelled) setReadiness({ asked, error: e instanceof Error ? e.message : "unknown error" });
      });
    return () => {
      cancelled = true;
    };
  }, [workflowId, reviewId, envId, canRun, result, loaded, sourceHead, asked, checks]);
  const ready = readiness?.asked === asked && "value" in readiness ? readiness.value : null;
  const readinessError = readiness?.asked === asked && "error" in readiness ? readiness.error : null;
  // An environment whose slot can't run a step refuses the test outright, so it isn't offered.
  const slotRefuses = (ready?.blocked ?? []).some((step) => step.reason.endsWith("_slot"));

  // prod first, matching the Promote menu's ordering.
  const sortedEnvs = environments
    ? [...environments].sort((a, b) => Number(b.is_prod) - Number(a.is_prod))
    : [];
  const envGated = !mayTestUnderEnvs && sortedEnvs.length > 0;
  const envLabel =
    envId === DEFAULT_ENV
      ? "Default (your connections)"
      : (sortedEnvs.find((e) => e.id === envId)?.name ?? "the selected environment");

  // Paste mode needs a non-empty payload; Latest run reuses the workflow's last trigger.
  const pasteEmpty = payloadSource === "paste" && payloadText.trim() === "";
  const runDisabled = pasteEmpty || slotRefuses || !shown;

  const buildBody = (): { environment_id?: string; trigger_payload?: unknown } | null => {
    const body: { environment_id?: string; trigger_payload?: unknown } = {};
    if (envId !== DEFAULT_ENV) body.environment_id = envId;
    if (payloadSource === "paste") {
      try {
        body.trigger_payload = JSON.parse(payloadText);
      } catch {
        setPayloadError("That payload isn't valid JSON.");
        return null;
      }
    }
    return body;
  };

  const handleTestClick = () => {
    setPayloadError(null);
    // Validate the JSON up front so the confirm never opens on a payload that would fail.
    if (buildBody() === null) return;
    setConfirming(shown);
  };

  const runTest = async () => {
    setConfirming(null);
    const body = buildBody();
    if (body === null || confirming === null) return;
    setRunning(true);
    onStart();
    try {
      const summary = await api.testReviewBranch(workflowId, reviewId, confirming, body);
      const tested = summary.source_version ? versionLabel(summary.source_version) : "Branch";
      onResult(summary);
      if (isInconclusive(summary)) {
        toast.warning("Inconclusive", "The target failed too, so this test doesn't count for merging.");
      } else if (summary.verdict === "green") {
        toast.success(`${tested} passed`, "No new failure introduced.");
      } else {
        toast.error(`${tested} is failing`, summary.head.error ?? "The change errors where the baseline passed.");
      }
    } catch (e) {
      if (api.isReviewMoved(e)) onMoved(e);
      else toast.error("Test failed to run", e instanceof Error ? e.message : undefined);
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="mt-3 pt-3" style={{ borderTop: "1px solid var(--orchestr-line)" }}>
      <div className="flex items-center gap-1.5 mb-2">
        <FlaskConical size={13} style={{ color: "var(--orchestr-ink-muted)" }} />
        <span
          className="text-[11px] uppercase tracking-[1px] font-semibold"
          style={{ color: "var(--orchestr-ink-muted)" }}
        >
          Test this branch
        </span>
      </div>

      {canRun && (
        <div className="space-y-2.5">
          {/* Environment + payload source controls */}
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-[10px] font-medium" style={{ color: "var(--orchestr-ink-subtle)" }}>
                Environment
              </span>
              <select
                value={envId}
                onChange={(e) => setPickedEnvId(e.target.value)}
                aria-describedby={envGated ? envGateId : undefined}
                className="py-1.5 px-2.5 rounded text-[12px] outline-none cursor-pointer"
                style={{
                  background: "var(--orchestr-accent-tint)",
                  color: "var(--orchestr-ink)",
                  border: "1px solid var(--orchestr-line)",
                }}
              >
                <option value={DEFAULT_ENV}>Default (your connections)</option>
                {sortedEnvs.map((env) => (
                  <option key={env.id} value={env.id} disabled={!mayTestUnderEnvs}>
                    {env.name}
                  </option>
                ))}
              </select>
            </label>

            <div className="flex flex-col gap-1">
              <span className="text-[10px] font-medium" style={{ color: "var(--orchestr-ink-subtle)" }}>
                Trigger payload
              </span>
              <div
                className="inline-flex rounded overflow-hidden"
                style={{ border: "1px solid var(--orchestr-line)" }}
              >
                {(["latest", "paste"] as const).map((src) => {
                  const active = payloadSource === src;
                  return (
                    <button
                      key={src}
                      type="button"
                      onClick={() => {
                        setPayloadSource(src);
                        setPayloadError(null);
                      }}
                      className="py-1.5 px-2.5 text-[12px] cursor-pointer border-none"
                      style={{
                        background: active ? "var(--orchestr-accent-tint)" : "transparent",
                        color: active ? "var(--orchestr-ink)" : "var(--orchestr-ink-muted)",
                        fontWeight: active ? 600 : 400,
                      }}
                    >
                      {src === "latest" ? "Latest run" : "Paste JSON"}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {envGated && (
            <p
              id={envGateId}
              data-testid="test-env-gate"
              className="text-[11px] m-0"
              style={{ color: "var(--orchestr-ink-subtle)" }}
            >
              {ENV_POINTER_GATE.test}
            </p>
          )}

          {payloadSource === "paste" && (
            <div>
              <textarea
                value={payloadText}
                onChange={(e) => {
                  setPayloadText(e.target.value);
                  setPayloadError(null);
                }}
                placeholder='{"example": "trigger payload"}'
                rows={3}
                spellCheck={false}
                className="w-full py-1.5 px-2.5 rounded text-[12px] font-mono border-none outline-none resize-y"
                style={{ background: "var(--orchestr-accent-tint)", color: "var(--orchestr-ink)" }}
              />
              {payloadError && (
                <div className="text-[11px] mt-1" style={{ color: "var(--orchestr-danger)" }}>
                  {payloadError}
                </div>
              )}
            </div>
          )}

          {ready && (
            <TestReadiness
              readiness={ready}
              workflowId={workflowId}
              sourceBranch={sourceBranch}
              onReplaced={checkAgain}
            />
          )}
          {readinessError && (
            <div className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {`Couldn't check this branch's accounts before running (${readinessError}). The test still reports what fails.`}
            </div>
          )}

          <div className="flex items-center gap-2.5">
            <Button variant="ai" size="sm" onClick={handleTestClick} disabled={runDisabled} focusableWhenDisabled={running} pending={running}>
              {running ? "Running test…" : "Test this branch"}
            </Button>
            {pasteEmpty && !running && (
              <span className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
                Paste a JSON payload, or switch to Latest run.
              </span>
            )}
          </div>
        </div>
      )}

      {result && (
        <div className={canRun ? "mt-3" : ""}>
          <TestResult result={result} workflowId={workflowId} current={current} gate={gate} canRun={canRun} />
        </div>
      )}

      {!canRun && !result && (
        <div className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
          This review was never tested.
        </div>
      )}

      <ConfirmDialog
        open={confirming !== null}
        title="Run a real test?"
        message={`This runs both for real on ${envLabel}: "${sourceBranch}" and the branch it merges into.`}
        consequence={REAL_RUN_CONSEQUENCE}
        confirmLabel="Run test"
        cancelLabel="Cancel"
        onConfirm={() => void runTest()}
        onCancel={() => setConfirming(null)}
      />
    </div>
  );
}

/** A run where the target failed too can't show whether the branch adds a failure; the merge gate ignores it. */
function isInconclusive(result: ReviewTestSummary): boolean {
  return result.verdict === "green" && result.head.status === "error";
}
