import { useState } from "react";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ChipGroup, chipPanelId, type Chip } from "@/components/ui/chip-group";

const CHIPS: Chip<string>[] = [
  { value: "a", label: "Claude Code" },
  { value: "b", label: "Cursor" },
  { value: "c", label: "Other clients", short: "Other" },
];

function Harness({ kind }: { kind: "filter" | "tabs" }) {
  const [value, setValue] = useState("a");
  return (
    <>
      <ChipGroup kind={kind} label="Client" idBase="client" chips={CHIPS} value={value} onChange={setValue} />
      {kind === "tabs" && CHIPS.map((chip) => <div key={chip.value} id={chipPanelId("client", chip.value)} />)}
    </>
  );
}

describe("ChipGroup: filters", () => {
  it("is a named group of buttons, the current one pressed", async () => {
    render(<Harness kind="filter" />);
    expect(screen.getByRole("group", { name: "Client" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Claude Code" })).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(screen.getByRole("button", { name: "Cursor" }));
    expect(screen.getByRole("button", { name: "Cursor" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Claude Code" })).toHaveAttribute("aria-pressed", "false");
  });

  it("leaves arrows to the page", async () => {
    render(<Harness kind="filter" />);
    act(() => screen.getByRole("button", { name: "Claude Code" }).focus());
    await userEvent.keyboard("{ArrowRight}");
    expect(screen.getByRole("button", { name: "Claude Code" })).toHaveAttribute("aria-pressed", "true");
  });
});

describe("ChipGroup: tabs", () => {
  it("is a tablist whose tabs control their panels, only the selected one in the tab order", () => {
    render(<Harness kind="tabs" />);
    expect(screen.getByRole("tablist", { name: "Client" })).toBeInTheDocument();
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
    for (const [i, tab] of tabs.entries()) expect(document.getElementById(tab.getAttribute("aria-controls")!)).toHaveAttribute("id", `client-panel-${CHIPS[i].value}`);
  });

  it("names a tab with a short label by its full one", () => {
    render(<Harness kind="tabs" />);
    expect(screen.getByRole("tab", { name: "Other clients" })).toHaveTextContent("Other clientsOther");
  });

  it.each([
    ["ArrowRight", "Cursor"],
    ["ArrowLeft", "Other clients"],
    ["End", "Other clients"],
    ["Home", "Claude Code"],
  ])("moves selection and focus with %s", async (key, name) => {
    const user = userEvent.setup();
    render(<Harness kind="tabs" />);
    act(() => screen.getByRole("tab", { name: "Claude Code" }).focus());
    await user.keyboard(`{${key}}`);
    expect(screen.getByRole("tab", { name })).toHaveFocus();
    expect(screen.getByRole("tab", { name })).toHaveAttribute("aria-selected", "true");
  });

  it("wraps from the last tab to the first", async () => {
    const user = userEvent.setup();
    render(<Harness kind="tabs" />);
    await user.click(screen.getByRole("tab", { name: "Other clients" }));
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Claude Code" })).toHaveFocus();
  });

  it("reaches the selected tab, not the first, by Tab", async () => {
    const user = userEvent.setup();
    render(
      <>
        <button>before</button>
        <Harness kind="tabs" />
      </>,
    );
    await user.click(screen.getByRole("tab", { name: "Cursor" }));
    act(() => screen.getByRole("button", { name: "before" }).focus());
    await user.tab();
    expect(screen.getByRole("tab", { name: "Cursor" })).toHaveFocus();
  });
});
