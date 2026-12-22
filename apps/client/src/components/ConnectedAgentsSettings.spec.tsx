import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import ConnectedAgentsSettings, { agentName } from "@/components/ConnectedAgentsSettings";
import { toast } from "@/lib/toast";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnectedAgents: vi.fn(),
  disconnectAgent: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const listConnectedAgents = vi.mocked(api.listConnectedAgents);
const disconnectAgent = vi.mocked(api.disconnectAgent);

const agent = (over: Partial<api.ConnectedAgent> = {}): api.ConnectedAgent => ({
  id: "g1",
  client_name: "Claude Code",
  client_id: "8b1f2d0e-0000-4000-8000-000000000001",
  scopes: ["workflow:read", "workflow:write", "run:dry"],
  org_id: "org_me",
  org_name: "Me",
  personal: true,
  created_at: "2026-12-20T10:00:00.000Z",
  last_used_at: null,
  ...over,
});

const section = () => screen.getByRole("region", { name: "Connected agents" });

beforeEach(() => {
  listConnectedAgents.mockResolvedValue({ connected_agents: [] });
  disconnectAgent.mockResolvedValue(undefined);
});

describe("ConnectedAgentsSettings", () => {
  it("lists each agent by its name, with what it may do, where, and when it was connected and used", async () => {
    listConnectedAgents.mockResolvedValue({
      connected_agents: [
        agent(),
        agent({ id: "g2", client_name: "Cursor", scopes: ["workflow:invoke"], org_id: "org_acme", org_name: "Acme", personal: false, last_used_at: "2026-12-21T09:00:00.000Z" }),
        agent({ id: "g3", client_name: null, client_id: "https://agent.example/client.json", scopes: ["workflow:read"] }),
      ],
    });
    render(<ConnectedAgentsSettings />);

    const rows = await within(section()).findAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Claude CodeBuild with an agent · Personalconnected Dec 20, 2026 · never used"),
      expect.stringContaining("CursorOnly call my workflow tools · Acmeconnected Dec 20, 2026 · last used Dec 21, 2026"),
      expect.stringContaining("agent.example"),
    ]);
  });

  it("says when there are none", async () => {
    render(<ConnectedAgentsSettings />);
    expect(await within(section()).findByText(/^None yet\./)).toBeInTheDocument();
  });

  it("revokes an agent only once confirmed, then lists what is left", async () => {
    const user = userEvent.setup();
    listConnectedAgents.mockResolvedValueOnce({ connected_agents: [agent()] });
    render(<ConnectedAgentsSettings />);

    await user.click(await within(section()).findByRole("button", { name: "Revoke Claude Code" }));
    const confirm = screen.getByRole("dialog", { name: "Revoke agent?" });
    expect(confirm).toHaveTextContent('"Claude Code" will stop working immediately.');
    expect(disconnectAgent).not.toHaveBeenCalled();
    await user.click(within(confirm).getByRole("button", { name: "Revoke" }));

    await waitFor(() => expect(disconnectAgent).toHaveBeenCalledWith("g1"));
    expect(toast.success).toHaveBeenCalledWith('Revoked "Claude Code"');
    expect(await within(section()).findByText(/^None yet\./)).toBeInTheDocument();
  });

  it("says why a revoke failed and keeps the agent listed", async () => {
    const user = userEvent.setup();
    listConnectedAgents.mockResolvedValue({ connected_agents: [agent()] });
    disconnectAgent.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    render(<ConnectedAgentsSettings />);

    await user.click(await within(section()).findByRole("button", { name: "Revoke Claude Code" }));
    await user.click(within(screen.getByRole("dialog", { name: "Revoke agent?" })).getByRole("button", { name: "Revoke" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't revoke agent", "Can't reach the Sarati server."));
    expect(within(section()).getByText("Claude Code")).toBeInTheDocument();
  });

  it("offers Retry when the list can't load", async () => {
    const user = userEvent.setup();
    listConnectedAgents.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    render(<ConnectedAgentsSettings />);

    await user.click(await within(section()).findByRole("button", { name: /Retry/ }));
    expect(await within(section()).findByText(/^None yet\./)).toBeInTheDocument();
  });

  it("names an agent that gave no name by where it lives", () => {
    expect(agentName({ client_name: null, client_id: "https://agent.example/client.json" })).toBe("agent.example");
    expect(agentName({ client_name: null, client_id: "8b1f2d0e-0000-4000-8000-000000000001" })).toBe("Unnamed agent");
  });
});
