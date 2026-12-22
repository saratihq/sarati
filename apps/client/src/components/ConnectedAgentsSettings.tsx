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
import { scopeLabel } from "@/lib/apiKeyScopes";
import { formatDate } from "@/lib/format";
import { CHOICE_TITLE, choiceOf } from "@/lib/mcpConnect";
import { toast } from "@/lib/toast";
import { orgLabel } from "@/store/useOrgs";

/** The name an agent gave itself, or where it said it lives when it gave none. */
export function agentName(agent: Pick<ConnectedAgent, "client_name" | "client_id">): string {
  if (agent.client_name) return agent.client_name;
  try {
    return new URL(agent.client_id).hostname;
  } catch {
    return "Unnamed agent";
  }
}

const mayDo = (scopes: readonly string[]): string => {
  const choice = choiceOf(scopes);
  return choice ? CHOICE_TITLE[choice] : scopes.map(scopeLabel).join(" · ");
};

function AgentList({ agents, onRevoke }: { agents: ConnectedAgent[]; onRevoke: (agent: ConnectedAgent) => void }) {
  if (agents.length === 0) {
    return (
      <SettingsCard>
        <p className="text-xs m-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          None yet. An agent that signs in to Sarati, rather than use a key, shows here once you approve it.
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
                <span className="block text-[11px]">
                  {mayDo(agent.scopes)} · {orgLabel({ is_personal: agent.personal, name: agent.org_name })}
                </span>
                <span className="block text-[11px] mt-0.5">
                  connected {formatDate(agent.created_at)} ·{" "}
                  {agent.last_used_at ? `last used ${formatDate(agent.last_used_at)}` : "never used"}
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

/** Keys → Connected agents: the agents you approved when they signed in, what each may do and where, and Revoke. */
export default function ConnectedAgentsSettings() {
  const [agents, setAgents] = useState<ConnectedAgent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<ConnectedAgent | null>(null);

  const load = useCallback(async () => {
    try {
      setAgents((await api.listConnectedAgents()).connected_agents);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load your connected agents");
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
      toast.error("Couldn't revoke agent", e instanceof Error ? e.message : undefined);
    }
  };

  return (
    <SettingsSection
      id="connected-agents"
      title="Connected agents"
      description="Agents you approved when they signed in. Each acts as you, in the workspace you chose, until you revoke it."
    >
      <RetryRegion error={error} onRetry={load}>
        {agents === null ? <SettingsSkeleton label="Loading your connected agents" /> : <AgentList agents={agents} onRevoke={setConfirmRevoke} />}
      </RetryRegion>

      <ConfirmDialog
        open={confirmRevoke !== null}
        title="Revoke agent?"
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
