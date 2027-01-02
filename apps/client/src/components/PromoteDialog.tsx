"use client";

import { useState } from "react";
import { Rocket } from "lucide-react";
import * as api from "@/api/client";
import type { EnvironmentSummary } from "@/api/environments";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { warnSaved } from "@/lib/save-warnings";
import { toast } from "@/lib/toast";
import { releaseNote, warnOfTrigger } from "@/lib/triggerHealth";
import { useReleaseCheck } from "@/lib/useReleaseCheck";
import DiffView from "./DiffView";
import { STAYS_OFF } from "./PublishDialog";
import ReleaseAccounts from "./ReleaseAccounts";
import ReleaseBlockedNote from "./ReleaseBlockedNote";

interface PromoteDialogProps {
  workflowId: string;
  /** The listed environment being pointed; promoted by its id unless `byName`, so a rename can't redirect it. */
  environment: Pick<EnvironmentSummary, "id" | "name">;
  /** The version about to run in this environment. */
  targetVersion: number;
  targetVersionId: string;
  /** What the environment runs now (null = nothing promoted there yet). */
  currentVersion: number | null;
  /** Version id of what the environment runs now — the unambiguous from side of the diff (invariant #1). */
  currentVersionId?: string | null;
  /** Branch the target version lives on (version numbers are per-branch); undefined = main. */
  targetBranch?: string;
  /** The workflow is switched off, which promoting doesn't change. */
  off?: boolean;
  onClose: () => void;
  /** Fired after a successful promote so the parent can refetch. */
  onPromoted: () => void;
  /** Fired when the promote answers 404, so the parent can refetch what it offered. */
  onNotFound: () => void;
  /** A workflow made before workspaces has no environment rows, so it promotes by name. */
  byName?: boolean;
  /** Where focus goes on close, as the menu entry that opened it is gone. */
  returnFocusTo?: () => HTMLElement | null | undefined;
}

/** Promotion confirmation — shows the field-level diff, then moves that environment's pointer. */
export default function PromoteDialog({
  workflowId,
  environment,
  targetVersion,
  targetVersionId,
  currentVersion,
  currentVersionId,
  targetBranch,
  off = false,
  onClose,
  onPromoted,
  onNotFound,
  byName = false,
  returnFocusTo,
}: PromoteDialogProps) {
  const { name } = environment;
  const [promoting, setPromoting] = useState(false);
  const { checking, held, findings, accounts, toSet, refusedBy } = useReleaseCheck(workflowId, { environment, versionId: targetVersionId, skip: byName });
  // Compare IDENTITY, not the number: version numbers are per-branch, so promoting feature@v3 over
  // a pointer at main@v3 is a real change that a number comparison calls a no-op (invariant #1).
  const canDiff =
    currentVersion != null &&
    (currentVersionId != null ? currentVersionId !== targetVersionId : currentVersion !== targetVersion);
  const sameNumber = currentVersion === targetVersion;

  const handlePromote = async () => {
    setPromoting(true);
    try {
      const res = await api.promoteToEnvironment(
        workflowId,
        byName ? { environment: name } : { environment_id: environment.id },
        targetVersionId,
        toSet,
      );
      const done = res.switched_off
        ? `Promoted v${res.version_number} to ${res.environment}, still off`
        : `${res.environment} runs v${res.version_number}`;
      const warned = warnOfTrigger(done, res.triggers);
      if (res.warnings?.length) warnSaved(`${done}, with a warning`, res.warnings);
      else if (res.switched_off) toast.success(done, STAYS_OFF);
      else if (!warned) {
        toast.success(done, releaseNote(`Runs and triggers in ${res.environment} use this version now.`, res.triggers));
      }
      onPromoted();
    } catch (e) {
      setPromoting(false);
      if (refusedBy(e)) return;
      toast.error(`Couldn't promote to ${name}`, e instanceof Error ? e.message : undefined);
      if (e instanceof api.ApiError && e.status === 404) onNotFound();
    }
  };

  return (
    <ConfirmDialog
      open
      wide={canDiff ? "Changes" : undefined}
      lead={{ icon: <Rocket size={16} />, tone: "success" }}
      title={`Promote v${targetVersion} to ${name}`}
      message={
        canDiff ? (
          <>
            Here is exactly what {name} will start doing — the change from{" "}
            <span className="font-mono font-semibold" style={{ color: "var(--orchestr-ink)" }}>
              {sameNumber ? `the version ${name} runs now` : `v${currentVersion}`}
            </span>{" "}
            to{" "}
            <span className="font-mono font-semibold" style={{ color: "var(--orchestr-ink)" }}>
              v{targetVersion}
            </span>
            .{off && ` ${STAYS_OFF}`}
          </>
        ) : off ? (
          `This makes v${targetVersion} what ${name} runs. ${STAYS_OFF}`
        ) : (
          `${name} will start running v${targetVersion}. Its runs and triggers use it at once.`
        )
      }
      confirmLabel={promoting ? "Promoting…" : checking ? "Checking…" : `Promote to ${name}`}
      confirmDisabled={held}
      refusal={
        <>
          <ReleaseAccounts environment={findings.environment} accounts={accounts} busy={promoting} />
          <ReleaseBlockedNote {...findings} />
        </>
      }
      confirmIcon={<Rocket size={13} />}
      busy={promoting}
      onConfirm={() => void handlePromote()}
      onCancel={onClose}
      returnFocusTo={returnFocusTo}
    >
      {canDiff && (
        <DiffView
          workflowId={workflowId}
          fromVersion={currentVersion}
          toVersion={targetVersion}
          fromVersionId={currentVersionId}
          toVersionId={targetVersionId}
          toBranch={targetBranch}
        />
      )}
    </ConfirmDialog>
  );
}
