"use client";

import { useCallback, useEffect, useState } from "react";
import { Bot } from "lucide-react";
import * as api from "@/api/client";
import type { ConnectedAgent } from "@/api/client";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { RetryRegion } from "@/components/ui/retry-region";
import { SettingsRowHeader } from "@/components/ui/settings-row";
import { ROW_PADDING, SettingsCard, SettingsList, SettingsSection, SettingsSkeleton } from "@/components/ui/settings-section";
import { agentName } from "@/lib/agentName";
import { scopeLabel } from "@/lib/apiKeyScopes";
import { formatDate } from "@/lib/format";
import { CHOICE_TITLE, choiceOf } from "@/lib/mcpConnect";
import { teamAgentDoes } from "@/lib/teamAgent";
import { toast } from "@/lib/toast";

const mayDo = ({ scopes, workspace }: ConnectedAgent): string => {
  if (workspace) {
    const where = `Works in ${workspace.name}${workspace.agents_paused ? ", where assistants are turned off now" : ""}`;
    return [where, ...teamAgentDoes(scopes, "your")].join(" · ");
  }
  const choice = choiceOf(scopes);
  return ["Works in Personal", ...(choice ? [CHOICE_TITLE[choice]] : scopes.map(scopeLabel))].join(" · ");
};

function AgentList({ agents, onRevoke }: { agents: ConnectedAgent[]; onRevoke: (agent: ConnectedAgent) => void }) {
  if (agents.length === 0) {
    return (
      <SettingsCard>
        <p className="text-xs m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          None yet. An assistant that signs in to Sarati, rather than use a key, shows here once you approve it.
        </p>
      </SettingsCard>
    );
  }
  return (
    <SettingsList as="ul">
      {agents.map((agent) => (
        <li key={agent.id} className={ROW_PADDING}>
          <SettingsRowHeader
            icon={<Bot size={16} />}
            label={agentName(agent)}
            detail={
              <>
                <span className="block text-[11px]">{mayDo(agent)}</span>
                <span className="block text-[11px] mt-0.5">
                  {agent.last_used_at ? `last used ${formatDate(agent.last_used_at)}` : `connected ${formatDate(agent.created_at)}, never used`}
                </span>
              </>
            }
          >
            <Button variant="ghost" size="sm" aria-label={`Revoke ${agentName(agent)}`} onClick={() => onRevoke(agent)}>
              Revoke
            </Button>
          </SettingsRowHeader>
        </li>
      ))}
    </SettingsList>
  );
}

/** Keys → Connected assistants: the agents you approved when they signed in, what each may do, and Revoke. */
export default function ConnectedAgentsSettings() {
  const [agents, setAgents] = useState<ConnectedAgent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<ConnectedAgent | null>(null);

  const load = useCallback(async () => {
    try {
      setAgents((await api.listConnectedAgents()).connected_agents);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load your connected assistants");
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the mount fetch; state is set after its await
    void load();
  }, [load]);

  const revoke = async (agent: ConnectedAgent) => {
    try {
      await api.disconnectAgent(agent.id);
      toast.success(`Revoked "${agentName(agent)}"`);
      await load();
    } catch (e) {
      toast.error("Couldn't revoke assistant", e instanceof Error ? e.message : undefined);
    }
  };

  return (
    <SettingsSection
      id="connected-agents"
      title="Connected assistants"
      description="Assistants you approved when they signed in. Each works in your name until you revoke it."
    >
      <RetryRegion error={error} onRetry={load}>
        {agents === null ? <SettingsSkeleton label="Loading your connected assistants" /> : <AgentList agents={agents} onRevoke={setConfirmRevoke} />}
      </RetryRegion>

      <ConfirmDialog
        open={confirmRevoke !== null}
        title="Revoke assistant?"
        message={`"${confirmRevoke ? agentName(confirmRevoke) : ""}" will stop working immediately. To use it again, approve it when it next signs in.`}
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
