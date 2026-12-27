"use client";

import { useState } from "react";
import { Rocket } from "lucide-react";
import * as api from "@/api/client";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { warnSaved } from "@/lib/save-warnings";
import { toast } from "@/lib/toast";
import { releaseNote, warnOfTrigger } from "@/lib/triggerHealth";
import { useReleaseCheck } from "@/lib/useReleaseCheck";
import DiffView from "./DiffView";
import ReleaseAccounts from "./ReleaseAccounts";
import ReleaseBlockedNote from "./ReleaseBlockedNote";

/** What releasing a version of a switched-off workflow leaves. */
export const STAYS_OFF = "Nothing starts it until it is switched on.";

interface PublishDialogProps {
  workflowId: string;
  /** The version running now (null = nothing published yet — the first publish). */
  liveVersion: number | null;
  /** Version id of the live version — the unambiguous from side of the diff (invariant #1). */
  liveVersionId?: string | null;
  /** The version about to go live (the default-branch head). */
  latestVersion: number;
  /** Version id of the default-branch head — the unambiguous to side of the diff. */
  latestVersionId?: string | null;
  /** The workflow is switched off, which publishing doesn't change. */
  off?: boolean;
  onClose: () => void;
  /** Fired after a successful publish so the parent can refetch. */
  onPublished: (liveVersion: number) => void;
}

/** Release confirmation — shows the field-level live → latest diff, then moves the live pointer. */
export default function PublishDialog({
  workflowId,
  liveVersion,
  liveVersionId,
  latestVersion,
  latestVersionId,
  off = false,
  onClose,
  onPublished,
}: PublishDialogProps) {
  const [publishing, setPublishing] = useState(false);
  const { checking, held, findings, accounts, toSet, refusedBy } = useReleaseCheck(workflowId, {
    environment: { name: "production" },
    versionId: latestVersionId ?? undefined,
  });
  const canDiff =
    liveVersion != null &&
    (liveVersionId != null && latestVersionId != null
      ? liveVersionId !== latestVersionId
      : liveVersion < latestVersion);

  const handlePublish = async () => {
    setPublishing(true);
    try {
      const res = await api.publishWorkflow(workflowId, latestVersion, toSet);
      const done = res.switched_off ? `Published v${res.live_version}, still off` : `v${res.live_version} is live`;
      const warned = warnOfTrigger(done, res.triggers);
      if (res.warnings?.length) warnSaved(`${done}, with a warning`, res.warnings);
      else if (res.switched_off) toast.success(done, STAYS_OFF);
      else if (!warned) {
        const note = releaseNote("Runs and triggers now use this version.", res.triggers);
        toast.success(`Published v${res.live_version} — now live`, note);
      }
      onPublished(res.live_version);
    } catch (e) {
      setPublishing(false);
      if (refusedBy(e)) return;
      toast.error("Couldn't publish", e instanceof Error ? e.message : undefined);
    }
  };

  return (
    <ConfirmDialog
      open
      wide={canDiff ? "Changes" : undefined}
      lead={{ icon: <Rocket size={16} />, tone: "success" }}
      title={`Publish v${latestVersion}`}
      message={
        canDiff ? (
          <>
            Here is exactly what production will start doing — the change from live{" "}
            <span className="font-mono font-semibold" style={{ color: "var(--orchestr-ink)" }}>
              v{liveVersion}
            </span>{" "}
            to{" "}
            <span className="font-mono font-semibold" style={{ color: "var(--orchestr-ink)" }}>
              v{latestVersion}
            </span>
            .{off && ` ${STAYS_OFF}`}
          </>
        ) : off ? (
          `This makes v${latestVersion} the live version. ${STAYS_OFF}`
        ) : (
          `This makes v${latestVersion} the live version. Runs and triggers will start using it immediately.`
        )
      }
      confirmLabel={publishing ? "Publishing…" : checking ? "Checking…" : `Publish v${latestVersion}`}
      confirmDisabled={held}
      refusal={
        <>
          <ReleaseAccounts environment={findings.environment} accounts={accounts} busy={publishing} />
          <ReleaseBlockedNote {...findings} />
        </>
      }
      confirmIcon={<Rocket size={13} />}
      busy={publishing}
      onConfirm={() => void handlePublish()}
      onCancel={onClose}
    >
      {canDiff && (
        <DiffView
          workflowId={workflowId}
          fromVersion={liveVersion}
          toVersion={latestVersion}
          fromVersionId={liveVersionId}
          toVersionId={latestVersionId}
        />
      )}
    </ConfirmDialog>
  );
}
