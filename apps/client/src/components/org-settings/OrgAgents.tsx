"use client";

import { useCallback, useId, useState } from "react";
import { Bot } from "lucide-react";
import * as api from "@/api/client";
import type { OrgSummary, WorkspaceAgent } from "@/api/client";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { RetryRegion } from "@/components/ui/retry-region";
import { SettingsRowHeader, SettingsRowLine } from "@/components/ui/settings-row";
import { ROW_PADDING, SettingsList, SettingsSection } from "@/components/ui/settings-section";
import { Switch } from "@/components/ui/switch";
import { formatDate } from "@/lib/format";
import { teamAgentDoes } from "@/lib/teamAgent";
import { toast } from "@/lib/toast";
import { useKeptSwitch } from "@/lib/useKeptSwitch";

const nameOf = (agent: WorkspaceAgent): string => agent.name || "Unnamed assistant";

function AgentRow({ agent, onRevoke }: { agent: WorkspaceAgent; onRevoke: () => void }) {
  const whose = `${agent.user_name}’s`;
  return (
    <li className={ROW_PADDING}>
      <SettingsRowHeader
        icon={<Bot size={16} />}
        label={nameOf(agent)}
        detail={
          <>
            <span className="block text-[11px]">{[`${whose} assistant`, ...teamAgentDoes(agent.scopes, "their own")].join(" · ")}</span>
            <span className="block text-[11px] mt-0.5">
              {agent.last_used_at ? `last used ${formatDate(agent.last_used_at)}` : `connected ${formatDate(agent.connected_at)}, never used`}
            </span>
          </>
        }
      >
        {agent.can_revoke && (
          <Button variant="ghost" size="sm" aria-label={`Revoke ${whose} assistant ${nameOf(agent)}`} onClick={onRevoke}>
            Revoke
          </Button>
        )}
      </SettingsRowHeader>
    </li>
  );
}

/** Whether members may let agents work here: an owner's or admin's switch, and to a member a line while it is off. */
function AgentsSwitch({
  canManage,
  on,
  saving,
  failed,
  onTurn,
}: {
  canManage: boolean;
  on: boolean;
  saving: boolean;
  failed: string | null;
  onTurn: (on: boolean) => void;
}) {
  const id = useId();
  if (!canManage) {
    return on ? null : (
      <li className={`${ROW_PADDING} text-xs`} style={{ color: "var(--orchestr-ink-muted)" }}>
        An owner or admin has turned assistants off here. Each works again once they are turned back on.
      </li>
    );
  }
  return (
    <li className={`${ROW_PADDING} flex items-center justify-between gap-4`}>
      <div className="min-w-0">
        <label htmlFor={id} className="text-sm font-medium" style={{ color: "var(--orchestr-ink)" }}>
          Members may let assistants work here
        </label>
        <SettingsRowLine failed={failed !== null} className="text-xs mt-0.5 m-0">
          {failed !== null
            ? `Couldn't save that. ${failed}`
            : on
                ? "Turn this off to stop every assistant here. Runs already started carry on."
                : "Every assistant here is stopped until you turn this on again. Runs already started carry on."}
        </SettingsRowLine>
      </div>
      <Switch id={id} checked={on} pending={saving} onCheckedChange={onTurn} />
    </li>
  );
}

function revokeMessage(agent: WorkspaceAgent, myUserId: string | null, on: boolean): string {
  const who = agent.user_id === myUserId ? "You" : agent.user_name;
  return `"${nameOf(agent)}" will stop working immediately. Runs it started carry on, and its branches and reviews stay. ${who} can let it in again${on ? "" : " once assistants are turned on again"}.`;
}

/** Organization → Assistants: those members let work here, seen by every member, with the switch that stops them all and Revoke for whoever may; nothing at all while the workspace is closed to agents and has none. */
export function OrgAgents({ org, myUserId }: { org: OrgSummary; myUserId: string | null }) {
  const canManage = org.role === "owner" || org.role === "admin";
  const load = useCallback(async () => {
    const { open, paused, agents } = await api.listWorkspaceAgents(org.id);
    return { on: !paused, open, agents };
  }, [org.id]);
  const save = async (on: boolean) => ({ on: !(await api.setWorkspaceAgentsPaused(org.id, !on)).paused });
  const { kept, on, saving, error, read, failed, turn } = useKeptSwitch(load, save);
  const [confirmRevoke, setConfirmRevoke] = useState<WorkspaceAgent | null>(null);

  if (kept === null ? error === null : !kept.open && kept.agents.length === 0) return null;

  const revoke = async (agent: WorkspaceAgent) => {
    try {
      await api.revokeWorkspaceAgent(org.id, agent.id);
      toast.success(`Revoked "${nameOf(agent)}"`);
      await read();
    } catch (e) {
      toast.error("Couldn't revoke assistant", e instanceof Error ? e.message : undefined);
    }
  };

  return (
    <SettingsSection id="agents" title="Assistants" description="AI assistants that members let work here. None of them can merge or publish.">
      <RetryRegion error={error} onRetry={read}>
        {kept && (
          <SettingsList as="ul">
            <AgentsSwitch canManage={canManage} on={on} saving={saving} failed={failed} onTurn={(next) => void turn(next)} />
            {kept.agents.map((agent) => (
              <AgentRow key={agent.id} agent={agent} onRevoke={() => setConfirmRevoke(agent)} />
            ))}
            {kept.agents.length === 0 && (
              <li className={`${ROW_PADDING} text-xs`} style={{ color: "var(--orchestr-ink-subtle)" }}>
                None yet. An assistant shows here once a member lets it work in {org.name}.
              </li>
            )}
          </SettingsList>
        )}
      </RetryRegion>

      <ConfirmDialog
        open={confirmRevoke !== null}
        title="Revoke assistant?"
        message={confirmRevoke ? revokeMessage(confirmRevoke, myUserId, on) : ""}
        confirmLabel="Revoke"
        destructive
        onConfirm={() => {
          if (confirmRevoke) void revoke(confirmRevoke);
          setConfirmRevoke(null);
        }}
        onCancel={() => setConfirmRevoke(null)}
      />
    </SettingsSection>
  );
}
