import type { ConnectedAgent } from "@/api/client";

/** Where an agent says it lives, when its client id is an address. */
export function agentHost(clientId: string | null): string | null {
  try {
    return new URL(clientId ?? "").hostname || null;
  } catch {
    return null;
  }
}

/** The name an agent gave itself, or where it said it lives when it gave none. */
export function agentName(agent: Pick<ConnectedAgent, "client_name" | "client_id">): string {
  return agent.client_name || agentHost(agent.client_id) || "Unnamed assistant";
}
