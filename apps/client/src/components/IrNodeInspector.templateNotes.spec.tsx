import { act, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { NodeTypeEntry } from "@/api/client";
import * as templatesApi from "@/api/templates";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("@/api/templates", async (importOriginal) => ({ ...(await importOriginal<typeof templatesApi>()), getTemplate: vi.fn() }));

const { catalogEntryFor } = await import("./NodeCatalogPanel");

const NOTE = "The channel where your team should hear of a new lead. Invite the Slack app to it first.";
const DOC = { name: "Leads", nodes: [{ id: "post", name: "Tell the team", node_type: "slack.send", parameters: { channel: "", text: "Hi" } }], edges: [] };
const field = (name: string) => screen.findByRole("textbox", { name });

beforeEach(() => {
  vi.mocked(catalogEntryFor).mockResolvedValue({
    type: "slack.send",
    parameters: {
      channel: { type: "SHORT_TEXT", label: "Channel", description: "Loaded live from your workspace.", required: true },
      text: { type: "SHORT_TEXT", label: "Message", description: "What your team reads.", required: true },
    },
  } as unknown as NodeTypeEntry);
  vi.mocked(templatesApi.getTemplate).mockResolvedValue({
    workflow: DOC,
    first_run: null,
    setup: [{ node_id: "post", field: "channel", note: NOTE, blocks_save: true }],
  } as unknown as templatesApi.TemplateDetail);
  useWorkflow.getState().reset();
  useWorkflow.getState().resumeDraftIr(DOC);
});

it("says under a field what the template says to put there, in place of the catalog's words", async () => {
  useWorkflow.setState({ templateSlug: "website-lead" });
  render(<IrNodeInspector nodeId="post" onClose={() => {}} />);
  expect(await screen.findByText(NOTE)).toBeInTheDocument();
  expect(await field("Channel")).toHaveAccessibleDescription(`Required ${NOTE}`);
  expect(screen.queryByText("Loaded live from your workspace.")).toBeNull();
  expect(await field("Message")).toHaveAccessibleDescription("What your team reads.");

  act(() => useWorkflow.getState().updateIrNode("post", { parameters: { channel: "C012", text: "Hi" } }));
  expect(await field("Channel")).toHaveAccessibleDescription(NOTE);
});

it("puts the focus in the field it is opened at, once it is there, and leaves it alone after that", async () => {
  render(<IrNodeInspector nodeId="post" onClose={() => {}} landOn="text" />);
  const message = await field("Message");
  expect(message).toHaveFocus();
  act(() => message.blur());
  act(() => useWorkflow.getState().updateIrNode("post", { parameters: { channel: "C012", text: "Hi there" } }));
  expect(message).not.toHaveFocus();
});

it("keeps the focus in that field when its description comes late and it turns into another kind of box", async () => {
  let answer = (_: NodeTypeEntry) => {};
  vi.mocked(catalogEntryFor).mockReturnValue(new Promise((resolve) => (answer = resolve)));
  render(<IrNodeInspector nodeId="post" onClose={() => {}} landOn="text" />);
  await act(async () => answer({ type: "slack.send", parameters: { text: { type: "LONG_TEXT", label: "Message", required: true } } } as unknown as NodeTypeEntry));
  const message = await field("Message");
  expect(message.tagName).toBe("TEXTAREA");
  expect(message).toHaveFocus();
});

it("says what the catalog says in a workflow from no template", async () => {
  render(<IrNodeInspector nodeId="post" onClose={() => {}} />);
  expect(await field("Channel")).toHaveAccessibleDescription("Required Loaded live from your workspace.");
  expect(templatesApi.getTemplate).not.toHaveBeenCalled();
});
