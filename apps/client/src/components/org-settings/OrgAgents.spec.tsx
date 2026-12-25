import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { OrgAgents } from "@/components/org-settings/OrgAgents";
import { toast } from "@/lib/toast";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listWorkspaceAgents: vi.fn(),
  setWorkspaceAgentsPaused: vi.fn(),
  revokeWorkspaceAgent: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const list = vi.mocked(api.listWorkspaceAgents);
const setPaused = vi.mocked(api.setWorkspaceAgentsPaused);
const revoke = vi.mocked(api.revokeWorkspaceAgent);

const ACME = { id: "org-a", name: "Acme Studio", is_personal: false };
const OWNER: api.OrgSummary = { ...ACME, role: "owner" };
const MEMBER: api.OrgSummary = { ...ACME, role: "member" };
const PROPOSE = ["workflow:view", "workflow:propose", "run:preview"];
const cursor: api.WorkspaceAgent = {
  id: "g1",
  name: "Cursor",
  user_id: "priya",
  user_name: "Priya Shah",
  scopes: [...PROPOSE, "connection:list", "connection:use"],
  connected_at: "2026-12-20T10:00:00.000Z",
  last_used_at: "2026-12-23T10:00:00.000Z",
  can_revoke: true,
};
const claude: api.WorkspaceAgent = { ...cursor, id: "g2", name: null, user_id: "ben", user_name: "Ben Okafor", scopes: [...PROPOSE, "workflow:call"], last_used_at: null };

const section = () => screen.findByRole("region", { name: "Agents" });
const theSwitch = () => screen.findByRole("switch", { name: "Members may let agents work here" });
const answers = (over: Partial<api.WorkspaceAgents> = {}) => list.mockResolvedValue({ open: true, paused: false, agents: [cursor, claude], ...over });
const show = (org: api.OrgSummary, me = "maya") => render(<OrgAgents org={org} myUserId={me} />);

beforeEach(() => {
  vi.clearAllMocks();
  answers();
  setPaused.mockImplementation(async (_org, paused) => ({ paused }));
  revoke.mockResolvedValue();
});

describe("an organization's agents", () => {
  it("lists each with whose it is, what it does, since when and last used", async () => {
    show(OWNER);
    const rows = within(await section()).getAllByRole("listitem");
    expect(rows.slice(1).map((row) => row.textContent)).toEqual([
      "CursorPriya Shah’s agent · Proposes changes · Uses Priya Shah’s accounts in dry runsconnected Dec 20, 2026 · last used Dec 23, 2026Revoke",
      "Unnamed agentBen Okafor’s agent · Proposes changes · Runs published workflowsconnected Dec 20, 2026 · never usedRevoke",
    ]);
    expect(await section()).toHaveTextContent("Agents that members let work here. None of them can merge or publish.");
    expect(list).toHaveBeenCalledWith("org-a");
  });

  it("gives a member no switch, and Revoke on their own alone", async () => {
    answers({ agents: [{ ...cursor, can_revoke: false }, claude] });
    show(MEMBER, "ben");
    const shown = within(await section());
    expect(shown.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Revoke Ben Okafor’s agent Unnamed agent"]);
    expect(shown.queryByRole("switch")).not.toBeInTheDocument();
    expect(shown.queryByText(/turned agents off/)).not.toBeInTheDocument();
  });

  it("tells a member while agents are off", async () => {
    answers({ paused: true });
    show(MEMBER);
    expect(await section()).toHaveTextContent("An owner or admin has turned agents off here. Each works again once they are turned back on.");
  });

  it("turns them all off and on at the switch, keeping the list", async () => {
    const user = userEvent.setup();
    show({ ...ACME, role: "admin" });
    expect(await theSwitch()).toBeChecked();

    await user.click(await theSwitch());
    expect(setPaused).toHaveBeenLastCalledWith("org-a", true);
    await waitFor(async () => expect(await theSwitch()).not.toHaveAttribute("aria-busy"));
    expect(await theSwitch()).not.toBeChecked();
    expect(screen.getByText("Cursor")).toBeInTheDocument();

    await user.click(await theSwitch());
    expect(setPaused).toHaveBeenLastCalledWith("org-a", false);
    await waitFor(async () => expect(await theSwitch()).toBeChecked());
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("goes back and says why when the switch couldn't be saved", async () => {
    setPaused.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    const user = userEvent.setup();
    show(OWNER);
    await user.click(await theSwitch());
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save that. Can't reach the Sarati server.");
    expect(await theSwitch()).toBeChecked();
  });

  it("revokes one only once confirmed, saying what stays and who can let it in again, then lists what is left", async () => {
    const user = userEvent.setup();
    show(OWNER);
    await user.click(await screen.findByRole("button", { name: "Revoke Priya Shah’s agent Cursor" }));
    const confirm = await screen.findByRole("dialog", { name: "Revoke agent?" });
    expect(confirm).toHaveTextContent(
      "Priya Shah’s agent will stop working immediately. The branches and reviews it made stay. Priya Shah can let it in again while the switch is on.",
    );
    expect(revoke).not.toHaveBeenCalled();
    answers({ agents: [claude] });
    await user.click(within(confirm).getByRole("button", { name: "Revoke" }));

    await waitFor(() => expect(revoke).toHaveBeenCalledWith("org-a", "g1"));
    await waitFor(() => expect(screen.queryByText("Cursor")).not.toBeInTheDocument());
    expect(toast.success).toHaveBeenCalledWith('Revoked "Cursor"');
  });

  it("speaks to you of your own agent", async () => {
    const user = userEvent.setup();
    show(MEMBER, "priya");
    await user.click(await screen.findByRole("button", { name: "Revoke Priya Shah’s agent Cursor" }));
    expect(await screen.findByRole("dialog", { name: "Revoke agent?" })).toHaveTextContent(
      "Your agent will stop working immediately. The branches and reviews it made stay. You can let it in again while the switch is on.",
    );
  });

  it("says why a revoke failed and keeps the agent listed", async () => {
    revoke.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    const user = userEvent.setup();
    show(OWNER);
    await user.click(await screen.findByRole("button", { name: "Revoke Priya Shah’s agent Cursor" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Revoke agent?" })).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't revoke agent", "Can't reach the Sarati server."));
    expect(screen.getByText("Cursor")).toBeInTheDocument();
  });

  it("says when there are none", async () => {
    answers({ agents: [] });
    show(OWNER);
    expect(await section()).toHaveTextContent("None yet. An agent shows here once a member lets it work in Acme Studio.");
  });

  it("offers Retry when they can't load", async () => {
    list.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    const user = userEvent.setup();
    show(OWNER);
    await user.click(await within(await section()).findByRole("button", { name: /Retry/ }));
    expect(await screen.findByText("Cursor")).toBeInTheDocument();
  });

  it("isn't there while the workspace is closed to agents and has none, and is when one is", async () => {
    answers({ open: false, agents: [] });
    const { unmount } = show(OWNER);
    await waitFor(() => expect(list).toHaveBeenCalled());
    await list.mock.results[0]!.value;
    expect(screen.queryByRole("region", { name: "Agents" })).not.toBeInTheDocument();
    unmount();

    answers({ open: false, agents: [cursor] });
    show(OWNER);
    expect(await section()).toHaveTextContent("Cursor");
  });
});
