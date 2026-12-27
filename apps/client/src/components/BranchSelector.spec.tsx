import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import BranchSelector from "@/components/BranchSelector";
import { useToasts } from "@/lib/toast";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listBranches: vi.fn(),
  createBranch: vi.fn(),
  setBranchProtection: vi.fn(),
}));

const listBranches = vi.mocked(api.listBranches);
const createBranch = vi.mocked(api.createBranch);
const setBranchProtection = vi.mocked(api.setBranchProtection);

const branch = (name: string, over: Partial<api.BranchSummary> = {}): api.BranchSummary => ({
  id: `b-${name}`,
  name,
  is_default: false,
  is_protected: false,
  ...over,
});

beforeEach(() => {
  listBranches.mockResolvedValue({ workflow_id: "wf-1", branches: [branch("main", { is_default: true })] });
});

describe("BranchSelector on a branch that is gone", () => {
  const said = () => useToasts.getState().toasts.map(({ title }) => title);
  const withLane = { workflow_id: "wf-1", branches: [branch("main", { is_default: true }), branch("lane")] };
  beforeEach(() => useToasts.setState({ toasts: [] }));

  it("opens main and says so, once the list has come", async () => {
    let answer = (_: api.BranchListResponse) => {};
    listBranches.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const onBranchChange = vi.fn();
    render(<BranchSelector workflowId="wf-1" currentBranch="second" onBranchChange={onBranchChange} />);
    expect(said()).toEqual([]);
    await act(async () => answer(withLane));
    expect(onBranchChange).toHaveBeenCalledExactlyOnceWith("main");
    expect(said()).toEqual(["There is no branch “second” now; this is main"]);
  });

  it.each([
    ["is there", () => listBranches.mockResolvedValue(withLane)],
    ["may be there, as the list couldn't be loaded", () => listBranches.mockRejectedValue(new Error("offline"))],
  ])("stays on one that %s", async (_, given) => {
    given();
    const onBranchChange = vi.fn();
    render(<BranchSelector workflowId="wf-1" currentBranch="lane" onBranchChange={onBranchChange} />);
    await act(async () => {});
    expect(listBranches).toHaveBeenCalled();
    expect(onBranchChange).not.toHaveBeenCalled();
    expect(said()).toEqual([]);
  });

  it("judges no branch by a list asked for before it was on the page", async () => {
    let answer = (_: api.BranchListResponse) => {};
    listBranches.mockReturnValueOnce(new Promise((resolve) => (answer = resolve))).mockResolvedValue(withLane);
    const onBranchChange = vi.fn();
    const { rerender } = render(<BranchSelector workflowId="wf-1" currentBranch="main" onBranchChange={onBranchChange} />);
    rerender(<BranchSelector workflowId="wf-1" currentBranch="lane" onBranchChange={onBranchChange} />);
    await act(async () => answer({ workflow_id: "wf-1", branches: [branch("main", { is_default: true })] }));
    expect(onBranchChange).not.toHaveBeenCalled();
    expect(said()).toEqual([]);
  });

  it("no longer offers one that a merge deleted", async () => {
    listBranches.mockResolvedValue(withLane);
    const user = userEvent.setup();
    const { rerender } = render(<BranchSelector workflowId="wf-1" currentBranch="main" onBranchChange={vi.fn()} refreshKey={0} />);
    await user.click(screen.getByRole("button", { name: "main" }));
    await screen.findByText("lane");
    listBranches.mockResolvedValue({ workflow_id: "wf-1", branches: [branch("main", { is_default: true })] });
    rerender(<BranchSelector workflowId="wf-1" currentBranch="main" onBranchChange={vi.fn()} refreshKey={1} />);
    await waitFor(() => expect(screen.queryByText("lane")).not.toBeInTheDocument());
  });
});

describe("BranchSelector", () => {
  it("switches to a branch it just created and closes, the way picking one does", async () => {
    createBranch.mockResolvedValue(branch("fewer-stories"));
    const onBranchChange = vi.fn();
    const user = userEvent.setup();
    render(<BranchSelector workflowId="wf-1" currentBranch="main" onBranchChange={onBranchChange} />);

    await user.click(screen.getByRole("button", { name: /main/ }));
    await user.click(screen.getByRole("button", { name: "New branch" }));
    await user.type(screen.getByPlaceholderText("branch-name"), "fewer-stories{Enter}");

    await waitFor(() => expect(onBranchChange).toHaveBeenCalledWith("fewer-stories"));
    expect(createBranch).toHaveBeenCalledWith("wf-1", "fewer-stories");
    expect(screen.queryByPlaceholderText("branch-name")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New branch" })).not.toBeInTheDocument();
  });

  it.each([
    ["a branch made", "{Tab}{Tab}{Enter}lane{Enter}"],
    ["a branch picked", "{Enter}"],
    ["Escape", "{Escape}"],
  ])("gives the focus back to its button after %s", async (_, keys) => {
    createBranch.mockResolvedValue(branch("lane"));
    const user = userEvent.setup();
    render(<BranchSelector workflowId="wf-1" currentBranch="main" onBranchChange={vi.fn()} />);
    const button = screen.getByRole("button", { name: "main" });
    act(() => button.focus());
    await user.keyboard("{Enter}");
    await screen.findByText("default");
    await user.tab();

    await user.keyboard(keys);

    await waitFor(() => expect(screen.queryByText("default")).not.toBeInTheDocument());
    expect(createBranch).toHaveBeenCalledTimes(keys.includes("lane") ? 1 : 0);
    expect(button).toHaveFocus();
  });

  it("tells the page its branches changed once protecting one succeeds, so open reviews re-read the merge gate", async () => {
    setBranchProtection.mockResolvedValue(branch("main", { is_default: true, is_protected: true }));
    const onBranchesChanged = vi.fn();
    const user = userEvent.setup();
    render(
      <BranchSelector
        workflowId="wf-1"
        currentBranch="main"
        onBranchChange={vi.fn()}
        onBranchesChanged={onBranchesChanged}
      />,
    );

    await user.click(screen.getByRole("button", { name: /main/ }));
    await user.click(screen.getByRole("button", { name: "Protect main" }));

    await waitFor(() => expect(onBranchesChanged).toHaveBeenCalledTimes(1));
    expect(setBranchProtection).toHaveBeenCalledWith("wf-1", "main", true);
  });

  it("says what deleting a branch removes and what keeps running before it asks", async () => {
    listBranches.mockResolvedValue({
      workflow_id: "wf-1",
      branches: [branch("main", { is_default: true }), branch("lane")],
    });
    const user = userEvent.setup();
    render(<BranchSelector workflowId="wf-1" currentBranch="main" onBranchChange={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: /main/ }));
    const trash = await screen.findByRole("button", { name: "Delete lane" });
    expect(trash).toHaveAttribute("title", expect.stringContaining("its versions keep running"));
    await user.click(trash);

    const confirm = await screen.findByRole("dialog");
    expect(confirm).toHaveTextContent("every review into or out of it");
    expect(confirm).toHaveTextContent("an environment running one keeps running it");
    expect(confirm).not.toHaveTextContent("tears down");
  });

  it("will not delete a protected branch, and says to unprotect it first", async () => {
    listBranches.mockResolvedValue({
      workflow_id: "wf-1",
      branches: [branch("main", { is_default: true }), branch("release", { is_protected: true })],
    });
    const user = userEvent.setup();
    render(<BranchSelector workflowId="wf-1" currentBranch="main" onBranchChange={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: /main/ }));
    const trash = await screen.findByRole("button", { name: "Delete release" });
    expect(trash).toBeDisabled();
    expect(trash).toHaveAttribute("title", expect.stringContaining("unprotect it first"));
  });

  it("stays open with the reason when the branch cannot be created", async () => {
    createBranch.mockRejectedValue(new Error('A branch named "main" already exists'));
    const onBranchChange = vi.fn();
    const user = userEvent.setup();
    render(<BranchSelector workflowId="wf-1" currentBranch="main" onBranchChange={onBranchChange} />);

    await user.click(screen.getByRole("button", { name: /main/ }));
    await user.click(screen.getByRole("button", { name: "New branch" }));
    await user.type(screen.getByPlaceholderText("branch-name"), "main{Enter}");

    expect(await screen.findByText('A branch named "main" already exists')).toBeInTheDocument();
    expect(onBranchChange).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText("branch-name")).toBeInTheDocument();
  });

  it("explains what a branch is below its button, only off the default branch and while its menu is closed", async () => {
    listBranches.mockResolvedValue({ workflow_id: "wf-1", branches: [branch("trunk", { is_default: true }), branch("lane")] });
    const user = userEvent.setup();
    const { rerender } = render(<BranchSelector workflowId="wf-1" currentBranch="lane" onBranchChange={vi.fn()} />);
    const hint = await screen.findByRole("tooltip");
    expect(hint).toHaveClass("top-full");
    expect(hint).not.toHaveClass("hidden");

    await user.click(screen.getByRole("button", { name: /lane/ }));
    expect(screen.getByText(/A separate line of versions/)).toHaveClass("hidden");
    await user.keyboard("{Escape}");
    rerender(<BranchSelector workflowId="wf-1" currentBranch="trunk" onBranchChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByText(/A separate line of versions/)).toHaveClass("hidden"));
  });
});
