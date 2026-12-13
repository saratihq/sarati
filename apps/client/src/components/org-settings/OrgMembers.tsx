"use client";

import { useState } from "react";
import { Crown, Trash2 } from "lucide-react";
import * as api from "@/api/client";
import type { OrgMember, OrgRole, OrgSummary } from "@/api/client";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { RetryRegion } from "@/components/ui/retry-region";
import { SETTINGS_SELECT, SettingsList, SettingsSection, SettingsSkeleton } from "@/components/ui/settings-section";
import { formatDate } from "@/lib/format";
import { toast } from "@/lib/toast";
import { useOrgs } from "@/store/useOrgs";
import { InviteForm, OrgPendingInvites, useOrgInvites, type CreatedInvite } from "./OrgInvites";
import type { useOrgMembers } from "./useOrgMembers";

const ROLE_TINT: Record<OrgRole, { bg: string; fg: string }> = {
  owner: { bg: "var(--orchestr-warning-tint)", fg: "var(--orchestr-warning)" },
  admin: { bg: "var(--orchestr-ai-tint)", fg: "var(--orchestr-ai-bright)" },
  member: { bg: "var(--orchestr-accent-tint)", fg: "var(--orchestr-ink-muted)" },
};

function RoleChip({ role }: { role: OrgRole }) {
  const tint = ROLE_TINT[role] ?? ROLE_TINT.member;
  return (
    <span className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium capitalize shrink-0" style={{ background: tint.bg, color: tint.fg }}>
      {role}
    </span>
  );
}

interface MemberRowProps {
  member: OrgMember;
  isSelf: boolean;
  myRole: OrgRole;
  onRole: (role: OrgRole) => void;
  onTransfer: () => void;
  onRemove: () => void;
}

function MemberRow({ member: m, isSelf, myRole, onRole, onTransfer, onRemove }: MemberRowProps) {
  const isOwner = myRole === "owner";
  const canManage = isOwner || myRole === "admin";
  const other = !isSelf && m.role !== "owner";
  return (
    <li className="px-5 py-3.5 max-[560px]:px-4 flex flex-wrap items-center gap-x-3 gap-y-2">
      <div
        aria-hidden
        className="w-8 h-8 rounded-lg flex items-center justify-center text-xs font-semibold shrink-0 max-[560px]:hidden"
        style={{ background: "var(--orchestr-accent-tint-strong)", color: "var(--orchestr-ink)" }}
      >
        {(m.name?.charAt(0) || m.email.charAt(0) || "?").toUpperCase()}
      </div>
      <div className="flex-[1_1_180px] min-w-0">
        <p className="text-[13px] font-medium truncate m-0" style={{ color: "var(--orchestr-ink)" }}>
          {m.name || m.email}
          {isSelf && (
            <span className="font-normal" style={{ color: "var(--orchestr-ink-subtle)" }}>
              {" "}
              (you)
            </span>
          )}
        </p>
        <p className="text-[11px] truncate m-0 mt-0.5" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {m.email} · joined {formatDate(m.joined_at)}
        </p>
      </div>
      <div className="flex items-center gap-1 ml-auto">
        {isOwner && other ? (
          <select value={m.role} onChange={(e) => onRole(e.target.value as OrgRole)} className={`${SETTINGS_SELECT} !py-1`} aria-label={`Role of ${m.email}`}>
            <option value="admin">admin</option>
            <option value="member">member</option>
          </select>
        ) : (
          <RoleChip role={m.role} />
        )}
        {isOwner && other && (
          <Button variant="ghost" size="sm" aria-label={`Make ${m.email} the owner`} onClick={onTransfer}>
            <Crown size={12} />
            <span className="max-[560px]:hidden">Make owner</span>
          </Button>
        )}
        {canManage && other && (
          <Button variant="ghost" size="icon-sm" aria-label={`Remove ${m.email}`} title="Remove" onClick={onRemove}>
            <Trash2 size={13} style={{ color: "var(--orchestr-danger)" }} />
          </Button>
        )}
      </div>
    </li>
  );
}

/** Organization → Members: invite by email, everyone in it, and the invites still waiting — the last two for an owner or admin. */
export function OrgMembers({
  org,
  myUserId,
  members: { members, error, reload },
}: {
  org: OrgSummary;
  myUserId: string | null;
  members: ReturnType<typeof useOrgMembers>;
}) {
  const fetchOrgs = useOrgs((s) => s.fetchOrgs);
  const canManage = org.role === "owner" || org.role === "admin";
  const invites = useOrgInvites(org.id, canManage);
  const [created, setCreated] = useState<CreatedInvite | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<OrgMember | null>(null);
  const [confirmTransfer, setConfirmTransfer] = useState<OrgMember | null>(null);

  const changeRole = async (member: OrgMember, role: OrgRole) => {
    try {
      await api.updateOrgMemberRole(org.id, member.user_id, role);
      toast.success("Role updated", `${member.email} is now ${role}`);
      await reload();
    } catch (e) {
      toast.error("Role change failed", e instanceof Error ? e.message : undefined);
    }
  };

  const removeMember = async (member: OrgMember) => {
    try {
      await api.removeOrgMember(org.id, member.user_id);
      toast.success("Member removed", member.email);
      await reload();
    } catch (e) {
      toast.error("Remove failed", e instanceof Error ? e.message : undefined);
    }
  };

  const transferOwnership = async (member: OrgMember) => {
    try {
      await api.transferOrgOwnership(org.id, member.user_id);
      toast.success("Ownership transferred", `${member.email} is now the owner`);
      await Promise.all([reload(), fetchOrgs({ force: true })]);
    } catch (e) {
      toast.error("Transfer failed", e instanceof Error ? e.message : undefined);
    }
  };

  return (
    <SettingsSection id="members" title="Members">
      {canManage && (
        <InviteForm
          org={org}
          created={created}
          onInvited={(made) => {
            if (made) setCreated(made);
            void invites.reload();
          }}
        />
      )}
      <RetryRegion error={error} onRetry={reload}>
        {members === null ? (
          <SettingsSkeleton label="Loading the members" rows={3} />
        ) : (
          <SettingsList as="ul">
            {members.map((m) => (
              <MemberRow
                key={m.user_id}
                member={m}
                isSelf={m.user_id === myUserId}
                myRole={org.role}
                onRole={(role) => void changeRole(m, role)}
                onTransfer={() => setConfirmTransfer(m)}
                onRemove={() => setConfirmRemove(m)}
              />
            ))}
          </SettingsList>
        )}
      </RetryRegion>
      {canManage && (
        <OrgPendingInvites
          org={org}
          {...invites}
          onRevoked={(invite) => {
            if (created?.email === invite.email) setCreated(null);
          }}
        />
      )}

      <ConfirmDialog
        open={confirmRemove !== null}
        title="Remove member?"
        message={`${confirmRemove?.email ?? ""} will immediately lose access to this organization's workflows.`}
        confirmLabel="Remove"
        destructive
        onConfirm={() => {
          if (confirmRemove) void removeMember(confirmRemove);
          setConfirmRemove(null);
        }}
        onCancel={() => setConfirmRemove(null)}
      />
      <ConfirmDialog
        open={confirmTransfer !== null}
        title="Transfer ownership?"
        message={`${confirmTransfer?.email ?? ""} will become the owner and you'll step down to admin. Only an owner can manage roles and transfer ownership — you won't be able to undo this yourself.`}
        confirmLabel="Transfer ownership"
        destructive
        onConfirm={() => {
          if (confirmTransfer) void transferOwnership(confirmTransfer);
          setConfirmTransfer(null);
        }}
        onCancel={() => setConfirmTransfer(null)}
      />
    </SettingsSection>
  );
}
