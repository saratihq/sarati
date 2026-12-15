"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, Copy, X } from "lucide-react";
import * as api from "@/api/client";
import type { OrgInvite, OrgRole, OrgSummary } from "@/api/client";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { usePagePrimary } from "@/components/ui/primary-action";
import { RetryRegion } from "@/components/ui/retry-region";
import { SETTINGS_INPUT, SETTINGS_SELECT, SettingsCard, SettingsList } from "@/components/ui/settings-section";
import { authErrorOf } from "@/lib/authErrors";
import { formatDate } from "@/lib/format";
import { toast } from "@/lib/toast";
import { useLocalAuthStatus } from "@/lib/useLocalAuthStatus";
import { copyLink, inviteButtonLabel, inviteOutcome, joinLinkFor } from "./invites";

/** The invite the form last made: to whom, its link, and whether it was emailed. */
export interface CreatedInvite {
  email: string;
  link: string;
  emailed: boolean;
}

function CreatedInviteCard({ created, emailDelivery }: { created: CreatedInvite; emailDelivery: boolean }) {
  const outcome = inviteOutcome(created.emailed, emailDelivery);
  return (
    <div
      className="mt-3 rounded-lg px-3 py-2.5 flex items-center gap-2"
      style={{
        background: outcome.failed ? "var(--orchestr-warning-tint)" : "var(--orchestr-success-tint)",
        border: "1px solid var(--orchestr-line)",
      }}
      data-testid="invite-link"
    >
      {outcome.failed ? (
        <AlertTriangle size={13} className="shrink-0" style={{ color: "var(--orchestr-warning)" }} />
      ) : (
        <Check size={13} className="shrink-0" style={{ color: "var(--orchestr-success)" }} />
      )}
      <div className="flex-1 min-w-0">
        <p className="text-[11px] m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
          {outcome.lead} <span style={{ color: "var(--orchestr-ink)" }}>{created.email}</span>
          {outcome.tail}
        </p>
        <p className="text-xs font-mono truncate m-0 mt-0.5" style={{ color: "var(--orchestr-ink)" }}>
          {created.link}
        </p>
      </div>
      <Button variant="secondary" size="sm" onClick={() => void copyLink(created.link)}>
        <Copy size={12} />
        Copy
      </Button>
    </div>
  );
}

function PendingInvites({ invites, onRevoke }: { invites: OrgInvite[]; onRevoke: (invite: OrgInvite) => void }) {
  return (
    <>
      <p className="text-[11px] font-semibold uppercase tracking-wider m-0 mb-2" style={{ color: "var(--orchestr-ink-subtle)" }}>
        Pending invites
      </p>
      <SettingsList as="ul">
        {invites.map((inv) => (
          <li key={inv.id} className="px-5 py-3 max-[560px]:px-4 flex items-center gap-2">
            <div className="flex-1 min-w-0">
              <p className="text-[13px] truncate m-0" style={{ color: "var(--orchestr-ink)" }}>
                {inv.email}
              </p>
              <p className="text-[11px] m-0 mt-0.5" style={{ color: "var(--orchestr-ink-subtle)" }}>
                <span className="capitalize">{inv.role}</span>
                {inv.expires_at ? ` · expires ${formatDate(inv.expires_at)}` : ""}
              </p>
            </div>
            {inv.token && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Copy invite link for ${inv.email}`}
                title="Copy link"
                onClick={() => void copyLink(joinLinkFor(inv.token!))}
              >
                <Copy size={13} />
              </Button>
            )}
            <Button variant="ghost" size="icon-sm" aria-label={`Revoke invite for ${inv.email}`} title="Revoke" onClick={() => onRevoke(inv)}>
              <X size={13} style={{ color: "var(--orchestr-danger)" }} />
            </Button>
          </li>
        ))}
      </SettingsList>
    </>
  );
}

/** An organization's waiting invites, null while loading; read only when `canManage`, as only an owner or admin may. */
export function useOrgInvites(orgId: string, canManage: boolean) {
  const [invites, setInvites] = useState<OrgInvite[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!canManage) return;
    try {
      setInvites((await api.listOrgInvites(orgId)).invites);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load the pending invites");
    }
  }, [orgId, canManage]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the mount fetch; state is set after its await
    void reload();
  }, [reload]);

  return { invites, error, reload };
}

/** Members → Invite by email: the form, and what became of `created`, the invite it last made; `onInvited` hears of each new one. */
export function InviteForm({
  org,
  created,
  onInvited,
}: {
  org: OrgSummary;
  created: CreatedInvite | null;
  onInvited: (created: CreatedInvite | null) => void;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<OrgRole>("member");
  const [inviting, setInviting] = useState(false);
  const emailDelivery = useLocalAuthStatus().status?.email_delivery === true;
  const primary = usePagePrimary();

  const send = async () => {
    const address = email.trim();
    if (!address || inviting) return;
    setInviting(true);
    try {
      const invite = await api.createOrgInvite(org.id, address, role);
      const made = invite.token ? { email: address, link: joinLinkFor(invite.token), emailed: invite.emailed === true } : null;
      if (!made) toast.error("Invite created, but no link returned", "The service response had no token.");
      else if (made.emailed) toast.success("Invite emailed", `Sent to ${address}`);
      else await copyLink(made.link);
      setEmail("");
      onInvited(made);
    } catch (e) {
      if (e instanceof api.ApiError && e.code === "invite_limit") {
        const limit = authErrorOf(e);
        toast.error(limit.title, limit.body);
      } else {
        toast.error("Invite failed", e instanceof Error ? e.message : undefined);
      }
    } finally {
      setInviting(false);
    }
  };

  return (
    <form
      className="mb-3"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <SettingsCard>
        <label htmlFor="invite-email" className="block text-xs font-medium mb-1.5" style={{ color: "var(--orchestr-ink-muted)" }}>
          Invite by email
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <input
            id="invite-email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            type="email"
            placeholder="teammate@company.com"
            autoComplete="off"
            className={`${SETTINGS_INPUT} flex-[1_1_200px]`}
          />
          <select value={role} onChange={(e) => setRole(e.target.value as OrgRole)} className={SETTINGS_SELECT} aria-label="Invite role">
            <option value="member">member</option>
            <option value="admin">admin</option>
          </select>
          <Button type="submit" variant={primary} size="sm" className="h-9" disabled={!email.trim()} focusableWhenDisabled pending={inviting}>
            {inviteButtonLabel(emailDelivery, inviting)}
          </Button>
        </div>
        <p className="text-[11px] mt-2 mb-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {emailDelivery
            ? "We'll email your teammate an invite, and show you its link to share too. Only an account with that email can use it."
            : "Creating an invite gives you a link to share with your teammate. Only an account with that email can use it."}
        </p>
        {created && <CreatedInviteCard created={created} emailDelivery={emailDelivery} />}
      </SettingsCard>
    </form>
  );
}

/** The invites to `org` still waiting to be used, each with its link to copy and a revoke; `onRevoked` hears of each revoke. */
export function OrgPendingInvites({
  org,
  invites,
  error,
  reload,
  onRevoked,
}: { org: OrgSummary; onRevoked: (invite: OrgInvite) => void } & ReturnType<typeof useOrgInvites>) {
  const [confirmRevoke, setConfirmRevoke] = useState<OrgInvite | null>(null);

  const revoke = async (invite: OrgInvite) => {
    try {
      await api.revokeOrgInvite(org.id, invite.id);
      toast.success("Invite revoked", invite.email);
      onRevoked(invite);
      await reload();
    } catch (e) {
      toast.error("Revoke failed", e instanceof Error ? e.message : undefined);
    }
  };

  return (
    <>
      <RetryRegion error={error} onRetry={reload} className="mt-6 empty:hidden">
        {invites && invites.length > 0 && <PendingInvites invites={invites} onRevoke={setConfirmRevoke} />}
      </RetryRegion>
      <ConfirmDialog
        open={confirmRevoke !== null}
        title="Revoke invite?"
        message={`The invite link sent to ${confirmRevoke?.email ?? ""} will stop working, and they won't be able to join with it.`}
        confirmLabel="Revoke invite"
        destructive
        onConfirm={() => {
          if (confirmRevoke) void revoke(confirmRevoke);
          setConfirmRevoke(null);
        }}
        onCancel={() => setConfirmRevoke(null)}
      />
    </>
  );
}
