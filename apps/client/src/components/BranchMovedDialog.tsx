"use client";

import { useState } from "react";
import { GitBranch } from "lucide-react";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SaratiLoader } from "./SaratiLogo";
import { useWorkflow, type SaveOutcome } from "@/store/useWorkflow";

const working = (
  <span aria-hidden className="inline-flex">
    <SaratiLoader size={13} />
  </span>
);

/**
 * Optimistic-concurrency conflict dialog for a 409 `branch_moved` commit: rebase onto
 * the moved head or discard. Escape/backdrop keeps the local edits — never a silent retry or overwrite.
 */
export function BranchMovedDialog({ onResolved }: { onResolved?: (saved?: SaveOutcome) => void } = {}) {
  const branchMoved = useWorkflow((s) => s.branchMoved);
  const rebaseOntoHead = useWorkflow((s) => s.rebaseOntoHead);
  const discardAndLoadHead = useWorkflow((s) => s.discardAndLoadHead);
  const dismiss = useWorkflow((s) => s.dismissBranchMoved);
  // Which resolution is running; holds both so the two async paths never overlap.
  const [pending, setPending] = useState<"rebase" | "discard" | null>(null);

  if (!branchMoved) return null;

  // A resolution succeeded iff branchMoved is cleared: both store actions leave it set on failure.
  const resolvedOk = () => useWorkflow.getState().branchMoved === null;
  const runRebase = async () => {
    setPending("rebase");
    try {
      const saved = await rebaseOntoHead();
      if (saved?.kind !== "left" && resolvedOk()) onResolved?.(saved);
    } finally {
      setPending(null);
    }
  };
  const runDiscard = async () => {
    setPending("discard");
    try {
      await discardAndLoadHead();
      if (resolvedOk()) onResolved?.();
    } finally {
      setPending(null);
    }
  };

  return (
    <ConfirmDialog
      open
      alert
      lead={{ icon: <GitBranch size={17} />, tone: "warning" }}
      title="This branch moved on"
      message={
        <>
          Someone committed while you were editing — the latest is now{" "}
          <span className="font-semibold" style={{ color: "var(--orchestr-ink)" }}>
            v{branchMoved.currentHeadVersionNumber}
          </span>
          . Rebase to replay your changes on top of it, or discard your changes and load the latest. Your edits are
          still here either way until you choose.
        </>
      }
      confirmLabel={pending === "rebase" ? "Rebasing…" : "Rebase onto latest"}
      confirmIcon={pending === "rebase" && working}
      onConfirm={() => void runRebase()}
      cancelLabel={null}
      onCancel={dismiss}
      alt={{
        label: pending === "discard" ? <>{working} Discarding…</> : "Discard my changes",
        onClick: () => void runDiscard(),
        destructive: true,
        running: pending === "discard",
      }}
      busy={pending !== null}
    />
  );
}
