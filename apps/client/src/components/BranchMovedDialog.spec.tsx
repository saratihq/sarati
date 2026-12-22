import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BranchMovedDialog } from "@/components/BranchMovedDialog";
import { useWorkflow, type SaveOutcome } from "@/store/useWorkflow";

const MOVED = { currentHeadVersionId: "v7", currentHeadVersionNumber: 7, baseVersionId: "v6" };
const initial = useWorkflow.getState();

function openOver(opener: string) {
  render(
    <>
      <button type="button">{opener}</button>
      <BranchMovedDialog />
    </>,
  );
  act(() => screen.getByRole("button", { name: opener }).focus());
  act(() => useWorkflow.setState({ branchMoved: MOVED }));
  return screen.getByRole("alertdialog", { name: "This branch moved on" });
}

beforeEach(() => useWorkflow.setState({ branchMoved: null }));
afterEach(() => useWorkflow.setState(initial, true));

describe("BranchMovedDialog", () => {
  it("offers Rebase onto latest as its one blue primary, focused, beside Discard my changes in the danger colour, and nothing else", () => {
    const dialog = openOver("Commit");

    expect(within(dialog).getAllByRole("button").map((b) => b.textContent)).toEqual(["Discard my changes", "Rebase onto latest"]);
    const rebase = screen.getByRole("button", { name: "Rebase onto latest" });
    expect(rebase).toHaveAttribute("data-variant", "ai");
    expect(rebase).toHaveFocus();
    expect(screen.getByRole("button", { name: "Discard my changes" })).toHaveAttribute("data-variant", "destructive");
    expect(screen.getByText("v7")).toBeInTheDocument();
  });

  it("keeps your edits on Escape and gives focus back to what opened it", async () => {
    const user = userEvent.setup();
    openOver("Commit");

    await user.keyboard("{Escape}");
    expect(useWorkflow.getState().branchMoved).toBeNull();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Commit" })).toHaveFocus();
  });

  it("holds both choices and Escape while it rebases, keeping focus on Rebasing…", async () => {
    const rebasing = Promise.withResolvers<SaveOutcome>();
    const rebaseOntoHead = vi.fn(() => rebasing.promise);
    const discardAndLoadHead = vi.fn(async () => {});
    useWorkflow.setState({ rebaseOntoHead, discardAndLoadHead });
    const user = userEvent.setup();
    openOver("Commit");

    await user.keyboard("{Enter}");
    const busy = screen.getByRole("button", { name: "Rebasing…" });
    expect(busy).toHaveFocus();
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Discard my changes" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Discard my changes" })).not.toHaveAttribute("aria-busy");
    await user.keyboard("{Enter}");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Discard my changes" }));
    expect(rebaseOntoHead).toHaveBeenCalledTimes(1);
    expect(discardAndLoadHead).not.toHaveBeenCalled();
    expect(useWorkflow.getState().branchMoved).toEqual(MOVED);

    await act(async () => rebasing.resolve(undefined as unknown as SaveOutcome));
    expect(screen.getByRole("button", { name: "Rebase onto latest" })).not.toHaveAttribute("aria-busy");
  });

  it("reports nothing as settled when the editor was left while it rebased", async () => {
    const rebasing = Promise.withResolvers<SaveOutcome>();
    useWorkflow.setState({ rebaseOntoHead: () => rebasing.promise });
    const onResolved = vi.fn();
    render(<BranchMovedDialog onResolved={onResolved} />);
    act(() => useWorkflow.setState({ branchMoved: MOVED }));
    await userEvent.click(screen.getByRole("button", { name: "Rebase onto latest" }));
    act(() => useWorkflow.getState().reset());
    await act(async () => rebasing.resolve({ kind: "left", stored: false }));

    expect(onResolved).not.toHaveBeenCalled();
  });

  it("holds both choices and Escape while it discards, marking only Discarding… busy and keeping focus on it", async () => {
    const discarding = Promise.withResolvers<void>();
    const rebaseOntoHead = vi.fn(async () => undefined as unknown as SaveOutcome);
    const discardAndLoadHead = vi.fn(() => discarding.promise);
    useWorkflow.setState({ rebaseOntoHead, discardAndLoadHead });
    const user = userEvent.setup();
    openOver("Commit");

    await user.tab({ shift: true });
    await user.keyboard("{Enter}");
    const busy = screen.getByRole("button", { name: "Discarding…" });
    expect(busy).toHaveFocus();
    expect(busy).toHaveAttribute("aria-busy", "true");
    const rebase = screen.getByRole("button", { name: "Rebase onto latest" });
    expect(rebase).toHaveAttribute("aria-disabled", "true");
    expect(rebase).not.toHaveAttribute("aria-busy");
    await user.keyboard("{Enter}");
    await user.keyboard("{Escape}");
    await user.click(rebase);
    expect(discardAndLoadHead).toHaveBeenCalledTimes(1);
    expect(rebaseOntoHead).not.toHaveBeenCalled();
    expect(useWorkflow.getState().branchMoved).toEqual(MOVED);

    await act(async () => discarding.resolve());
    expect(screen.getByRole("button", { name: "Discard my changes" })).not.toHaveAttribute("aria-busy");
  });
});
