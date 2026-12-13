"use client";

import { useId, useRef, useState } from "react";
import { LogOut, Trash2 } from "lucide-react";
import * as api from "@/api/client";
import type { OrgMember, OrgSummary } from "@/api/client";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { RetryLink } from "@/components/ui/retry-link";
import { SettingsRowHeader } from "@/components/ui/settings-row";
import { ROW_PADDING, SettingsList, SettingsSection } from "@/components/ui/settings-section";
import { toast } from "@/lib/toast";
import { useRetryHandBack } from "@/lib/useRetryHandBack";
import { useAuth } from "@/store/useAuth";

// A full load drops every org-scoped cache.
function leaveForPersonal() {
  api.setActiveOrgId(null);
  window.location.assign("/");
}

const CHECKING = "Checking whether you can leave…";

function ownerHold(isOwner: boolean, members: OrgMember[] | null, membersFailed: boolean): string | null {
  if (!isOwner) return null;
  if (!members) return membersFailed ? "Couldn't load the members to check you aren't the only owner. Retry them above." : CHECKING;
  return members.filter((m) => m.role === "owner").length <= 1 ? "You're the only owner. Make someone else the owner before you leave." : null;
}

function whyNotLeave(ownerWhy: string | null, checking: boolean): { why: string; retryProfile?: boolean } {
  if (ownerWhy) return { why: ownerWhy };
  return checking ? { why: CHECKING } : { why: "Couldn't confirm who you are.", retryProfile: true };
}

/** Organization → Danger zone: Leave it — once it's known you may, never as its only owner — and, for an owner, Delete it. */
export function OrgDangerZone({
  org,
  members,
  membersFailed,
  myUserId,
}: {
  org: OrgSummary;
  members: OrgMember[] | null;
  membersFailed: boolean;
  myUserId: string | null;
}) {
  const profileLoading = useAuth((s) => s.isProfileLoading);
  const loadMe = useAuth((s) => s.loadMe);
  const [leaving, setLeaving] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const leaveRow = useRef<HTMLDivElement>(null);
  const holdNote = useId();
  const isOwner = org.role === "owner";
  const ownerWhy = ownerHold(isOwner, members, membersFailed);
  const mayLeave = !ownerWhy && Boolean(myUserId);
  const { retrying, run } = useRetryHandBack(mayLeave, () => leaveRow.current);
  const hold = mayLeave ? null : whyNotLeave(ownerWhy, profileLoading && !retrying);

  const leave = async (userId: string) => {
    try {
      await api.removeOrgMember(org.id, userId);
      leaveForPersonal();
    } catch (e) {
      toast.error("Couldn't leave organization", e instanceof Error ? e.message : undefined);
    }
  };

  const remove = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await api.deleteOrg(org.id);
      toast.success("Organization deleted", org.name);
      leaveForPersonal();
    } catch (e) {
      toast.error("Couldn't delete organization", e instanceof Error ? e.message : undefined);
      setDeleting(false);
    }
  };

  return (
    <SettingsSection id="danger-zone" title="Danger zone" danger>
      <SettingsList danger>
        <div ref={leaveRow} className={`${ROW_PADDING} rounded-lg`}>
          <SettingsRowHeader
            danger
            icon={<LogOut size={16} />}
            label={`Leave ${org.name}`}
            detail="You'll lose access to its workflows. An owner or admin can invite you again."
          >
            <Button
              variant="destructive"
              size="sm"
              aria-disabled={hold ? true : undefined}
              aria-describedby={hold ? holdNote : undefined}
              className="aria-disabled:opacity-50 aria-disabled:cursor-not-allowed"
              onClick={() => !hold && myUserId && setLeaving(myUserId)}
            >
              Leave
            </Button>
          </SettingsRowHeader>
          {hold && (
            <p className="text-[11px] mt-3 mb-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
              <span id={holdNote}>{hold.why}</span>
              {hold.retryProfile && (
                <>
                  {" "}
                  <RetryLink retrying={retrying} onRetry={() => void run(loadMe)} className="text-[11px]" />
                </>
              )}
            </p>
          )}
        </div>
        {isOwner && (
          <div className={ROW_PADDING}>
            <SettingsRowHeader
              danger
              icon={<Trash2 size={16} />}
              label="Delete this organization"
              detail="Removes the organization and everyone's access. Move or delete its workflows first."
            >
              <Button variant="destructive" size="sm" onClick={() => setConfirmDelete(true)}>
                Delete
              </Button>
            </SettingsRowHeader>
          </div>
        )}
      </SettingsList>

      <ConfirmDialog
        open={leaving !== null}
        title="Leave organization?"
        message="You'll lose access to this organization's workflows and land back in your personal workspace. An owner or admin can invite you again."
        confirmLabel="Leave"
        destructive
        onConfirm={() => {
          if (leaving) void leave(leaving);
          setLeaving(null);
        }}
        onCancel={() => setLeaving(null)}
      />
      <ConfirmDialog
        open={confirmDelete}
        title={`Delete ${org.name}?`}
        message="This permanently deletes the organization and removes every member's access."
        consequence="This cannot be undone."
        nameEcho={org.name}
        confirmLabel={deleting ? "Deleting…" : "Delete organization"}
        onConfirm={() => void remove()}
        onCancel={() => !deleting && setConfirmDelete(false)}
      />
    </SettingsSection>
  );
}
