import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import NodeCatalogPanel from "@/components/NodeCatalogPanel";
import { alertsAdded } from "@/lib/alertsAdded.testing";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listNodeTypes: vi.fn(),
}));

const listNodeTypes = vi.mocked(api.listNodeTypes);
const SLACK: api.NodeTypeEntry = {
  name: "Send a Slack message",
  type: "slack.send_channel_message",
  category: "slack",
  description: "Posts in a channel.",
  auth: "oauth",
  parameters: {},
};

describe("NodeCatalogPanel: a catalog that failed to load", () => {
  it("holds its Retry, reading Retrying…, while it loads again, says so afresh when that fails, and hands focus to the steps once they load", async () => {
    const again = Promise.withResolvers<{ node_types: api.NodeTypeEntry[] }>();
    const last = Promise.withResolvers<{ node_types: api.NodeTypeEntry[] }>();
    listNodeTypes
      .mockRejectedValueOnce(new Error("Can't reach the Sarati server."))
      .mockReturnValueOnce(again.promise)
      .mockReturnValueOnce(last.promise);
    const user = userEvent.setup();
    render(<NodeCatalogPanel onAdd={vi.fn()} onClose={vi.fn()} />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());
    const added = alertsAdded();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(listNodeTypes).toHaveBeenCalledTimes(2);
    await act(async () => again.reject(new Error("Can't reach the Sarati server.")));
    expect(added).toEqual(["Can't reach the Sarati server."]);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await act(async () => last.resolve({ node_types: [SLACK] }));
    const step = screen.getByRole("button", { name: /Send a Slack message/ });
    expect(document.activeElement).toContainElement(step);
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    await user.tab();
    expect(step).toHaveFocus();
  });
});

describe("NodeCatalogPanel: its steps", () => {
  it("leaves room above the first for its focus ring, which the list's top edge would otherwise cut", async () => {
    listNodeTypes.mockResolvedValue({ node_types: [SLACK] });
    render(<NodeCatalogPanel onAdd={vi.fn()} onClose={vi.fn()} />);

    const step = await screen.findByRole("button", { name: /Send a Slack message/ });
    expect(step.parentElement?.className).toMatch(/(^| )pt-1( |$)/);
  });
});

// The panel keeps the catalog for the session, so a test with its own steps needs a fresh copy of it.
async function renderFresh(node_types: api.NodeTypeEntry[]) {
  vi.resetModules();
  const { listNodeTypes: freshList } = await import("@/api/client");
  const { default: FreshPanel } = await import("@/components/NodeCatalogPanel");
  vi.mocked(freshList).mockResolvedValue({ node_types });
  render(<FreshPanel onAdd={vi.fn()} onClose={vi.fn()} />);
}

describe("NodeCatalogPanel: what a step needs", () => {
  it("says an app's step needs no account, badges one that needs setup, and leaves a one-click or control one plain", async () => {
    const named = (name: string, support: api.NodeTypeEntry["support"]) => ({ ...SLACK, type: name, name, support });
    await renderFresh([
      named("Fetch stories", { tier: "no_account", reason: "No account needed" }),
      { ...named("If", { tier: "no_account", reason: "No account needed" }), rail: "control" as const },
      named("Send message", { tier: "instant", reason: "One-click managed sign-in available" }),
      named("AI Agent", { tier: "needs_setup", reason: "Needs your own OAuth app or API key connected first" }),
    ]);

    const noAccount = await screen.findByRole("button", { name: /Fetch stories/ });
    expect(noAccount).toHaveTextContent("Fetch storiesslackNo account needed · Posts in a channel.");
    expect(noAccount).toHaveAccessibleDescription("");
    expect(screen.getByRole("button", { name: /Send message/ })).toHaveAttribute("title", "One-click managed sign-in available");
    expect(screen.getByRole("button", { name: /^If/ })).toHaveTextContent(/^IfslackPosts in a channel\.$/);
    expect(screen.getByRole("button", { name: /Send message/ })).toHaveTextContent(/^Send messageslackPosts in a channel\.$/);
    expect(screen.getByRole("button", { name: /AI Agent/ })).toHaveTextContent(/^AI AgentslackNeeds setupPosts in a channel\.$/);
  });
});

describe("NodeCatalogPanel: its search", () => {
  const step = (type: string, name: string, description: string, rail: api.NodeTypeEntry["rail"]): api.NodeTypeEntry => ({
    ...SLACK,
    type,
    name,
    description,
    rail,
    category: type.split(".")[0]!,
  });

  it("matches each typed word on its own, the named app's step first, and says so when nothing matches", async () => {
    const user = userEvent.setup();
    await renderFresh([
      step("googlesuper.get_profile", "Get Profile", "Retrieves key gmail profile information.", "composio"),
      step("gmail.list_labels", "List labels", "List the labels in Gmail.", "sdk"),
      step("gmail.get_profile", "Get profile", "Retrieve the connected mailbox.", "sdk"),
    ]);
    await screen.findByRole("button", { name: /List labels/ });
    const search = screen.getByRole("textbox", { name: "Search the step catalog" });

    await user.type(search, "profile gmail");
    expect(screen.getAllByRole("button", { name: /profile/i }).map((b) => b.textContent)).toEqual([
      expect.stringMatching(/^Get profilegmail/),
      expect.stringMatching(/^Get Profilegooglesuper/),
    ]);
    expect(screen.queryByRole("button", { name: /List labels/ })).toBeNull();

    await user.type(search, " zzz");
    expect(screen.getByText("No matching steps.")).toBeInTheDocument();
    await user.clear(search);
    await user.type(search, "&");
    expect(screen.getByText("No matching steps.")).toBeInTheDocument();
  });
});
