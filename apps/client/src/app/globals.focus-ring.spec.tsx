import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { NodeTypeEntry } from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { Menu, MenuChoice, MenuChoices, MenuItem } from "@/components/ui/menu";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/components/NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "globals.css"), "utf8");

const DROPPED = /@media \(forced-colors: none\) \{\s*([^{}]+):focus-visible \{\s*outline: none;\s*\}\s*\}/;

const ringDroppedOn = () => DROPPED.exec(css)?.[1].trim() ?? "";

const HIGHLIGHT_FILL = "data-[highlighted]:bg-[var(--orchestr-accent-tint-strong)]";

describe("globals.css: the focus ring", () => {
  it("comes off in one rule only, and only outside forced colors, where nothing else would mark focus", () => {
    expect(ringDroppedOn()).not.toBe("");
    expect(css.match(/:focus-visible \{\s*outline: none;/g)).toHaveLength(1);
  });

  it("stays on an account-menu choice the keyboard moves to, and comes off one only the pointer moved to, which its highlight fill marks", async () => {
    const user = userEvent.setup();
    render(
      <Menu trigger={<button>Account</button>}>
        <MenuChoices label="Organization" value="personal" onChange={vi.fn()}>
          <MenuChoice value="personal" label="Personal" mark="P" />
        </MenuChoices>
        <MenuItem onSelect={vi.fn()}>Settings</MenuItem>
      </Menu>,
    );
    act(() => screen.getByRole("button", { name: "Account" }).focus());
    await user.keyboard("{Enter}");
    const menu = await screen.findByRole("menu");
    const personal = within(menu).getByRole("menuitemradio", { name: "Personal" });
    const settings = within(menu).getByRole("menuitem", { name: "Settings" });
    expect(personal).toHaveFocus();
    expect(personal.matches(ringDroppedOn())).toBe(false);

    await user.hover(settings);
    expect(settings).toHaveFocus();
    expect(settings).toHaveAttribute("data-highlighted");
    expect(settings).toHaveClass(HIGHLIGHT_FILL);
    expect(settings.matches(ringDroppedOn())).toBe(true);

    await user.keyboard("{ArrowUp}");
    expect(personal).toHaveFocus();
    expect(personal.matches(ringDroppedOn())).toBe(false);
  });

  it("stays on the step picker's choices, which have no fill of their own to mark focus", async () => {
    const { catalogEntryFor } = await import("@/components/NodeCatalogPanel");
    vi.mocked(catalogEntryFor).mockResolvedValue({
      type: "text.concat",
      name: "Join",
      category: "text",
      description: "Joins text.",
      auth: "none",
      parameters: { separator: { type: "SHORT_TEXT", label: "Separator", required: true } },
    } as NodeTypeEntry);
    const step = (id: string, node_type: string) => ({ id, name: id, node_type, type_version: 1, parameters: {}, position: { x: 0, y: 0 }, metadata: {} });
    const doc = {
      version: "1",
      name: "picker",
      nodes: [step("fetch", "http.request"), step("join", "text.concat")],
      edges: [{ source_node_id: "fetch", target_node_id: "join" }],
    };
    useWorkflow.setState({ workflowId: null, workflowJson: doc, workflowIr: structuredClone(doc) });
    const user = userEvent.setup();
    render(<IrNodeInspector nodeId="join" onClose={() => {}} />);

    await user.click(await screen.findByRole("button", { name: "Insert data from an earlier step" }));
    const output = within(screen.getByRole("menu")).getByRole("menuitem", { name: "Insert output" });
    act(() => output.focus());
    expect(output).toHaveFocus();
    expect(output.matches(ringDroppedOn())).toBe(false);
  });
});
