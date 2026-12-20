import { apiBaseUrl } from "@/lib/config";

/** What a key for an agent may do: build workflows with it, or only call the published ones. */
export type AgentChoice = "build" | "invoke";

/** The scopes each choice's key carries. */
export const CHOICE_SCOPES: Record<AgentChoice, readonly string[]> = {
  build: ["workflow:read", "workflow:write", "run:dry"],
  invoke: ["workflow:invoke"],
};

const CHOICE_NAME: Record<AgentChoice, string> = { build: "Build agent", invoke: "Workflow tools" };

/** An MCP client the dialog writes setup for. */
export type AgentClient = "claude-code" | "cursor" | "other";

/** Where this Sarati's API is served, with no trailing slash: the origin `/api` and `/mcp` hang off, which an absolute API base names and a same-origin build shares with the page. */
export function saratiBaseUrl(base: string = apiBaseUrl, page: string = window.location.origin): string {
  return new URL(base || "/", page).href.replace(/\/+$/, "");
}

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

const pad = (n: number) => String(n).padStart(2, "0");

/** A key name for `choice` made at `at`, e.g. "Build agent · Dec 20, 14:32:05", told apart from every name in `taken`. */
export function agentKeyName(choice: AgentChoice, at: Date, taken: ReadonlySet<string> = new Set()): string {
  const day = at.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const name = `${CHOICE_NAME[choice]} · ${day}, ${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
  if (!taken.has(name)) return name;
  let n = 2;
  while (taken.has(`${name} (${n})`)) n++;
  return `${name} (${n})`;
}
