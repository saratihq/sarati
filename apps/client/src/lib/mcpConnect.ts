/** What a key for an agent may do: build workflows with it, or only call the published ones. */
export type AgentChoice = "build" | "invoke";

/** Whether `value` names a choice. */
export const isAgentChoice = (value: unknown): value is AgentChoice => value === "build" || value === "invoke";

/** The scopes each choice's key carries. */
export const CHOICE_SCOPES: Record<AgentChoice, readonly string[]> = {
  build: ["workflow:read", "workflow:write", "run:dry"],
  invoke: ["workflow:invoke"],
};

/** What each choice reads, wherever a person makes it or sees it made. */
export const CHOICE_TITLE: Record<AgentChoice, string> = { build: "Build with your assistant", invoke: "Only call my workflow tools" };

/** The choice `scopes` are exactly, or null for any other mix. */
export function choiceOf(scopes: readonly string[]): AgentChoice | null {
  const held = [...scopes].sort().join(" ");
  const choices = Object.keys(CHOICE_SCOPES) as AgentChoice[];
  return choices.find((choice) => [...CHOICE_SCOPES[choice]].sort().join(" ") === held) ?? null;
}

const CHOICE_NAME: Record<AgentChoice, string> = { build: "Assistant", invoke: "Workflow tools" };

/** An MCP client the dialog writes setup for. */
export type AgentClient = "claude-code" | "cursor" | "other";

/** This Sarati's MCP endpoint. */
export const mcpAddress = (baseUrl: string): string => `${baseUrl}/mcp`;

/** The setup `client` takes, with `key` as the API key: the commands docs/agents/mcp.md gives. */
export function clientSetup(client: AgentClient, baseUrl: string, key: string): string {
  const address = mcpAddress(baseUrl);
  if (client === "claude-code") {
    return `claude mcp add --transport http --scope user sarati ${address} --header "Authorization: Bearer ${key}"`;
  }
  if (client === "cursor") {
    return `{
  "mcpServers": {
    "sarati": {
      "url": ${JSON.stringify(address)},
      "headers": { "Authorization": ${JSON.stringify(`Bearer ${key}`)} }
    }
  }
}`;
  }
  return `{
  "mcpServers": {
    "sarati": {
      "command": "npx",
      "args": ["-y", "sarati-mcp"],
      "env": {
        "SARATI_BASE_URL": ${JSON.stringify(baseUrl)},
        "SARATI_API_KEY": ${JSON.stringify(key)}
      }
    }
  }
}`;
}

/** The setup `client` takes to sign in to `resource` from the agent, with no key: the commands docs/agents/mcp.md gives. */
export function signInSetup(client: AgentClient, resource: string): string {
  if (client === "claude-code") return `claude mcp add --transport http --scope user sarati ${resource}\nclaude mcp login sarati`;
  if (client === "cursor") {
    return `{
  "mcpServers": {
    "sarati": { "url": ${JSON.stringify(resource)} }
  }
}`;
  }
  return resource;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** A key name for `choice` made at `at`, e.g. "Assistant · Dec 20, 14:32:05", told apart from every name in `taken`. */
export function agentKeyName(choice: AgentChoice, at: Date, taken: ReadonlySet<string> = new Set()): string {
  const day = at.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const name = `${CHOICE_NAME[choice]} · ${day}, ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
  if (!taken.has(name)) return name;
  let n = 2;
  while (taken.has(`${name} (${n})`)) n++;
  return `${name} (${n})`;
}
