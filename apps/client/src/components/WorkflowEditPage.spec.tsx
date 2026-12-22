import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import WorkflowEditPage from "@/components/WorkflowEditPage";
import { useWorkflow } from "@/store/useWorkflow";

let search = "";
vi.mock("./SetupChecklist", () => ({
  default: ({ slug, onDismiss }: { slug: string; onDismiss: () => void }) => (
    <button onClick={onDismiss}>Setup for {slug}</button>
  ),
}));
vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "wf-1" }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock("@/lib/useSessionUserId", () => ({ useSessionUserId: () => "user-1" }));
vi.mock("@/lib/useComposerAvailable", () => ({ useComposerAvailable: () => ({ available: false }) }));
// The canvas itself needs a layout engine jsdom lacks; the banner is the part that reads the document.
vi.mock("./PreviewPanel", async () => {
  const { default: ConnectCaptureBanner } = await import("./ConnectCaptureBanner");
  return { default: () => <ConnectCaptureBanner /> };
});
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getWorkflow: vi.fn(),
  listVersions: vi.fn(),
  listBranches: vi.fn(),
  commitVersion: vi.fn(),
  composeMerge: vi.fn(),
  listNodeTypes: vi.fn(),
  runAsAccounts: vi.fn(),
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
const storedDraft = (): unknown => JSON.parse(localStorage.getItem(draftKey) ?? "null");
const params = (): Record<string, unknown> =>
  (useWorkflow.getState().workflowJson as ReturnType<typeof docOf>).nodes[0]!.parameters as Record<string, unknown>;
// Longer than the autosave's idle debounce.
const pastAutosave = () => act(() => new Promise((resolve) => setTimeout(resolve, 1000)));
const branchIsProtected = (isProtected: boolean) =>
  vi.mocked(api.listBranches).mockResolvedValue({
    branches: [{ name: "main", is_protected: isProtected }],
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
  localStorage.clear();
  useWorkflow.getState().reset();
  vi.mocked(api.getWorkflow).mockResolvedValue({ name: "Report", live_version: 1 } as Awaited<
    ReturnType<typeof api.getWorkflow>
  >);
  vi.mocked(api.listVersions).mockResolvedValue({
    workflow_id: "wf-1",
    versions: [{ id: "v1", version_number: 1, workflow_json: head }],
  } as Awaited<ReturnType<typeof api.listVersions>>);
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
      expect(localStorage.getItem(draftKey)).toBeNull();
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
    expect(storedDraft()).toEqual(unsaved);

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
    expect(localStorage.getItem(draftKey)).toBeNull();

    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "new@example.test" } }));
    await pastAutosave();
    await waitFor(() => expect(storedDraft()).toMatchObject({ ir: docOf("new@example.test") }));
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
    await screen.findByText("Editing the live workflow · saves commit a new version on Sarati");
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
    await screen.findByText("Editing the live workflow · saves commit a new version on Sarati");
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
  it("keeps focus on Save while it saves, so leaving the dialog with Escape gives it back there", async () => {
    const user = userEvent.setup();
    render(<WorkflowEditPage />);
    await screen.findByText("Editing the live workflow · saves commit a new version on Sarati");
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
    await screen.findByText("Editing the live workflow · saves commit a new version on Sarati");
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
    await screen.findByText("Editing the live workflow · saves commit a new version on Sarati");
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

describe("WorkflowEditPage left while it saves", () => {
  const leaveWhileSaving = async () => {
    const { unmount } = render(<WorkflowEditPage />);
    await screen.findByRole("button", { name: /Save new version/ });
    act(() => useWorkflow.getState().updateIrNode("send_report", { parameters: { to: "new@example.test" } }));
    const answer = Promise.withResolvers<Awaited<ReturnType<typeof api.commitVersion>>>();
    vi.mocked(api.commitVersion).mockReturnValue(answer.promise);
    await userEvent.click(screen.getByRole("button", { name: /Save new version/ }));
    await userEvent.click(screen.getByRole("button", { name: "Back to workflow" }));
    unmount();
    return answer;
  };

  it("keeps the draft of your edits when the save then fails", async () => {
    const answer = await leaveWhileSaving();
    await act(async () => answer.reject(new Error("The service is unreachable.")));

    expect(storedDraft()).toMatchObject({ ir: docOf("new@example.test") });
  });

  it("leaves the address you went to alone when it saved from an older version", async () => {
    search = "?v=1";
    const replaced = vi.spyOn(window.history, "replaceState");
    const answer = await leaveWhileSaving();
    await act(async () => answer.resolve({ id: "v2", version_number: 2 } as Awaited<ReturnType<typeof api.commitVersion>>));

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
    await screen.findByText("Editing the live workflow · saves commit a new version on Sarati");

    expect(recipient()).toBe("new@example.test");
    expect(api.listVersions).toHaveBeenCalledTimes(1);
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

describe("WorkflowEditPage on a workflow never published", () => {
  it("says it is editing a draft, not the live workflow", async () => {
    vi.mocked(api.getWorkflow).mockResolvedValue({ name: "Report", live_version: null } as Awaited<
      ReturnType<typeof api.getWorkflow>
    >);
    render(<WorkflowEditPage />);

    expect(
      await screen.findByText("Editing a draft · saves commit a new version, and it runs on its own once published"),
    ).toBeInTheDocument();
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

  it("shows no setup steps on a branch", async () => {
    search = "setup=daily-digest&branch=lane";
    vi.mocked(api.listVersions).mockResolvedValue({
      workflow_id: "wf-1",
      versions: [{ id: "v1", version_number: 1, workflow_json: { nodes: [], edges: [] } }],
    } as Awaited<ReturnType<typeof api.listVersions>>);
    render(<WorkflowEditPage />);

    await screen.findByText(/Editing branch lane/);
    expect(screen.queryByRole("button", { name: "Setup for daily-digest" })).toBeNull();
    search = "";
  });
});
