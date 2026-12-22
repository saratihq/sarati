import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentKeyName, CHOICE_SCOPES, choiceOf, clientSetup, signInSetup } from "@/lib/mcpConnect";

const DOCS = readFileSync(join(__dirname, "../../../../docs/src/content/docs/agents/mcp.md"), "utf8");
const blocks = [...DOCS.matchAll(/```(?:bash|json)\n([\s\S]*?)\n```/g)].map((m) => m[1]);
const docsBlock = (marker: string) => {
  const found = blocks.find((block) => block.includes(marker));
  if (!found) throw new Error(`docs/agents/mcp.md has no block with ${marker}`);
  return found;
};
const DOCS_BASE = "http://localhost:8080";
const DOCS_KEY = "ork_…";

describe("mcpConnect: each client's setup is the docs' own", () => {
  it("gives Claude Code the docs' command byte for byte", () => {
    expect(clientSetup("claude-code", DOCS_BASE, DOCS_KEY)).toBe(docsBlock('--header "Authorization'));
  });

  it("gives Cursor the docs' Streamable HTTP config without the type its own config does not take", () => {
    const docs = docsBlock('"type": "http"').replace('      "type": "http",\n', "");
    expect(clientSetup("cursor", DOCS_BASE, DOCS_KEY)).toBe(docs);
  });

  it("gives other clients the docs' stdio bridge config byte for byte", () => {
    expect(clientSetup("other", DOCS_BASE, DOCS_KEY)).toBe(docsBlock("sarati-mcp"));
  });

  it("gives Claude Code the docs' sign-in command, which carries no key, byte for byte", () => {
    expect(blocks).toContain(signInSetup("claude-code", `${DOCS_BASE}/mcp`));
  });

  it("gives Cursor and other clients only the address to sign in to", () => {
    expect(JSON.parse(signInSetup("cursor", "https://try.sarati.io/mcp"))).toEqual({
      mcpServers: { sarati: { url: "https://try.sarati.io/mcp" } },
    });
    expect(signInSetup("other", "https://try.sarati.io/mcp")).toBe("https://try.sarati.io/mcp");
  });

  it("writes a real key and address into JSON that parses to what each client reads", () => {
    const key = "ork_AbC-12_xyz";
    expect(JSON.parse(clientSetup("cursor", "https://try.sarati.io", key))).toEqual({
      mcpServers: { sarati: { url: "https://try.sarati.io/mcp", headers: { Authorization: `Bearer ${key}` } } },
    });
    expect(JSON.parse(clientSetup("other", "https://try.sarati.io", key))).toEqual({
      mcpServers: {
        sarati: { command: "npx", args: ["-y", "sarati-mcp"], env: { SARATI_BASE_URL: "https://try.sarati.io", SARATI_API_KEY: key } },
      },
    });
  });
});

describe("mcpConnect: the key it makes", () => {
  it("carries exactly the scopes of each choice", () => {
    expect(CHOICE_SCOPES).toEqual({ build: ["workflow:read", "workflow:write", "run:dry"], invoke: ["workflow:invoke"] });
  });

  it("reads a choice back from exactly its scopes, in any order, and from no other mix", () => {
    expect(choiceOf(["run:dry", "workflow:write", "workflow:read"])).toBe("build");
    expect(choiceOf(["workflow:invoke"])).toBe("invoke");
    expect(choiceOf(["workflow:read"])).toBeNull();
    expect(choiceOf(["workflow:invoke", "workflow:read"])).toBeNull();
  });

  it.each([
    ["build", "Build agent · Dec 20, 14:32:05"],
    ["invoke", "Workflow tools · Dec 20, 14:32:05"],
  ] as const)("names a %s key by the second it was made", (choice, name) => {
    expect(agentKeyName(choice, new Date(2026, 11, 20, 14, 32, 5))).toBe(name);
  });

  it("pads the hour, minute and second", () => {
    expect(agentKeyName("build", new Date(2026, 0, 3, 4, 5, 6))).toBe("Build agent · Jan 3, 04:05:06");
  });

  it("tells its name apart from every one already taken", () => {
    const at = new Date(2026, 11, 20, 14, 32, 5);
    const taken = new Set(["Build agent · Dec 20, 14:32:05", "Build agent · Dec 20, 14:32:05 (2)"]);
    expect(agentKeyName("build", at, taken)).toBe("Build agent · Dec 20, 14:32:05 (3)");
  });
});
