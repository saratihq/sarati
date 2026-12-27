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

  it("are neither found by nor shown with the web addresses in their descriptions", async () => {
    const step = (name: string, description: string): api.NodeTypeEntry => ({ ...SLACK, name, type: name, category: "box", description });
    const request = step("Send request", "Calls any URL over HTTP.");
    const mapping = step("List mappings", "Lists [slack mappings](https://support.box.com/hc/en-us/articles/1).");
    listNodeTypes.mockResolvedValue({ node_types: [request, mapping] });
    vi.resetModules();
    const { default: FreshPanel } = await import("@/components/NodeCatalogPanel");
    const onAdd = vi.fn();
    render(<FreshPanel onAdd={onAdd} onClose={vi.fn()} />);
    const found = () => screen.queryAllByRole("button", { name: /box/ }).map((row) => row.textContent);

    expect(await screen.findByText("Lists slack mappings.")).toBeInTheDocument();
    const search = screen.getByRole("textbox", { name: "Search the step catalog" });
    await userEvent.type(search, "http");
    expect(found()).toEqual([expect.stringMatching(/^Send request/)]);
    await userEvent.clear(search);
    await userEvent.type(search, "slack mappings");
    expect(found()).toEqual([expect.stringMatching(/^List mappings/)]);
    await userEvent.click(screen.getByRole("button", { name: /List mappings/ }));
    expect(onAdd).toHaveBeenCalledExactlyOnceWith(mapping);
  });

  it("are found by every word in any order: those with the words in their name or app first, there those a word begins", async () => {
    const step = (name: string, category: string, description: string): api.NodeTypeEntry => ({ ...SLACK, name, type: name, category, description });
    listNodeTypes.mockResolvedValue({
      node_types: [
        step("Add a note", "crm", "Send a note to Slack as a message."),
        step("Resend message", "slack", ""),
        step("Send message to a channel", "slack", ""),
        step("Send mail", "gmail", "Sends a message."),
      ],
    });
    vi.resetModules();
    const { default: FreshPanel } = await import("@/components/NodeCatalogPanel");
    render(<FreshPanel onAdd={vi.fn()} onClose={vi.fn()} />);
    const search = screen.getByRole("textbox", { name: "Search the step catalog" });
    const found = () => screen.queryAllByRole("button", { name: /slack|crm|gmail/ }).map((row) => row.querySelector("span")!.textContent);
    await screen.findByText("Send mail");
    for (const words of ["send slack message", "  Message SLACK send "]) {
      await userEvent.clear(search);
      await userEvent.type(search, words);
      expect(found()).toEqual(["Send message to a channel", "Resend message", "Add a note"]);
    }
    await userEvent.type(search, "x");
    expect(screen.getByText("No matching steps.")).toBeInTheDocument();
  });
});
