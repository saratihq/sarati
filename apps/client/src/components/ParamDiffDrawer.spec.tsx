import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import ParamDiffDrawer from "@/components/ParamDiffDrawer";
import { PageHeader } from "@/components/ui/page-header";

const layerOf = (el: Element) => Number(/(?:^|\s)z-\[?(\d+)\]?(?:\s|$)/.exec(el.className)?.[1] ?? 0);

describe("ParamDiffDrawer", () => {
  it("dims and covers the page header too, as a dialog over the whole page", () => {
    render(
      <>
        <PageHeader title="Compare versions" backLabel="Back to workflow" onBack={vi.fn()} />
        <ParamDiffDrawer
          detail={{ key: "announce", name: "Announce", nameShared: false, status: "modified", changes: [{ section: "parameters", path: "parameters.texts", kind: "modified", oldValue: "one", newValue: "two" }] }}
          onClose={vi.fn()}
        />
      </>,
    );
    const header = layerOf(screen.getByRole("banner"));
    const panel = screen.getByRole("dialog", { name: "Diff for Announce" });

    expect(layerOf(panel)).toBeGreaterThan(header);
    expect(layerOf(panel.previousElementSibling!)).toBeGreaterThan(header);
  });

  it("tells a key gone from inside a JSON field from one set to null", () => {
    const changes = [
      { section: "parameters", path: "parameters.data.owner", kind: "removed", oldValue: "ben" },
      { section: "parameters", path: "parameters.data.team", kind: "modified", oldValue: "a", newValue: null },
    ] as const;
    render(
      <ParamDiffDrawer detail={{ key: "send", name: "Send", nameShared: false, status: "modified", changes: [...changes] }} onClose={vi.fn()} />,
    );
    const row = (path: string) => screen.getByText(path).parentElement!;
    expect(row("Data › owner")).toHaveTextContent(/removed$/);
    expect(row("Data › team")).not.toHaveTextContent("removed");
    expect(screen.getByText("null")).toBeInTheDocument();
    expect(screen.getByText("Data › team")).toHaveAttribute("title", "parameters.data.team");
  });

  it("prints the path beside two fields that share a name, and beside no other", () => {
    const at = (path: string) => ({ section: "parameters", path, kind: "modified", oldValue: "a", newValue: "b" }) as const;
    const changes = [at("parameters.team_Id"), at("parameters.team_id"), at("parameters.limit")];
    render(<ParamDiffDrawer detail={{ key: "send", name: "Send", nameShared: false, status: "modified", changes }} onClose={vi.fn()} />);
    expect(screen.getAllByText("Team ID").map((name) => name.textContent)).toEqual(["Team ID parameters.team_Id", "Team ID parameters.team_id"]);
    expect(screen.getByText("Limit")).toHaveTextContent(/^Limit$/);
  });

  it("says a changed step type in words", () => {
    const change = { section: "type", path: "node_type", kind: "modified", oldValue: "gmail.send_message", newValue: "slack.send_message" } as const;
    render(
      <ParamDiffDrawer detail={{ key: "send", name: "Send", nameShared: false, status: "modified", changes: [change] }} nodeType="slack.send_message" onClose={vi.fn()} />,
    );
    const drawer = screen.getByRole("dialog");
    expect(drawer).toHaveTextContent(/Gmail · Send message.*Slack · Send message/);
    expect(drawer).not.toHaveTextContent(/node_type|send_message/);
  });

  it.each([
    [true, "Gmail · Send message mail_2"],
    [false, "Gmail · Send message"],
  ])("says the step's id under its name when another step has it too (%s)", (nameShared, line) => {
    render(
      <ParamDiffDrawer
        detail={{ key: "mail_2", name: "Send email", nameShared, status: "modified", changes: [] }}
        nodeType="gmail.send_message"
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText(/^Gmail · Send message/)).toHaveTextContent(line);
    expect(screen.getByRole("dialog")).toHaveTextContent(nameShared ? "mail_2" : /^(?!.*mail_2)/);
  });
});

describe("ParamDiffDrawer by keyboard", () => {
  it("takes the focus as it opens, keeps Tab inside, and gives the focus back once Escape closes it", async () => {
    function Page() {
      const [open, setOpen] = useState(false);
      const detail = { key: "send", name: "Send", nameShared: false, status: "modified" as const, changes: [] };
      return (
        <>
          <button onClick={() => setOpen(true)}>Step</button>
          <ParamDiffDrawer detail={open ? detail : null} onClose={() => setOpen(false)} />
        </>
      );
    }
    render(<Page />);
    act(() => screen.getByRole("button", { name: "Step" }).focus());
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "Diff for Send" })).toHaveFocus();

    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Step" })).toHaveFocus();
  });
});
