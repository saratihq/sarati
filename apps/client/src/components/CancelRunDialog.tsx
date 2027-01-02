"use client";

import { useEffect, useRef, useState } from "react";
import * as api from "@/api/client";
import type { ListedRun, RunDetail } from "@/api/client";
import { firstFew, isActive, runSoFar, type Named } from "@/lib/runSoFar";
import { toast } from "@/lib/toast";
import { useApprovals } from "@/store/useApprovals";
import { ConfirmDialog } from "./ui/confirm-dialog";

const READ_AGAIN_MS = 3000;
const LINE = "m-0 mt-3 text-[12px] leading-relaxed text-[var(--orchestr-ink-muted)]";

const inWords = new Intl.ListFormat("en-GB");

const timesOf = ({ times }: Named): string => (times > 1 ? `, ${times} times` : "");

function quoted(all: Named[], say = timesOf): string {
  const { shown, left } = firstFew(all, 3);
  return inWords.format([...shown.map((one) => `“${one.name}”${say(one)}`), ...(left ? [`${left} more`] : [])]);
}

/** What the run has done, and what cancelling it does to the rest. */
function SoFar({ run }: { run: RunDetail }) {
  if (run.dry_run) return <p className={LINE}>It is a dry run, so it has sent nothing.</p>;
  const { done, failed, replayed, underWay, waiting, calling } = runSoFar(run);
  const { shown, left } = firstFew(done);
  const nothingYet = replayed ? "It has only replayed pinned data so far." : "No step has finished yet.";
  const rest = [
    done.length === 0 && failed.length === 0 && nothingYet,
    failed.length > 0 && `Failed: ${quoted(failed)}.`,
    underWay.length > 0 && `${quoted(underWay, () => "")} ${underWay.length > 1 ? "are" : "is"} under way and may still finish.`,
    waiting.length > 0 && `Stops waiting: ${quoted(waiting)}.`,
    calling.length > 0 &&
      `Cancelled with it: the workflow${calling.length > 1 ? "s" : ""} ${quoted(calling)}. What ${calling.length > 1 ? "they have" : "it has"} already done stays done.`,
  ].filter((line) => line !== false);
  return (
    <div className="mt-3 flex flex-col gap-2 text-[12px] leading-relaxed text-[var(--orchestr-ink-muted)]">
      {done.length > 0 && (
        <div className="rounded-lg py-2 px-3 bg-[var(--orchestr-accent-tint)]">
          <p className="m-0 mb-1 font-semibold text-[var(--orchestr-ink)]" id="cancel-run-done">
            Done, and stays done
          </p>
          <ul className="m-0 p-0 list-none" aria-labelledby="cancel-run-done">
            {shown.map((step) => (
              <li key={step.name} className="wrap-anywhere">
                {step.name}
                {timesOf(step)}
              </li>
            ))}
            {left > 0 && <li>and {left} more</li>}
          </ul>
        </div>
      )}
      {rest.map((line) => (
        <p key={line} className="m-0 wrap-anywhere">
          {line}
        </p>
      ))}
    </div>
  );
}

const ENDED: Partial<Record<api.RunStatus, string>> = {
  completed: "It completed before you cancelled it.",
  error: "It failed before you cancelled it.",
};

/** Asks before a run is cancelled, saying what it has done by now. */
export default function CancelRunDialog({
  run,
  lineOfRun,
  onClose,
  onCancelled,
}: {
  run: ListedRun;
  /** The control that opens the run, which focus goes to once Cancel is gone. */
  lineOfRun: () => HTMLElement | null | undefined;
  onClose: () => void;
  /** The run has ended, by this or before it. */
  onCancelled: () => void;
}) {
  const [soFar, setSoFar] = useState<RunDetail | "loading" | "unknown">("loading");
  const [busy, setBusy] = useState(false);
  const ended = useRef(false);
  const endedMeanwhile = typeof soFar === "object" && !isActive(soFar.status);

  useEffect(() => {
    if (busy) return;
    let closed = false;
    let next: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const detail = await api.getRun(run.id, { stepOutputs: false }).catch(() => null);
      if (closed) return;
      setSoFar((before) => detail ?? (before === "loading" ? "unknown" : before));
      if (!detail || isActive(detail.status)) next = setTimeout(() => void read(), READ_AGAIN_MS);
    };
    void read();
    return () => {
      closed = true;
      clearTimeout(next);
    };
  }, [run.id, busy]);

  const leaveEnded = () => {
    ended.current = true;
    onCancelled();
  };

  const cancel = async () => {
    setBusy(true);
    try {
      const { status } = await api.cancelRun(run.id);
      if (status === "cancelled") toast.success("Run cancelled");
      else toast.info("The run had already ended", ENDED[status]);
      void useApprovals.getState().fetchWaiting();
      leaveEnded();
    } catch (e) {
      toast.error("Couldn't cancel the run", e instanceof Error ? e.message : undefined);
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      open
      title="Cancel this run?"
      message={<span aria-live="polite">{endedMeanwhile ? "It has ended in the meantime." : "No further step will start."}</span>}
      destructive={!endedMeanwhile}
      confirmLabel={endedMeanwhile ? "Close" : busy ? "Cancelling…" : "Cancel run"}
      cancelLabel={endedMeanwhile ? null : "Keep it running"}
      confirmDisabled={soFar === "loading"}
      busy={busy}
      growsUp
      returnFocusTo={() => (ended.current ? lineOfRun() : null)}
      onConfirm={() => (endedMeanwhile ? leaveEnded() : void cancel())}
      onCancel={endedMeanwhile ? leaveEnded : onClose}
    >
      <div aria-live="polite">
        {soFar === "loading" && <p className="m-0 mt-3 text-[12px] text-[var(--orchestr-ink-subtle)]">Looking up what it has done…</p>}
        {soFar === "unknown" && <p className={LINE}>Couldn&apos;t look up what it has done. That stays done.</p>}
        {typeof soFar === "object" && !endedMeanwhile && <SoFar run={soFar} />}
      </div>
    </ConfirmDialog>
  );
}
