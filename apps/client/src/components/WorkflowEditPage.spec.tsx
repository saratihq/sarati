import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Ref } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import type { CanvasHandle } from "@/components/PreviewPanel";
import WorkflowEditPage from "@/components/WorkflowEditPage";
import { leaveFocusTo } from "@/lib/focusReturn";
import { draftKeyOf, loadDrafts, saveDraft } from "@/lib/drafts";
import { toast } from "@/lib/toast";
import { windowOf } from "@/lib/windowWidth.testing";
import { useWorkflow } from "@/store/useWorkflow";

let search = "";
const push = vi.fn();
const replace = vi.fn();
const router = { push, replace };
vi.mock("./SetupChecklist", () => ({
  default: ({ slug, onDismiss }: { slug: string; onDismiss: () => void }) => (
    <button onClick={onDismiss}>Setup for {slug}</button>
  ),
}));
vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "wf-1" }),
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock("@/lib/useSessionUserId", () => ({ useSessionUserId: () => "user-1" }));
let composer = false;
vi.mock("@/lib/useComposerAvailable", () => ({ useComposerAvailable: () => ({ available: composer }) }));
vi.mock("./ComposerBar", () => ({ default: () => null }));
// The canvas itself needs a layout engine jsdom lacks; the banner is the part that reads the document.
const openStep = vi.hoisted(() => vi.fn());
vi.mock("./PreviewPanel", async () => {
  const { useImperativeHandle } = await import("react");
  const { default: ConnectCaptureBanner } = await import("./ConnectCaptureBanner");
  function PreviewPanel({ ref }: { ref?: Ref<CanvasHandle> }) {
    useImperativeHandle(ref, () => ({ openStep }), []);
    return <ConnectCaptureBanner />;
  }
  return { default: PreviewPanel };
});
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getWorkflow: vi.fn(),
  listVersions: vi.fn(),
  listBranches: vi.fn(),
  commitVersion: vi.fn(),
  rollbackVersion: vi.fn(),
  composeMerge: vi.fn(),
  listNodeTypes: vi.fn(),
  runAsAccounts: vi.fn(),
  listReviews: vi.fn(),
  checkWorkflow: vi.fn(),
}));

const step = (to: string) => ({
  id: "send_report",
  name: "Email the report",
  node_type: "gmail.send_email",
  type_version: 1,
  parameters: { to },
  position: { x: 0, y: 0 },
  metadata: {},
});
const docOf = (to: string) => ({ version: "1", name: "Report", nodes: [step(to)], edges: [] });
const head = docOf("ops@example.test");
const draftKey = "orchestr:draft:user-1:wf-1";
const unsaved = { ir: docOf("my-unsaved-edit@example.test"), name: "Report", savedAt: "2026-10-01T09:00:00.000Z" };

const recipient = (): unknown =>
  (useWorkflow.getState().workflowJson as ReturnType<typeof docOf>).nodes[0]!.parameters.to;
const storedDrafts = () => loadDrafts("user-1", "wf-1");
const storedDraft = () => storedDrafts()[0] ?? null;
const params = (): Record<string, unknown> =>
  (useWorkflow.getState().workflowJson as ReturnType<typeof docOf>).nodes[0]!.parameters as Record<string, unknown>;
// Longer than the autosave's idle debounce.
const pastAutosave = () => act(() => new Promise((resolve) => setTimeout(resolve, 1000)));
/** The browser's storage as it is once full. */
const refuseDrafts = () =>
  vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
const branchIsProtected = (isProtected: boolean) =>
  vi.mocked(api.listBranches).mockResolvedValue({
    branches: [{ name: "main", is_protected: isProtected }, { name: "lane", is_protected: false }],
  } as Awaited<ReturnType<typeof api.listBranches>>);
const runsAs = (state: api.StepAccountState, accounts: string[]) =>
  vi.mocked(api.runAsAccounts).mockResolvedValue({
    steps: [
      {
        node_id: "send_report",
        node_name: "Email the report",
        app: "gmail",
        state,
        connection_id: state === "only" ? accounts[0]! : null,
        accounts,
        managed_only: false,
        message: state === "only" ? null : 'Step "Email the report" has no gmail account to run as — connect one',
      },
    ],
  });

beforeEach(() => {
  vi.clearAllMocks();
  search = "";
  composer = false;
  localStorage.clear();
  useWorkflow.getState().reset();
  vi.mocked(api.getWorkflow).mockResolvedValue({ name: "Report", live_version: 1 } as Awaited<
    ReturnType<typeof api.getWorkflow>
  >);
  vi.mocked(api.listVersions).mockResolvedValue({
    workflow_id: "wf-1",
    versions: [{ id: "v1", version_number: 1, workflow_json: head }],
  } as Awaited<ReturnType<typeof api.listVersions>>);
  vi.mocked(api.checkWorkflow).mockResolvedValue({ warnings: [] });
  branchIsProtected(false);
  runsAs("only", ["conn-gmail"]);
  vi.mocked(api.listNodeTypes).mockResolvedValue({
    node_types: [
      {
        name: "Send an email",
        type: "gmail.send_email",
        category: "Gmail",
        description: "",
        auth: "oauth2",
        parameters: { to: { type: "STRING", required: true } },
      },
    ],
  });
});

describe("WorkflowEditPage opened by a new workflow's first Save", () => {
  it.each([true, false])("has the focus on its own Save only then (%s)", async (afterSave) => {
    const { rerender } = render(<button>Save</button>);
    act(() => screen.getByRole("button", { name: "Save" }).focus());
    if (afterSave) leaveFocusTo();

    rerender(<WorkflowEditPage />);
    expect(document.activeElement).toBe(afterSave ? await screen.findByRole("button", { name: "Save new version" }) : document.body);
    rerender(<p>Elsewhere</p>);
    rerender(<WorkflowEditPage />);
    expect(document.body).toHaveFocus();
    await waitFor(() => expect(api.runAsAccounts).toHaveBeenCalled());
  });
});

it("says in the header that the workflow is off, and what comes back once it is on", async () => {
  vi.mocked(api.getWorkflow).mockResolvedValue({ name: "Report", live_version: 1, off_since: "2026-12-25T11:52:00.000Z" } as Awaited<
    ReturnType<typeof api.getWorkflow>
  >);
  render(<WorkflowEditPage />);
  expect(await screen.findByText("Editing main · v1 comes back when the workflow is switched on, on the Overview page")).toBeInTheDocument();
  expect(screen.getByTitle("Nothing starts this workflow until it is switched on, on its Overview page")).toHaveTextContent("Off");
});

describe("WorkflowEditPage when the workflow doesn't open", () => {
  const nothingClaimed = () => {
    expect(screen.queryByText(/Editing|Continuing from|is protected/)).not.toBeInTheDocument();
    expect(screen.queryByText("Saving…")).not.toBeInTheDocument();
  };

  it("claims nothing about it while it opens", async () => {
    const opening = Promise.withResolvers<Awaited<ReturnType<typeof api.getWorkflow>>>();
    vi.mocked(api.getWorkflow).mockReturnValueOnce(opening.promise);
    render(<WorkflowEditPage />);
    expect(screen.getByText("Opening the editor…")).toBeInTheDocument();
    nothingClaimed();
    await act(async () => opening.resolve({ name: "Report", live_version: 1 } as Awaited<ReturnType<typeof api.getWorkflow>>));
    expect(await screen.findByText(/^Editing main/)).toBeInTheDocument();
  });

  it("says why, and Retry opens it once the service is back, with the focus on Save", async () => {
    vi.mocked(api.getWorkflow).mockRejectedValueOnce(new Error("Can't reach the Sarati server.")).mockRejectedValueOnce(new Error("Still away."));
    render(<WorkflowEditPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't open this workflow for editingCan't reach the Sarati server.");
    nothingClaimed();

    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Still away.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/^Editing main/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save new version" })).toHaveFocus();
  });

  it("leads to all workflows when it is gone, and offers no Retry", async () => {
    vi.mocked(api.getWorkflow).mockRejectedValueOnce(new api.ApiError("Workflow wf-1 not found", 404));
    render(<WorkflowEditPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Workflow not foundIt may have been deleted, or you don't have access.");
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "All workflows" }));
    expect(push).toHaveBeenCalledWith("/");
  });
});

describe("WorkflowEditPage writes nothing for the person on open", () => {
  it.each([false, true])(
    "a step with no account chosen stays so — no unsaved changes, no draft (protected: %s)",
    async (isProtected) => {
      branchIsProtected(isProtected);
      render(<WorkflowEditPage />);
      await waitFor(() => expect(api.runAsAccounts).toHaveBeenCalled());
      await pastAutosave();

      expect(params().connectionId).toBeUndefined();
      expect(useWorkflow.getState().dirty).toBe(false);
      expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();
      expect(storedDraft()).toBeNull();
    },
  );

  it("with no account to run as, the banner offers to connect one — and still writes nothing", async () => {
    runsAs("none", []);
    render(<WorkflowEditPage />);

    expect(await screen.findByTestId("connect-capture-banner")).toHaveTextContent(
      "1 app needs connecting — those steps will run as the account you connect.",
    );
    expect(screen.getByTestId("connect-app-gmail")).toHaveTextContent("Connect Gmail");
    await pastAutosave();
    expect(params().connectionId).toBeUndefined();
    expect(useWorkflow.getState().dirty).toBe(false);
  });
});

describe("WorkflowEditPage with a stored draft", () => {
  it("never writes over it before the person answers, even when the canvas changes meanwhile", async () => {
    localStorage.setItem(draftKey, JSON.stringify(unsaved));
    const first = render(<WorkflowEditPage />);
    await screen.findByText("Resume your draft?");

    // A composer turn the editor rejoined lands a batch while the question is open.
    act(() => useWorkflow.getState().resumeDraftIr(docOf("composer@example.test")));
    expect(useWorkflow.getState().dirty).toBe(true);
    await pastAutosave();
    act(() => void window.dispatchEvent(new Event("pagehide")));
    expect(storedDraft()).toMatchObject(unsaved);

    first.unmount();
    render(<WorkflowEditPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Continue draft" }));
    expect(recipient()).toBe("my-unsaved-edit@example.test");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
  });

  it("once the person answers, their edits are kept as a draft again", async () => {
    localStorage.setItem(draftKey, JSON.stringify(unsaved));
    render(<WorkflowEditPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Start fresh" }));
    expect(recipient()).toBe("ops@example.test");
    expect(storedDraft()).toBeNull();

    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "new@example.test" } }));
    await pastAutosave();
    await waitFor(() => expect(storedDraft()).toMatchObject({ ir: docOf("new@example.test") }));
  });
});

describe("WorkflowEditPage on a branch cut from a higher-numbered version", () => {
  const forked = docOf("as-on-main@example.test");
  const slot = "orchestr:draft:user-1:wf-1@lane";
  const saveFrom = async () => {
    vi.mocked(api.commitVersion).mockResolvedValue({ id: "v2", version_number: 2 } as api.WorkflowVersionSummary);
    await userEvent.click(screen.getByRole("button", { name: /Save to lane/ }));
    return vi.mocked(api.commitVersion).mock.lastCall![1].base_version_id;
  };
  beforeEach(() => {
    search = "?branch=lane";
    vi.mocked(api.listVersions).mockResolvedValue({
      workflow_id: "wf-1",
      versions: [
        { id: "lane-1", version_number: 1, workflow_json: head, created_at: "2026-09-20T09:00:00.000Z" },
        { id: "main-4", version_number: 4, workflow_json: forked, is_fork_point: true, created_at: "2026-09-10T09:00:00.000Z" },
      ],
    });
  });

  it("saves a draft an earlier release kept there against the version that release had opened, so it never undoes the branch's own", async () => {
    localStorage.setItem(slot, JSON.stringify(unsaved));
    render(<WorkflowEditPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Continue draft" }));

    expect(await saveFrom()).toBe("main-4");
  });

  it("saves a draft made on the branch's own version against that one, with nothing to ask", async () => {
    const first = render(<WorkflowEditPage />);
    await screen.findByRole("button", { name: /Save to lane/ });
    expect(recipient()).toBe("ops@example.test");
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "new@example.test" } }));
    await pastAutosave();
    first.unmount();
    expect(loadDrafts("user-1", "wf-1@lane")).toMatchObject([{ base: { versionId: "lane-1", ir: head } }]);

    render(<WorkflowEditPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Continue draft" }));
    expect(await saveFrom()).toBe("lane-1");
  });
});

describe("WorkflowEditPage on a branch that is gone", () => {
  const slot = "orchestr:draft:user-1:~tab:wf-1@second";
  const onSecond = { ...unsaved, base: { versionId: "second-2", ir: docOf("saved-on-second@example.test") } };
  const said = () => vi.spyOn(toast, "info");
  const opensMain = async () => {
    render(<WorkflowEditPage />);
    return screen.findByRole("button", { name: /Save new version/ });
  };
  const savedAgainst = async () => {
    vi.mocked(api.commitVersion).mockResolvedValue({ id: "v2", version_number: 2 } as api.WorkflowVersionSummary);
    await userEvent.click(await screen.findByRole("button", { name: "Continue draft" }));
    await userEvent.click(screen.getByRole("button", { name: /Save new version/ }));
    return vi.mocked(api.commitVersion).mock.lastCall![1];
  };

  it.each(["?branch=second", "?branch=second&v=2"])("opens main in its place, for %s, and says so", async (address) => {
    const info = said();
    search = address;
    vi.mocked(api.listVersions).mockRejectedValueOnce(new api.ApiError("Branch not found: second", 404));
    const { rerender } = render(<WorkflowEditPage />);
    await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith("/workflows/wf-1/edit"));
    expect(info).toHaveBeenCalledExactlyOnceWith("“second” is gone; this is main");
    expect(screen.queryByRole("button", { name: /Save/ })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("Opening the editor…")).toBeInTheDocument();

    search = "";
    rerender(<WorkflowEditPage />);
    expect(await screen.findByText(/^Editing main/)).toBeInTheDocument();
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("says nothing of the kind while the branches are loading, nor when they couldn't be", async () => {
    const info = said();
    search = "?branch=second";
    let fail = (_: Error) => {};
    vi.mocked(api.listBranches).mockReturnValue(new Promise((_, reject) => (fail = reject)));
    render(<WorkflowEditPage />);
    await waitFor(() => expect(api.listBranches).toHaveBeenCalled());
    expect(screen.getByText("Opening the editor…")).toBeInTheDocument();
    await act(async () => fail(new Error("offline")));

    expect(await screen.findByRole("button", { name: /Save to second/ })).toBeInTheDocument();
    expect(info).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it("offers the edits left unsaved there on main, to be merged with what main holds", async () => {
    localStorage.setItem(slot, JSON.stringify(onSecond));
    await opensMain();
    expect(screen.getByRole("dialog")).toHaveTextContent("made on “second”, which is gone. Continue them on main");
    expect(await savedAgainst()).toMatchObject({ branch: "main", base_version_id: "second-2", workflow_json: unsaved.ir });
  });

  it("says they can't be saved there while main is protected", async () => {
    branchIsProtected(true);
    localStorage.setItem(slot, JSON.stringify(onSecond));
    await opensMain();
    expect(screen.getByRole("dialog")).toHaveTextContent("which is gone. Main is protected, so you can open them there but not save them.");
  });

  it("has nothing to merge them with once main holds what the branch held", async () => {
    localStorage.setItem(`${slot}#v2`, JSON.stringify({ ...onSecond, base: { versionId: "second-2", ir: head } }));
    await opensMain();
    expect(await savedAgainst()).toMatchObject({ branch: "main", base_version_id: "v1", workflow_json: unsaved.ir });
  });

  it.each([
    ["on a branch that is still there", () => localStorage.setItem(slot.replace("second", "lane"), JSON.stringify(onSecond))],
    ["kept by a release that didn't note what they were made on", () => localStorage.setItem(slot, JSON.stringify(unsaved))],
    [
      "when nobody can tell which branches there are",
      () => {
        localStorage.setItem(slot, JSON.stringify(onSecond));
        vi.mocked(api.listBranches).mockRejectedValue(new Error("offline"));
      },
    ],
  ])("leaves edits alone %s", async (_, given) => {
    given();
    await opensMain();
    expect(screen.queryByText("Resume your draft?")).not.toBeInTheDocument();
    expect(localStorage).toHaveLength(1);
  });
});

describe("WorkflowEditPage on a protected branch", () => {
  it("tells the store its canvas can't be saved, so nothing writes to it for the person", async () => {
    branchIsProtected(true);
    render(<WorkflowEditPage />);

    expect(await screen.findByText("main is protected · start a branch and open a review to change it")).toBeInTheDocument();
    expect(useWorkflow.getState().editBranchProtected).toBe(true);
    expect(screen.getByRole("button", { name: /Save new version/ })).toHaveAttribute("aria-disabled", "true");
  });
});

describe("WorkflowEditPage when a save finds nothing new", () => {
  const editRecipient = () =>
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "new@example.test" } }));

  it("says in the header which version already holds the canvas, until the next edit", async () => {
    render(<WorkflowEditPage />);
    await screen.findByText(/^Editing main · v\d+ stays live until a newer version is published on the Overview page$/);
    editRecipient();
    vi.mocked(api.commitVersion).mockResolvedValue({
      id: "v1",
      version_number: 1,
      no_changes: true,
      workflow_json: useWorkflow.getState().workflowJson,
    } as Awaited<ReturnType<typeof api.commitVersion>>);

    await userEvent.click(screen.getByRole("button", { name: /Save new version/ }));

    expect(await screen.findByText("Already saved as v1")).toBeInTheDocument();
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "other@example.test" } }));
    expect(screen.queryByText("Already saved as v1")).toBeNull();
  });

  it("says so after a rebase that lands on what the moved-on head already holds", async () => {
    render(<WorkflowEditPage />);
    await screen.findByText(/^Editing main · v\d+ stays live until a newer version is published on the Overview page$/);
    editRecipient();
    const mine = useWorkflow.getState().workflowJson!;
    act(() =>
      useWorkflow.setState({
        branchMoved: { currentHeadVersionId: "v2", currentHeadVersionNumber: 2, baseVersionId: "v1" },
      }),
    );
    vi.mocked(api.listVersions).mockResolvedValue({
      workflow_id: "wf-1",
      versions: [
        { id: "v1", version_number: 1, workflow_json: head },
        { id: "v2", version_number: 2, workflow_json: mine },
      ],
    } as Awaited<ReturnType<typeof api.listVersions>>);
    vi.mocked(api.composeMerge).mockResolvedValue({ merged: mine, conflicts: [] });

    await userEvent.click(await screen.findByRole("button", { name: "Rebase onto latest" }));

    expect(await screen.findByText("Already saved as v2")).toBeInTheDocument();
    expect(api.commitVersion).not.toHaveBeenCalled();
  });
});

describe("WorkflowEditPage when the branch moved on while you edited", () => {
  /** An edit and its message, saved after the branch moved on to v2, which holds the same steps as v1. */
  const saveOverMoved = async (user: ReturnType<typeof userEvent.setup>) => {
    render(<WorkflowEditPage />);
    await screen.findByText(/^Editing main · v\d+ stays live until a newer version is published on the Overview page$/);
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "new@example.test" } }));
    const mine = useWorkflow.getState().workflowJson!;
    vi.mocked(api.commitVersion).mockRejectedValueOnce(
      new api.ApiError("moved", 409, "branch_moved", {
        code: "branch_moved",
        current_head_version_id: "v2",
        current_head_version_number: 2,
        base_version_id: "v1",
      }),
    );
    vi.mocked(api.listVersions).mockResolvedValue({
      workflow_id: "wf-1",
      versions: [
        { id: "v1", version_number: 1, workflow_json: head },
        { id: "v2", version_number: 2, workflow_json: head },
      ],
    } as Awaited<ReturnType<typeof api.listVersions>>);
    vi.mocked(api.composeMerge).mockResolvedValue({ merged: mine, conflicts: [] });
    await user.type(screen.getByPlaceholderText(/What changed\?/), "New recipient");
    await user.click(screen.getByRole("button", { name: /Save new version/ }));
    return screen.findByRole("button", { name: "Rebase onto latest" });
  };
  const messagesSent = () => vi.mocked(api.commitVersion).mock.calls.map((call) => JSON.stringify(call).includes("New recipient"));

  it("saves with what was typed about it after a rebase, and empties the box", async () => {
    const user = userEvent.setup();
    const rebase = await saveOverMoved(user);
    vi.mocked(api.commitVersion).mockResolvedValueOnce({
      id: "v3",
      version_number: 3,
    } as unknown as Awaited<ReturnType<typeof api.commitVersion>>);

    await user.click(rebase);

    await waitFor(() => expect(messagesSent()).toEqual([true, true]));
    await waitFor(() => expect(useWorkflow.getState().dirty).toBe(false));
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "later@example.test" } }));
    expect(await screen.findByPlaceholderText(/What changed\?/)).toHaveValue("");
  });

  it("keeps what was typed when the save after the rebase fails, or the person stays with their edits", async () => {
    const user = userEvent.setup();
    const rebase = await saveOverMoved(user);
    vi.mocked(api.commitVersion).mockRejectedValueOnce(new api.ApiError("down", 503));

    await user.click(rebase);

    await waitFor(() => expect(messagesSent()).toEqual([true, true]));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Rebase onto latest" })).not.toBeInTheDocument());
    expect(screen.getByPlaceholderText(/What changed\?/)).toHaveValue("New recipient");
  });

  it("keeps focus on Save while it saves, so leaving the dialog with Escape gives it back there", async () => {
    const user = userEvent.setup();
    render(<WorkflowEditPage />);
    await screen.findByText(/^Editing main · v\d+ stays live until a newer version is published on the Overview page$/);
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "new@example.test" } }));
    const saving = Promise.withResolvers<Awaited<ReturnType<typeof api.commitVersion>>>();
    vi.mocked(api.commitVersion).mockReturnValue(saving.promise);
    const save = screen.getByRole("button", { name: /Save new version/ });

    act(() => save.focus());
    await user.keyboard("{Enter}");
    expect(save).toHaveTextContent("Saving…");
    expect(save).toHaveFocus();
    await act(async () =>
      saving.reject(
        new api.ApiError("moved", 409, "branch_moved", {
          code: "branch_moved",
          current_head_version_id: "v2",
          current_head_version_number: 2,
          base_version_id: "v1",
        }),
      ),
    );
    expect(await screen.findByRole("alertdialog", { name: "This branch moved on" })).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Save new version/ })).toHaveFocus();
  });

  const moved = new api.ApiError("moved", 409, "branch_moved", {
    code: "branch_moved",
    current_head_version_id: "v2",
    current_head_version_number: 2,
    base_version_id: "v1",
  });

  it.each(["Rebase onto latest", "Discard my changes"])("gives focus back to Save, held with nothing to save, once %s settles it", async (choice) => {
    const user = userEvent.setup();
    render(<WorkflowEditPage />);
    await screen.findByText(/^Editing main · v\d+ stays live until a newer version is published on the Overview page$/);
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "new@example.test" } }));
    const mine = useWorkflow.getState().workflowJson!;
    vi.mocked(api.commitVersion)
      .mockRejectedValueOnce(moved)
      .mockResolvedValueOnce({ id: "v3", version_number: 3 } as Awaited<ReturnType<typeof api.commitVersion>>);
    vi.mocked(api.listVersions).mockResolvedValue({
      workflow_id: "wf-1",
      versions: [
        { id: "v1", version_number: 1, workflow_json: head },
        { id: "v2", version_number: 2, workflow_json: docOf("theirs@example.test") },
      ],
    } as Awaited<ReturnType<typeof api.listVersions>>);
    vi.mocked(api.composeMerge).mockResolvedValue({ merged: mine, conflicts: [] });

    act(() => screen.getByRole("button", { name: /Save new version/ }).focus());
    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("alertdialog", { name: "This branch moved on" });
    act(() => within(dialog).getByRole("button", { name: choice }).focus());
    await user.keyboard("{Enter}");

    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument());
    const save = screen.getByRole("button", { name: /Save new version/ });
    expect(save).toHaveFocus();
    expect(save).toHaveAttribute("aria-disabled", "true");
  });
});

describe("WorkflowEditPage once a save goes through", () => {
  it("keeps focus on Save, held now there is nothing to save", async () => {
    const user = userEvent.setup();
    render(<WorkflowEditPage />);
    await screen.findByText(/^Editing main · v\d+ stays live until a newer version is published on the Overview page$/);
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "new@example.test" } }));
    vi.mocked(api.commitVersion).mockResolvedValue({ id: "v2", version_number: 2 } as Awaited<
      ReturnType<typeof api.commitVersion>
    >);
    const save = screen.getByRole("button", { name: /Save new version/ });

    act(() => save.focus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument());
    expect(save).toHaveFocus();
    expect(save).toHaveAttribute("aria-disabled", "true");

    await user.keyboard("{Enter}");
    expect(api.commitVersion).toHaveBeenCalledTimes(1);
  });
});

describe("WorkflowEditPage with another tab on the same workflow", () => {
  // Another tab's editor, seen from here: only what it keeps in the browser.
  const otherTab = draftKeyOf("user-1", "wf-1", "other");
  const otherTabKeeps = () => saveDraft("user-1", otherTab, { ...unsaved, base: { versionId: "v1", ir: head } });

  it("leaves that tab's draft alone while it autosaves, saves and rebases its own", async () => {
    render(<WorkflowEditPage />);
    await screen.findByRole("button", { name: /Save new version/ });
    otherTabKeeps();
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "here@example.test" } }));
    await pastAutosave();
    expect(storedDrafts().map((d) => d.ir)).toEqual([docOf("here@example.test"), unsaved.ir]);

    vi.mocked(api.commitVersion).mockResolvedValue({ id: "v2", version_number: 2 } as api.WorkflowVersionSummary);
    await userEvent.click(screen.getByRole("button", { name: /Save new version/ }));
    await waitFor(() => expect(storedDrafts().map((d) => d.key)).toEqual([otherTab]));
  });

  it("takes that tab's draft over when asked to, to be saved against the version it was edited from", async () => {
    saveDraft("user-1", otherTab, { ...unsaved, base: { versionId: "v0", ir: docOf("older@example.test") } });
    render(<WorkflowEditPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Continue draft" }));

    expect(recipient()).toBe("my-unsaved-edit@example.test");
    expect(useWorkflow.getState().baseVersionId).toBe("v0");
    expect(storedDrafts()).toEqual([expect.objectContaining({ ir: unsaved.ir, base: { versionId: "v0", ir: docOf("older@example.test") } })]);
    expect(storedDraft()?.key).not.toBe(otherTab);
  });

  it("asks about the newest draft that isn't what the workflow already holds, and drops the ones that are", async () => {
    otherTabKeeps();
    saveDraft("user-1", draftKeyOf("user-1", "wf-1", "saved"), { ...unsaved, ir: head, savedAt: "2026-10-02T09:00:00.000Z" });
    render(<WorkflowEditPage />);

    await screen.findByText("Resume your draft?");
    expect(storedDrafts().map((d) => d.key)).toEqual([otherTab]);
  });
});

describe("WorkflowEditPage that can't open its workflow", () => {
  it.each([
    ["keeps its drafts while signed out", new api.ApiError("This session has ended", 401, "session_ended"), 1],
    ["drops its drafts once it is gone, or no longer yours to read: nobody could open them", new api.ApiError("Workflow wf-1 not found", 404), 0],
  ])("%s", async (_, refusal, left) => {
    const slots = ["wf-1", "wf-1@lane", "wf-1#v1"];
    for (const slot of slots) saveDraft("user-1", draftKeyOf("user-1", slot, "left"), unsaved);
    saveDraft("user-1", draftKeyOf("user-1", "wf-2", "left"), unsaved);
    vi.mocked(api.getWorkflow).mockRejectedValue(refusal);
    render(<WorkflowEditPage />);

    await screen.findByRole("alert");
    expect([...slots, "wf-2"].map((slot) => loadDrafts("user-1", slot).length)).toEqual([left, left, left, 1]);
  });
});

describe("WorkflowEditPage once nothing is unsaved", () => {
  const edit = (to: string) => act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to } }));
  const openWithADraft = async () => {
    const view = render(<WorkflowEditPage />);
    await screen.findByRole("button", { name: /Save new version/ });
    edit("new@example.test");
    await pastAutosave();
    expect(storedDrafts()).toHaveLength(1);
    return view;
  };

  it("keeps no draft of edits you took back", async () => {
    const { unmount } = await openWithADraft();
    edit("ops@example.test");
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    unmount();
    expect(storedDrafts()).toEqual([]);
  });

  it("keeps no draft of edits the composer saved", async () => {
    const { unmount } = await openWithADraft();
    vi.mocked(api.commitVersion).mockResolvedValue({ id: "v2", version_number: 2 } as api.WorkflowVersionSummary);
    await act(async () => void (await useWorkflow.getState().saveDeployedEdits()));
    unmount();
    expect(storedDrafts()).toEqual([]);
  });
});

describe("WorkflowEditPage with a draft an earlier release kept", () => {
  const older = docOf("older@example.test");
  const versionsMadeOn = (first: string, second: string) =>
    vi.mocked(api.listVersions).mockResolvedValue({
      workflow_id: "wf-1",
      versions: [
        { id: "v2", version_number: 2, workflow_json: head, created_at: second },
        { id: "v1", version_number: 1, workflow_json: older, created_at: first },
      ],
    });

  it.each([
    ["before the newest version is saved against the one it was made on, so that one is merged with", "2026-10-02T09:00:00.000Z", "v1"],
    ["after the newest version is saved against that one", "2026-09-30T09:00:00.000Z", "v2"],
  ])("%s", async (_, second, base) => {
    versionsMadeOn("2026-09-29T09:00:00.000Z", second);
    localStorage.setItem(draftKey, JSON.stringify(unsaved));
    render(<WorkflowEditPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Continue draft" }));
    vi.mocked(api.commitVersion).mockResolvedValue({ id: "v3", version_number: 3 } as api.WorkflowVersionSummary);
    await userEvent.click(screen.getByRole("button", { name: /Save new version/ }));

    expect(vi.mocked(api.commitVersion).mock.lastCall![1].base_version_id).toBe(base);
  });

  it("asks nothing about one that is just the older version, and drops it", async () => {
    versionsMadeOn("2026-09-29T09:00:00.000Z", "2026-10-02T09:00:00.000Z");
    localStorage.setItem(draftKey, JSON.stringify({ ...unsaved, ir: older }));
    render(<WorkflowEditPage />);
    await screen.findByRole("button", { name: /Save new version/ });
    await waitFor(() => expect(storedDrafts()).toEqual([]));

    expect(screen.queryByText("Resume your draft?")).toBeNull();
    expect(recipient()).toBe("ops@example.test");
  });
});

describe("WorkflowEditPage in a browser with no room for a draft", () => {
  const edit = (to: string) => act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to } }));

  it("says so once, while the edits can still be saved, and never that a draft was saved", async () => {
    const room = refuseDrafts();
    const failed = vi.spyOn(toast, "error");
    const succeeded = vi.spyOn(toast, "success");
    render(<WorkflowEditPage />);
    await screen.findByRole("button", { name: /Save new version/ });
    edit("a@example.test");
    await pastAutosave();
    edit("b@example.test");
    await pastAutosave();
    expect(failed.mock.calls).toEqual([["This browser can't keep a draft", expect.stringContaining("Save your edits before you leave")]]);

    await userEvent.click(screen.getByRole("button", { name: "Back to workflow" }));
    expect(succeeded).not.toHaveBeenCalled();
    room.mockRestore();
    await userEvent.click(screen.getByRole("button", { name: "Back to workflow" }));
    expect(succeeded.mock.calls).toEqual([["Draft saved"]]);
    expect(storedDraft()).toMatchObject({ ir: docOf("b@example.test") });
  });
});

describe("WorkflowEditPage left while it saves", () => {
  const leaveWhileSaving = async (leave = () => userEvent.click(screen.getByRole("button", { name: "Back to workflow" }))) => {
    const { unmount } = render(<WorkflowEditPage />);
    await screen.findByRole("button", { name: /^Save / });
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "new@example.test" } }));
    const answer = Promise.withResolvers<Awaited<ReturnType<typeof api.commitVersion>>>();
    vi.mocked(api.commitVersion).mockReturnValue(answer.promise);
    await userEvent.click(screen.getByRole("button", { name: /Save new version/ }));
    await leave();
    unmount();
    return answer;
  };
  const v2 = { id: "v2", version_number: 2 } as api.WorkflowVersionSummary;

  it.each([
    ["the Back button", undefined],
    ["the browser's own", async () => undefined],
  ])("keeps the draft of your edits when the save then fails, left by %s", async (_, leave) => {
    const answer = await leaveWhileSaving(leave);
    await act(async () => answer.reject(new Error("The service is unreachable.")));

    expect(storedDrafts()).toEqual([
      expect.objectContaining({ ir: docOf("new@example.test"), base: { versionId: "v1", ir: head } }),
    ]);
  });

  it("drops the draft once the save took it", async () => {
    const answer = await leaveWhileSaving();
    await act(async () => answer.resolve(v2));

    expect(storedDraft()).toBeNull();
  });

  it("keeps a draft you went on editing during the save, to be saved on the version that save made", async () => {
    const answer = await leaveWhileSaving(async () =>
      act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "later@example.test" } })),
    );
    await act(async () => answer.resolve(v2));

    expect(storedDraft()).toMatchObject({
      ir: docOf("later@example.test"),
      base: { versionId: "v2", ir: docOf("new@example.test") },
    });
  });

  it("leaves the address you went to alone when it saved from an older version", async () => {
    search = "?v=1";
    const replaced = vi.spyOn(window.history, "replaceState");
    const answer = await leaveWhileSaving();
    await act(async () => answer.resolve(v2));

    expect(replaced).not.toHaveBeenCalled();
  });
});

describe("WorkflowEditPage from an older version", () => {
  // Next hands an address the page writes itself back through useSearchParams, like a navigation.
  beforeEach(() => {
    vi.spyOn(window.history, "replaceState").mockImplementation((_data, _title, url) => {
      search = new URL(String(url), window.location.href).search;
    });
    vi.mocked(api.listVersions).mockResolvedValue({
      workflow_id: "wf-1",
      versions: [
        { id: "v1", version_number: 1, workflow_json: docOf("first@example.test") },
        { id: "v2", version_number: 2, workflow_json: docOf("second@example.test") },
      ],
    } as Awaited<ReturnType<typeof api.listVersions>>);
    search = "?v=1";
  });

  const savedAs = (version_number: number, extras = {}) =>
    vi.mocked(api.rollbackVersion).mockResolvedValueOnce({ id: `v${version_number}`, version_number, workflow_json: docOf("first@example.test"), ...extras } as Awaited<
      ReturnType<typeof api.rollbackVersion>
    >);
  const rollbacks = () => vi.mocked(api.rollbackVersion).mock.calls;

  const saveAnEdit = async () => {
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "new@example.test" } }));
    vi.mocked(api.commitVersion).mockResolvedValue({ id: "v3", version_number: 3 } as Awaited<
      ReturnType<typeof api.commitVersion>
    >);
    await userEvent.click(screen.getByRole("button", { name: /Save new version/ }));
    await waitFor(() => expect(search).toBe(""));
  };

  it("becomes the newest once saved, on the canvas it already shows", async () => {
    render(<WorkflowEditPage />);
    await waitFor(() => expect(recipient()).toBe("first@example.test"));
    await saveAnEdit();
    await screen.findByText(/^Editing main · v\d+ stays live until a newer version is published on the Overview page$/);

    expect(recipient()).toBe("new@example.test");
    expect(api.listVersions).toHaveBeenCalledTimes(1);
    expect(["wf-1", "wf-1#v1"].flatMap((slot) => loadDrafts("user-1", slot))).toEqual([]);
  });

  it("can be brought back as it is", async () => {
    render(<WorkflowEditPage />);
    await waitFor(() => expect(recipient()).toBe("first@example.test"));
    savedAs(3);
    const save = screen.getByRole("button", { name: "Save v1 as the newest" });
    expect(save).not.toHaveAttribute("aria-disabled");
    await userEvent.click(save);
    await waitFor(() => expect(search).toBe(""));

    expect(save).toHaveTextContent("Save new version");
    expect(rollbacks()).toEqual([["wf-1", 1, { branch: "main", base_version_id: "v2", commit_message: "Back to v1" }]]);
    expect(api.commitVersion).not.toHaveBeenCalled();
    expect(save).toHaveAttribute("aria-disabled", "true");
  });

  it("is brought back with the message written for it, on its branch", async () => {
    search = "?v=1&branch=lane";
    render(<WorkflowEditPage />);
    await waitFor(() => expect(recipient()).toBe("first@example.test"));
    savedAs(3);
    await userEvent.type(screen.getByRole("textbox", { name: "Version comment" }), " The totals were wrong ");
    await userEvent.click(screen.getByRole("button", { name: "Save v1 as the newest" }));

    await waitFor(() => expect(search).toBe("?branch=lane"));
    expect(rollbacks()).toEqual([["wf-1", 1, { branch: "lane", base_version_id: "v2", commit_message: "The totals were wrong" }]]);
  });

  it("can be brought back on a protected branch, until it is edited", async () => {
    branchIsProtected(true);
    render(<WorkflowEditPage />);
    expect(await screen.findByText("main is protected · v1 can be saved as the newest, unchanged")).toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save v1 as the newest" });
    expect(save).not.toHaveAttribute("title");

    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "new@example.test" } }));
    expect(save).toHaveTextContent("Save new version");
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(save).toHaveAttribute("title", "main is protected — changes come in through a review");
    expect(screen.getByText("main is protected · start a branch and open a review to change it")).toBeInTheDocument();
    await userEvent.click(save);
    expect(api.commitVersion).not.toHaveBeenCalled();

    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "first@example.test" } }));
    savedAs(3);
    await userEvent.click(save);
    await waitFor(() => expect(search).toBe(""));
    expect(rollbacks()).toHaveLength(1);
    expect(screen.getByText("main is protected · start a branch and open a review to change it")).toBeInTheDocument();
    expect(save).toHaveAttribute("aria-disabled", "true");
  });

  it("can be brought back with a field empty that is required by now", async () => {
    vi.mocked(api.listVersions).mockResolvedValue({
      workflow_id: "wf-1",
      versions: [
        { id: "v1", version_number: 1, workflow_json: docOf("") },
        { id: "v2", version_number: 2, workflow_json: docOf("second@example.test") },
      ],
    } as Awaited<ReturnType<typeof api.listVersions>>);
    render(<WorkflowEditPage />);
    await waitFor(() => expect(recipient()).toBe(""));
    await waitFor(() => expect(api.runAsAccounts).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /^Fill in to save/ })).not.toBeInTheDocument();
    savedAs(3);
    await userEvent.click(screen.getByRole("button", { name: "Save v1 as the newest" }));

    await waitFor(() => expect(search).toBe(""));
    expect(rollbacks()).toHaveLength(1);
  });

  it("says why when it couldn't be brought back, and can be tried again", async () => {
    const said = vi.spyOn(toast, "error");
    render(<WorkflowEditPage />);
    await waitFor(() => expect(recipient()).toBe("first@example.test"));
    vi.mocked(api.rollbackVersion).mockRejectedValueOnce(new Error("Couldn't reach Sarati."));
    const save = screen.getByRole("button", { name: "Save v1 as the newest" });
    const words = screen.getByRole("textbox", { name: "Version comment" });
    await userEvent.type(words, "Wrong totals");
    await userEvent.click(save);

    await waitFor(() => expect(said).toHaveBeenCalledWith("Couldn't save v1 as the newest", "Couldn't reach Sarati."));
    expect(search).toBe("?v=1");
    expect(words).toHaveValue("Wrong totals");
    expect(save).not.toHaveAttribute("aria-disabled");
  });

  describe("when somebody saved first", () => {
    const moved = (author: string | null = "Omar Haddad", message: string | null = "Faster totals") =>
      new api.ApiError("moved", 409, "branch_moved", {
        code: "branch_moved",
        current_head_version_id: "v3",
        current_head_version_number: 3,
        base_version_id: "v2",
        current_head_author: author,
        current_head_message: message,
      });
    const bringBack = async (refusal = moved()) => {
      render(<WorkflowEditPage />);
      await waitFor(() => expect(recipient()).toBe("first@example.test"));
      vi.mocked(api.rollbackVersion).mockRejectedValueOnce(refusal);
      await userEvent.click(screen.getByRole("button", { name: "Save v1 as the newest" }));
      return screen.findByRole("alertdialog", { name: "This branch moved on" });
    };

    it("says who saved what and offers no rebase; saved again from there, it goes on top of that", async () => {
      const dialog = await bringBack();
      expect(dialog).toHaveTextContent("Omar Haddad saved v3 (“Faster totals”) after you opened v1, so v1 isn't saved yet.");
      expect(within(dialog).getAllByRole("button").map((b) => b.textContent)).toEqual(["Stay on v1", "Open v3"]);
      await userEvent.click(within(dialog).getByRole("button", { name: "Stay on v1" }));
      expect(rollbacks()).toHaveLength(1);
      expect(search).toBe("?v=1");

      savedAs(4);
      await userEvent.click(screen.getByRole("button", { name: "Save v1 as the newest" }));
      await waitFor(() => expect(search).toBe(""));
      expect(rollbacks().map(([, , sent]) => sent.base_version_id)).toEqual(["v2", "v3"]);
      expect(recipient()).toBe("first@example.test");
    });

    it("names nobody and quotes nothing it wasn't told", async () => {
      expect(await bringBack(moved(null, null))).toHaveTextContent("Someone saved v3 after you opened v1, so v1 isn't saved yet.");
    });

    it("opens what they saved, as the branch's newest", async () => {
      const dialog = await bringBack();
      vi.mocked(api.listVersions).mockResolvedValue({
        workflow_id: "wf-1",
        versions: [{ id: "v3", version_number: 3, workflow_json: docOf("third@example.test") }],
      } as Awaited<ReturnType<typeof api.listVersions>>);
      await userEvent.click(within(dialog).getByRole("button", { name: "Open v3" }));

      await waitFor(() => expect(search).toBe(""));
      expect(recipient()).toBe("third@example.test");
      expect(screen.getByRole("button", { name: "Save new version" })).toHaveAttribute("aria-disabled", "true");
      expect(rollbacks()).toHaveLength(1);
    });

    it("says why when that can't be opened, and stays", async () => {
      const said = vi.spyOn(toast, "error");
      const dialog = await bringBack();
      vi.mocked(api.listVersions).mockRejectedValueOnce(new Error("Couldn't reach Sarati."));
      await userEvent.click(within(dialog).getByRole("button", { name: "Open v3" }));

      await waitFor(() => expect(said).toHaveBeenCalledWith("Couldn't open the latest version", "Couldn't reach Sarati."));
      expect(within(dialog).getByRole("button", { name: "Open v3" })).toHaveFocus();
      expect(recipient()).toBe("first@example.test");
    });

    it("offers the rebase for an edit made while it ran", async () => {
      render(<WorkflowEditPage />);
      await waitFor(() => expect(recipient()).toBe("first@example.test"));
      const answer = Promise.withResolvers<never>();
      vi.mocked(api.rollbackVersion).mockReturnValueOnce(answer.promise);
      await userEvent.click(screen.getByRole("button", { name: "Save v1 as the newest" }));
      act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "later@example.test" } }));
      await act(async () => answer.reject(moved()));

      expect(screen.getByRole("button", { name: "Rebase onto latest" })).toBeInTheDocument();
    });

    it("never brings it back after a rebase that ends on what they saved", async () => {
      render(<WorkflowEditPage />);
      await waitFor(() => expect(recipient()).toBe("first@example.test"));
      act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "third@example.test" } }));
      vi.mocked(api.commitVersion).mockRejectedValueOnce(moved());
      await userEvent.click(screen.getByRole("button", { name: "Save new version" }));
      const theirs = docOf("third@example.test");
      vi.mocked(api.listVersions).mockResolvedValue({
        workflow_id: "wf-1",
        versions: [{ id: "v3", version_number: 3, workflow_json: theirs }],
      } as Awaited<ReturnType<typeof api.listVersions>>);
      vi.mocked(api.composeMerge).mockResolvedValue({ merged: theirs, conflicts: [] });
      await userEvent.click(await screen.findByRole("button", { name: "Rebase onto latest" }));

      expect(await screen.findByText("Already saved as v3")).toBeInTheDocument();
      expect(api.rollbackVersion).not.toHaveBeenCalled();
      expect(search).toBe("");
      expect(screen.getByRole("button", { name: "Save new version" })).toHaveAttribute("aria-disabled", "true");
    });
  });

  it("says so when the branch holds the same already", async () => {
    render(<WorkflowEditPage />);
    await waitFor(() => expect(recipient()).toBe("first@example.test"));
    savedAs(2, { no_changes: true });
    await userEvent.click(screen.getByRole("button", { name: "Save v1 as the newest" }));

    expect(await screen.findByText("Already saved as v2")).toBeInTheDocument();
  });

  it("opens that older version again when asked to after the save", async () => {
    const { rerender } = render(<WorkflowEditPage />);
    await waitFor(() => expect(recipient()).toBe("first@example.test"));
    await saveAnEdit();
    rerender(<WorkflowEditPage />);
    search = "?v=1";
    rerender(<WorkflowEditPage />);

    await waitFor(() => expect(recipient()).toBe("first@example.test"));
    expect(api.listVersions).toHaveBeenCalledTimes(2);
  });
});

describe("WorkflowEditPage with a step a save would warn of", () => {
  const warned = { warnings: [{ code: "broken_reference", message: '"Email the report" references {{gone.x}}', node_id: "send_report" }] };
  const line = { name: "1 warning: Email the report" };

  it("says so once it is open, with nothing edited, and opens the step", async () => {
    vi.mocked(api.checkWorkflow).mockResolvedValue(warned);
    render(<WorkflowEditPage />);
    await userEvent.click(await screen.findByRole("button", line, { timeout: 3000 }));
    expect(openStep.mock.calls).toEqual([["send_report"]]);
    expect(api.checkWorkflow).toHaveBeenCalledExactlyOnceWith("wf-1", head);
  });

  it("names a required field that is empty first, as that one stops the save", async () => {
    vi.mocked(api.checkWorkflow).mockResolvedValue(warned);
    render(<WorkflowEditPage />);
    await screen.findByRole("button", line, { timeout: 3000 });
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "" } }));
    expect(await screen.findByRole("button", { name: "Fill in to save: Email the report: To" })).toBeInTheDocument();
    expect(screen.queryByRole("button", line)).not.toBeInTheDocument();
  });
});

describe("WorkflowEditPage with a required field emptied", () => {
  it("names the field and its step beside a held Save, and opens that step on a click", async () => {
    render(<WorkflowEditPage />);
    await waitFor(() => expect(api.runAsAccounts).toHaveBeenCalled());
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "" } }));

    const line = await screen.findByRole("button", { name: "Fill in to save: Email the report: To" });
    expect(screen.getByRole("button", { name: "Save new version" })).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(line);
    expect(openStep.mock.calls).toEqual([["send_report"]]);

    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "a@example.test" } }));
    await waitFor(() => expect(line).not.toBeInTheDocument());
  });

  it("holds Save for a step's name that is too long once anything is edited, and names the step", async () => {
    render(<WorkflowEditPage />);
    await waitFor(() => expect(api.runAsAccounts).toHaveBeenCalled());
    const long = "Report ".repeat(30);
    act(() => useWorkflow.getState().updateIrNode("send_report", { name: long }));

    await userEvent.click(await screen.findByRole("button", { name: `Fill in to save: ${long}: shorter name` }));
    expect(openStep.mock.calls).toEqual([["send_report"]]);
    expect(screen.getByRole("button", { name: "Save new version" })).toHaveAttribute("aria-disabled", "true");

    act(() => useWorkflow.getState().updateIrNode("send_report", { name: "Report" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save new version" })).not.toHaveAttribute("aria-disabled", "true"));
  });

  it.each([
    [390, true],
    [1440, false],
  ])("opens the step at %i px where the composer may cover it: closed first is %s", async (width, closed) => {
    windowOf(width);
    composer = true;
    render(<WorkflowEditPage />);
    await userEvent.click(await screen.findByTestId("composer-panel-toggle"));
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "" } }));

    await userEvent.click(await screen.findByRole("button", { name: "Fill in to save: Email the report: To" }));

    expect(openStep.mock.calls).toEqual([["send_report"]]);
    expect(screen.getByLabelText("Composer").hasAttribute("inert")).toBe(closed);
    expect(screen.getByRole("main")).not.toHaveAttribute("inert");
  });
});

describe("WorkflowEditPage on a workflow never published", () => {
  it("says it is editing a draft, not the live workflow", async () => {
    vi.mocked(api.getWorkflow).mockResolvedValue({ name: "Report", live_version: null } as Awaited<
      ReturnType<typeof api.getWorkflow>
    >);
    render(<WorkflowEditPage />);

    expect(
      await screen.findByText("Editing a draft · saving makes a new version, which runs on its own once published"),
    ).toBeInTheDocument();
  });
});

describe("WorkflowEditPage on the example", () => {
  const strip = () => screen.queryByRole("region", { name: "Example" });
  const opened = async (source: string) => {
    vi.mocked(api.getWorkflow).mockResolvedValue({ name: "Report", live_version: 1, source } as Awaited<ReturnType<typeof api.getWorkflow>>);
    vi.mocked(api.listReviews).mockResolvedValue({
      reviews: [{ id: "r1", status: "open", title: "Add Swiss francs" }],
    } as Awaited<ReturnType<typeof api.listReviews>>);
    vi.mocked(api.listVersions).mockResolvedValue({
      workflow_id: "wf-1",
      versions: [{ id: "v1", version_number: 1, workflow_json: docOf("a@example.test") }],
    } as Awaited<ReturnType<typeof api.listVersions>>);
    render(<WorkflowEditPage />);
    await screen.findByRole("button", { name: /Rename/ }); // there only once the workflow is open
  };

  it("points at the review waiting, and keeps unsaved edits as a draft on the way there", async () => {
    await opened("example");
    await waitFor(() => expect(strip()).toBeInTheDocument());
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "new@example.test" } }));
    await userEvent.click(screen.getByRole("button", { name: "Review the change" }));

    expect(push).toHaveBeenCalledWith("/workflows/wf-1/overview?review=r1");
    expect(storedDraft()).toMatchObject({ ir: docOf("new@example.test") });
  });

  it.each([
    ["an ordinary workflow, a copy of the example included", "composer", ""],
    ["a branch of the example", "example", "?branch=lane"],
    ["an older version of the example", "example", "?v=1"],
  ])("says nothing on %s", async (_, source, address) => {
    search = address;
    await opened(source);

    expect(api.listReviews).not.toHaveBeenCalled();
    expect(strip()).toBeNull();
  });
});

describe("WorkflowEditPage opened from a saved template", () => {
  it("shows the setup steps on main, and hiding them drops them from the address", async () => {
    search = "setup=daily-digest";
    const replaceState = vi.spyOn(window.history, "replaceState");
    render(<WorkflowEditPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Setup for daily-digest" }));
    expect(screen.queryByRole("button", { name: "Setup for daily-digest" })).toBeNull();
    expect(replaceState).toHaveBeenCalledWith(null, "", "/workflows/wf-1/edit");
    search = "";
  });

  it("keeps the Composer button beside the canvas, under the setup steps and never over them", async () => {
    search = "setup=daily-digest";
    composer = true;
    render(<WorkflowEditPage />);

    const opener = (await screen.findByRole("button", { name: "Show composer panel" })).parentElement!;
    const canvas = screen.getByRole("main");
    expect(opener).toHaveClass("absolute");
    expect(opener.parentElement).toBe(canvas.parentElement);
    expect(opener.parentElement).toHaveClass("relative");
    expect(opener.parentElement).not.toContainElement(screen.getByRole("button", { name: "Setup for daily-digest" }));
    expect(canvas).toHaveClass("pt-14", "sm:pt-4");
  });

  it.each([
    ["with a composer", true],
    ["without one", false],
  ])("gives the canvas the whole window below the header, %s", async (_, available) => {
    composer = available;
    const { container } = render(<WorkflowEditPage />);

    await screen.findByText(/^Editing/);
    const canvas = screen.getByRole("main");
    expect(container.firstElementChild).toHaveClass("h-dvh");
    expect(canvas).toHaveClass("flex-1", "min-w-0");
    expect(canvas.className).not.toMatch(/max-w-|mx-auto/);
    expect(screen.queryByRole("button", { name: "Show composer panel" }) !== null).toBe(available);
  });

  it("shows no setup steps on a branch", async () => {
    search = "setup=daily-digest&branch=lane";
    vi.mocked(api.listVersions).mockResolvedValue({
      workflow_id: "wf-1",
      versions: [{ id: "v1", version_number: 1, workflow_json: { nodes: [], edges: [] } }],
    } as Awaited<ReturnType<typeof api.listVersions>>);
    render(<WorkflowEditPage />);

    await screen.findByText(/Editing branch "lane"/);
    expect(screen.queryByRole("button", { name: "Setup for daily-digest" })).toBeNull();
    search = "";
  });
});
