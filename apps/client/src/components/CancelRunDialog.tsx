"use client";

import { useEffect, useRef, useState } from "react";
import * as api from "@/api/client";
import type { ListedRun, RunDetail } from "@/api/client";
import { firstFew, isActive, runSoFar, type RunSoFar } from "@/lib/runSoFar";
import { toast } from "@/lib/toast";
import { useApprovals } from "@/store/useApprovals";
import { ConfirmDialog } from "./ui/confirm-dialog";

const READ_AGAIN_MS = 3000;
const LINE = "m-0 mt-3 text-[12px] leading-relaxed text-[var(--orchestr-ink-muted)]";

const quoted = (names: string[]): string => firstFew(names.map((name) => `“${name}”`), 3).join(", ");

const staysDone = (names: string[]): string => `What ${names.length > 1 ? "they have" : "it has"} already done stays done.`;

function nothingDone({ failed, replayed }: RunSoFar): string {
  if (failed.length > 0) return `Failed, and the run went on: ${quoted(failed)}.`;
  return replayed ? "It has only replayed pinned data so far." : "No step has finished yet.";
}

/** What the run has done, and what cancelling it does to the rest. */
function SoFar({ run }: { run: RunDetail }) {
  if (!isActive(run.status)) return <p className={LINE}>It has ended in the meantime.</p>;
  if (run.dry_run) return <p className={LINE}>It is a dry run, so it has sent nothing.</p>;
  const soFar = runSoFar(run);
  const { done, underWay, closing, calling } = soFar;
  const rest = [
    underWay.length > 0 && `Under way: ${quoted(underWay)}. ${staysDone(underWay)}`,
    closing.length > 0 && `Stops waiting for a decision: ${quoted(closing)}.`,
    calling.length > 0 && `Cancelled with it: the workflow${calling.length > 1 ? "s" : ""} ${quoted(calling)}. ${staysDone(calling)}`,
  ].filter((line) => line !== false);
  return (
    <div className="mt-3 flex flex-col gap-2 text-[12px] leading-relaxed text-[var(--orchestr-ink-muted)]">
      {done.length === 0 ? (
        <p className="m-0">{nothingDone(soFar)}</p>
      ) : (
        <div className="rounded-lg py-2 px-3 bg-[var(--orchestr-accent-tint)]">
          <p className="m-0 mb-1 font-semibold text-[var(--orchestr-ink)]" id="cancel-run-done">
            Done, and stays done
          </p>
          <ul className="m-0 p-0 list-none" aria-labelledby="cancel-run-done">
            {firstFew(done).map((name) => (
              <li key={name} className="wrap-anywhere">
                {name}
              </li>
            ))}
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

  const cancel = async () => {
    setBusy(true);
    try {
      const { status } = await api.cancelRun(run.id);
      if (status === "cancelled") toast.success("Run cancelled");
      else toast.info("The run had already ended", ENDED[status]);
      ended.current = true;
      void useApprovals.getState().fetchWaiting();
      onCancelled();
    } catch (e) {
      toast.error("Couldn't cancel the run", e instanceof Error ? e.message : undefined);
      setBusy(false);
    }
  };

  return (
    <ConfirmDialog
      open
      title="Cancel this run?"
      message="It stops at its next step, and can't be carried on from there."
      destructive
      confirmLabel={busy ? "Cancelling…" : "Cancel run"}
      cancelLabel="Keep it running"
      confirmDisabled={soFar === "loading"}
      busy={busy}
      growsUp
      returnFocusTo={() => (ended.current ? lineOfRun() : null)}
      onConfirm={() => void cancel()}
      onCancel={onClose}
    >
      <div aria-live="polite">
        {soFar === "loading" && <p className="m-0 mt-3 text-[12px] text-[var(--orchestr-ink-subtle)]">Looking up what it has done…</p>}
        {soFar === "unknown" && <p className={LINE}>Couldn&apos;t look up what it has done. That stays done.</p>}
        {typeof soFar === "object" && <SoFar run={soFar} />}
      </div>
    </ConfirmDialog>
  );
}
