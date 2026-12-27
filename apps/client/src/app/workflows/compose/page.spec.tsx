import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode, Ref } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as agent from "@/api/agent";
import * as api from "@/api/client";
import * as templatesApi from "@/api/templates";
import ComposeNewWorkflowPage from "@/app/workflows/compose/page";
import type { CanvasHandle } from "@/components/PreviewPanel";
import { alertsAdded } from "@/lib/alertsAdded.testing";
import { draftKeyOf, loadDrafts } from "@/lib/drafts";
import { takeFocusOver } from "@/lib/focusReturn";
import { windowOf } from "@/lib/windowWidth.testing";
import { toast } from "@/lib/toast";
import { useComposer } from "@/store/useComposer";
import { useOrgs } from "@/store/useOrgs";
import { sampleScopeOf, useWorkflow } from "@/store/useWorkflow";
import { noteRunPressed } from "@/store/useTemplate";

const replace = vi.fn();
const push = vi.fn();
let search = "";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace }),
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock("@/api/templates", async (importOriginal) => ({
  ...(await importOriginal<typeof templatesApi>()),
  getTemplate: vi.fn(),
  getExample: vi.fn(),
  listTemplates: vi.fn(),
  saveExample: vi.fn(),
}));
vi.mock("@/lib/useSessionUserId", () => ({ useSessionUserId: () => "user-1" }));
let composer = true;
vi.mock("@/lib/useComposerAvailable", () => ({ useComposerAvailable: () => ({ available: composer }) }));
vi.mock("@/components/ComposerBar", () => ({ default: ({ aboveField }: { aboveField?: ReactNode }) => <div data-testid="above-field">{aboveField}</div> }));
const openStep = vi.hoisted(() => vi.fn());
vi.mock("@/components/PreviewPanel", async () => {
  const { useImperativeHandle } = await import("react");
  function PreviewPanel({ ref, belowTrigger }: { ref?: Ref<CanvasHandle>; belowTrigger?: ReactNode }) {
    useImperativeHandle(ref, () => ({ openStep }), []);
    return <div data-testid="below-trigger">{belowTrigger}</div>;
  }
  return { default: PreviewPanel };
});
vi.mock("@/api/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof agent>()),
  composerAttach: vi.fn(),
  composerStream: vi.fn(),
  refreshSessionToken: vi.fn(),
}));
vi.mock("@/components/NodeIcon", () => ({ default: () => null }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  deployWorkflow: vi.fn(),
  listNodeTypes: vi.fn(),
  listOrgs: vi.fn(),
  checkWorkflow: vi.fn(),
}));

const step = (id: string, name: string) => ({
  id,
  name,
  node_type: "orchestr:code",
  type_version: 1,
  parameters: { language: "js", code: "return 1;" },
  position: { x: 300, y: 300 },
  metadata: {},
});
const trigger = {
  id: "trigger",
  name: "Trigger",
  node_type: "orchestr:trigger",
  type_version: 1,
  parameters: {},
  position: { x: 60, y: 300 },
  metadata: {},
};
const sendReport = (subject: string) => ({
  id: "send_report",
  name: "Email me the report",
  node_type: "gmail.send_email",
  type_version: 1,
  parameters: { to: "{{$account.email}}", subject },
  position: { x: 600, y: 300 },
  metadata: {},
});
const docOf = (nodes: unknown[]) => ({ version: "1", name: "Digest", nodes, edges: [] });
const draftKey = "orchestr:draft:user-1:scratch";
const unsaved = {
  ir: docOf([trigger, step("build_digest", "Build the digest")]),
  name: "Digest",
  savedAt: "2026-10-01T09:00:00.000Z",
};
const ids = () => (useWorkflow.getState().workflowJson as { nodes: Array<{ id: string }> }).nodes.map((n) => n.id);
const storedDrafts = () => loadDrafts("user-1", null);
const storedDraft = () => storedDrafts()[0] ?? null;
// Longer than the autosave's idle debounce.
const pastAutosave = () => act(() => new Promise((resolve) => setTimeout(resolve, 1000)));

beforeEach(() => {
  vi.clearAllMocks();
  search = "";
  localStorage.clear();
  useComposer.getState().reset();
  useWorkflow.getState().reset();
  vi.mocked(agent.composerStream).mockImplementation(async function* () {});
  useOrgs.setState({ orgs: [], loaded: false, activeOrgId: null });
  vi.mocked(api.listOrgs).mockResolvedValue({ orgs: [] });
  vi.mocked(templatesApi.listTemplates).mockResolvedValue({ templates: [] });
  vi.mocked(api.checkWorkflow).mockResolvedValue({ warnings: [] });
  vi.mocked(api.listNodeTypes).mockResolvedValue({
    node_types: [
      {
        name: "Send an email",
        type: "gmail.send_email",
        category: "Gmail",
        description: "",
        auth: "oauth2",
        parameters: { to: { type: "STRING", required: true }, subject: { type: "STRING", required: true } },
      },
      {
        name: "Send channel message",
        type: "slack.send_channel_message",
        category: "Slack",
        description: "",
        auth: "oauth2",
        parameters: { channel: { type: "DROPDOWN", label: "Channel", required: true } },
      },
    ],
  });
});

describe("the compose page's line under the name", () => {
  const line = () => screen.getByText(/^New workflow( in Acme)? · /).textContent!.replace("New workflow · ", "");

  it("says the first save goes live in a workspace of your own", () => {
    render(<ComposeNewWorkflowPage />);
    expect(line()).toBe("the first Save puts it live, later ones wait until you publish");
  });

  it.each<[api.OrgRole, string]>([
    ["admin", "New workflow in Acme · the first Save puts it live, later ones wait until you publish"],
    ["member", "New workflow in Acme · what you save isn't live until an owner or admin publishes it"],
  ])("in an organization names it, says what it does for a %s, and neither before that is known", async (role, words) => {
    useOrgs.setState({ activeOrgId: "org-a" });
    const answer = Promise.withResolvers<{ orgs: api.OrgSummary[] }>();
    vi.mocked(api.listOrgs).mockReturnValue(answer.promise);
    render(<ComposeNewWorkflowPage />);
    expect(line()).toBe("Save creates its first version");

    await act(async () => answer.resolve({ orgs: [{ id: "org-a", name: "Acme", is_personal: false, role }] }));
    expect(line()).toBe(words);
  });
});

describe("the Composer button on the compose page", () => {
  afterEach(() => void (composer = true));

  it("stands beside the canvas, which leaves it a row of its own on a phone", () => {
    render(<ComposeNewWorkflowPage />);

    const opener = screen.getByTestId("composer-panel-toggle").parentElement!;
    expect(opener).toHaveClass("absolute");
    expect(opener.parentElement).toBe(screen.getByRole("main").parentElement);
    expect(opener.parentElement).toHaveClass("relative");
    expect(screen.getByRole("main")).toHaveClass("pt-14", "sm:pt-4");
  });

  it("takes no room where there is no composer", () => {
    composer = false;
    render(<ComposeNewWorkflowPage />);

    expect(screen.queryByTestId("composer-panel-toggle")).toBeNull();
    expect(screen.getByRole("main")).toHaveClass("pt-4");
    expect(screen.getByRole("main")).not.toHaveClass("pt-14");
  });
});

describe("the compose page where the composer covers the canvas", () => {
  const composerIsOpen = () => !screen.getByLabelText("Composer").hasAttribute("inert");

  it.each([
    [390, "", true],
    [390, "template=daily-digest", false],
    [1440, "template=daily-digest", true],
  ])("at %i px and with the address %j, opens with the composer open: %s", (width, address, open) => {
    windowOf(width);
    search = address;
    vi.mocked(templatesApi.getTemplate).mockReturnValue(new Promise(() => {}));
    render(<ComposeNewWorkflowPage />);

    expect(composerIsOpen()).toBe(open);
  });

  it.each([
    [390, false],
    [1440, true],
  ])("at %i px, opening the step a field is missing in leaves the composer open: %s", async (width, open) => {
    windowOf(width);
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger"]));
    act(() => useWorkflow.getState().resumeDraftIr(docOf([trigger, sendReport("")])));

    await userEvent.click(await screen.findByRole("button", { name: "Fill in to save: Email me the report: Subject" }));

    expect(openStep.mock.calls).toEqual([[sendReport("").id]]);
    expect(composerIsOpen()).toBe(open);
  });

  it("holds Save for a step's name that is too long, and names the step", async () => {
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger"]));
    const long = "n".repeat(201);
    act(() => useWorkflow.getState().resumeDraftIr(docOf([trigger, { ...sendReport("Weekly"), name: long }])));

    expect(await screen.findByRole("button", { name: `Fill in to save: ${long}: shorter name` })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Save/ })).toBeDisabled();
  });
});

describe("the compose page with a step a save would warn of", () => {
  it("says so before the first save, and opens the step", async () => {
    vi.mocked(api.checkWorkflow).mockResolvedValue({ warnings: [{ code: "loop_without_list", message: "No list", node_id: sendReport("Weekly").id }] });
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger"]));
    const doc = docOf([trigger, sendReport("Weekly")]);
    act(() => useWorkflow.getState().resumeDraftIr(doc));

    await userEvent.click(await screen.findByRole("button", { name: /^1 warning: / }, { timeout: 3000 }));
    expect(openStep.mock.calls).toEqual([[sendReport("Weekly").id]]);
    expect(vi.mocked(api.checkWorkflow).mock.calls.map(([id]) => id)).toEqual([null]);
  });
});

describe("the compose page left by its arrow", () => {
  const leaveWith = async (edited: () => void) => {
    const said = vi.spyOn(toast, "success");
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger"]));
    act(edited);
    await userEvent.click(screen.getByRole("button", { name: "Back to dashboard" }));
    return said.mock.calls;
  };
  const addAStep = () => useWorkflow.getState().resumeDraftIr(unsaved.ir);

  it("says that the draft is kept", async () => {
    expect(await leaveWith(addAStep)).toEqual([["Draft saved"]]);
    expect(storedDrafts()).toHaveLength(1);
  });

  it("says nothing where there is nothing to keep", async () => {
    expect(await leaveWith(() => {})).toEqual([]);
  });

  it.each<[string, () => void, unknown[], boolean]>([
    ["only looked at", () => {}, [], true],
    ["changed", () => useWorkflow.getState().updateIrNode("build_digest", { name: "Build it" }), [["Draft saved"]], false],
  ])("says so of a draft you went on with only once it changed: %s", async (_, change, said, keepsItsTime) => {
    localStorage.setItem(draftKey, JSON.stringify(unsaved));
    search = "draft=scratch";
    const toasts = vi.spyOn(toast, "success");
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger", "build_digest"]));
    act(change);
    await pastAutosave();
    await userEvent.click(screen.getByRole("button", { name: "Back to dashboard" }));

    expect(toasts.mock.calls).toEqual(said);
    expect(storedDraft()!.savedAt === unsaved.savedAt).toBe(keepsItsTime);
  });
});

describe("the compose page left while it creates the workflow", () => {
  const leaveWhileCreating = async (meanwhile?: () => void) => {
    const { unmount } = render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger"]));
    act(() => useWorkflow.getState().resumeDraftIr(docOf([trigger, step("build_digest", "Build the digest")])));
    const answer = Promise.withResolvers<api.DeployResult>();
    vi.mocked(api.deployWorkflow).mockReturnValue(answer.promise);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    if (meanwhile) act(meanwhile);
    await userEvent.click(screen.getByRole("button", { name: "Back to dashboard" }));
    unmount();
    expect(storedDraft()).not.toBeNull();
    useWorkflow.setState({ workflowId: "wf-2" });
    await act(async () => answer.resolve({ workflow_id: "wf-9", workflow_url: "", name: "Digest", version_number: 1, activated: true }));
  };

  it("opens no editor over the one you went to, and drops the draft it was made from", async () => {
    await leaveWhileCreating();

    expect(replace).not.toHaveBeenCalled();
    expect(storedDraft()).toBeNull();
  });

  it("keeps a draft you went on editing", async () => {
    await leaveWhileCreating(() => useWorkflow.getState().updateIrNode("build_digest", { name: "Build it twice" }));

    expect(storedDraft()).toMatchObject({ ir: { nodes: [{}, { name: "Build it twice" }] } });
  });
});

describe("the compose page once its workflow exists", () => {
  const openWithWork = async () => {
    const view = render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger"]));
    act(() => useWorkflow.getState().resumeDraftIr(unsaved.ir));
    await pastAutosave();
    expect(storedDrafts()).toHaveLength(1);
    return view;
  };

  it("keeps the focus on Save while it is sent, and hands it on to the editor", async () => {
    const answer = Promise.withResolvers<api.DeployResult>();
    vi.mocked(api.deployWorkflow).mockReturnValue(answer.promise);
    const view = await openWithWork();
    act(() => screen.getByRole("button", { name: "Save" }).focus());
    await userEvent.keyboard("{Enter}{Enter}");
    expect(screen.getByRole("button", { name: "Saving…" })).toHaveFocus();
    await act(async () => answer.resolve({ workflow_id: "wf-9", workflow_url: "", name: "Digest", version_number: 1, activated: true }));
    await waitFor(() => expect(replace).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Save" })).toHaveFocus();
    expect(api.deployWorkflow).toHaveBeenCalledTimes(1);

    view.unmount();
    render(<button ref={takeFocusOver}>Save new version</button>);
    expect(screen.getByRole("button", { name: "Save new version" })).toHaveFocus();
  });

  it("leaves no draft of it behind, which would make a second one", async () => {
    vi.mocked(api.deployWorkflow).mockResolvedValue({ workflow_id: "wf-9", workflow_url: "", name: "Digest", version_number: 1, activated: true });
    const view = await openWithWork();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(replace).toHaveBeenCalled());
    view.unmount();

    expect(storedDrafts()).toEqual([]);
  });

  const created: api.DeployResult = { workflow_id: "wf-9", workflow_url: "", name: "Digest", version_number: 1, activated: true };
  const rename = (name: string) => act(() => useWorkflow.getState().updateIrNode("build_digest", { name }));
  const save = () => userEvent.click(screen.getByRole("button", { name: "Save" }));
  const composerSaves = async () => {
    act(() => void useComposer.getState().acceptOffer("live"));
    await waitFor(() => expect(api.deployWorkflow).toHaveBeenCalled());
  };

  it.each([
    ["the header's Save", save],
    ["the composer", composerSaves],
  ])("keeps what you edit meanwhile as a draft of it, made by %s, up to the moment its editor opens", async (_, make) => {
    const answer = Promise.withResolvers<api.DeployResult>();
    vi.mocked(api.deployWorkflow).mockReturnValue(answer.promise);
    const view = await openWithWork();
    await make();
    rename("Edited while it was sent");
    await act(async () => answer.resolve(created));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/workflows/wf-9/edit"));
    expect(storedDrafts()).toEqual([]);
    rename("Edited while its editor opened");
    view.unmount();

    expect(storedDrafts()).toEqual([]);
    expect(loadDrafts("user-1", "wf-9").map((d) => d.ir)).toEqual([
      docOf([trigger, step("build_digest", "Edited while its editor opened")]),
    ]);
  });

  it.each([
    ["the header's Save", save],
    ["the composer", composerSaves],
  ])("keeps none when you edited nothing, made by %s", async (_, make) => {
    vi.mocked(api.deployWorkflow).mockResolvedValue(created);
    const view = await openWithWork();
    await make();
    await waitFor(() => expect(replace).toHaveBeenCalled());
    view.unmount();

    expect([storedDrafts(), loadDrafts("user-1", "wf-9")]).toEqual([[], []]);
  });

  it.each([
    ["drops the draft it was made from", false],
    ["keeps the draft you went on editing", true],
  ])("left while the composer makes it, %s", async (_, editedSince) => {
    const answer = Promise.withResolvers<api.DeployResult>();
    vi.mocked(api.deployWorkflow).mockReturnValue(answer.promise);
    const view = await openWithWork();
    await composerSaves();
    if (editedSince) rename("Build it twice");
    view.unmount();
    expect(storedDrafts()).toHaveLength(1);
    await act(async () => answer.resolve(created));

    expect(storedDrafts()).toHaveLength(editedSince ? 1 : 0);
  });

  it("names it as the composer planned it, without that passing for an edit", async () => {
    vi.mocked(api.deployWorkflow).mockResolvedValue(created);
    const view = await openWithWork();
    act(() => useComposer.setState({ suggestedName: " Daily digest " }));
    await save();
    await waitFor(() => expect(replace).toHaveBeenCalled());
    act(() => useComposer.setState({ suggestedName: "Another plan" }));
    rename("Edited since");
    view.unmount();

    expect(vi.mocked(api.deployWorkflow).mock.lastCall![0].name).toBe("Daily digest");
    expect(loadDrafts("user-1", "wf-9").map((d) => d.ir.name)).toEqual(["Daily digest"]);
  });

  it("keeps none of an edit you took back before its editor opened", async () => {
    vi.mocked(api.deployWorkflow).mockResolvedValue(created);
    const view = await openWithWork();
    await save();
    await waitFor(() => expect(replace).toHaveBeenCalled());
    const sent = (useWorkflow.getState().workflowJson!.nodes as Array<{ id: string; name: string }>).find((n) => n.id === "build_digest")!.name;
    rename("Changed my mind");
    rename(sent);
    view.unmount();

    expect(loadDrafts("user-1", "wf-9")).toEqual([]);
  });

  it("can't be renamed while it is sent, and renaming it after that renames the workflow", async () => {
    const answer = Promise.withResolvers<api.DeployResult>();
    vi.mocked(api.deployWorkflow).mockReturnValue(answer.promise);
    vi.spyOn(api, "updateWorkflow").mockResolvedValue({} as Awaited<ReturnType<typeof api.updateWorkflow>>);
    await openWithWork();
    expect(screen.getByRole("button", { name: /rename/i })).toBeInTheDocument();
    await save();
    expect(screen.queryByRole("button", { name: /rename/i })).toBeNull();
    await act(async () => answer.resolve(created));
    await userEvent.click(await screen.findByRole("button", { name: /rename/i }));
    await userEvent.clear(screen.getByRole("textbox", { name: "Workflow name" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Workflow name" }), "Morning digest{Enter}");

    expect(vi.mocked(api.updateWorkflow).mock.calls).toEqual([["wf-9", { name: "Morning digest" }]]);
  });
});

describe("a new workflow and the drafts kept", () => {
  const MINE = "0f0f0f0f-0000-4000-8000-000000000001";
  const OTHER = "0f0f0f0f-0000-4000-8000-000000000002";
  const keepAs = (id: string, draft: object = {}) =>
    localStorage.setItem(draftKeyOf("user-1", null, `tab-${id}`), JSON.stringify({ ...unsaved, id, ...draft }));
  const inAddress = () => new URLSearchParams(window.location.search).get("draft");
  const edit = () => act(() => useWorkflow.getState().resumeDraftIr(docOf([trigger, step("send", "Send it")])));

  it("opens empty beside a draft, which it neither asks about nor touches", async () => {
    keepAs(MINE);
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger"]));
    expect(screen.queryByRole("dialog")).toBeNull();

    edit();
    await pastAutosave();
    expect(storedDrafts()).toHaveLength(2);
    expect(storedDrafts().find((d) => d.id === MINE)).toMatchObject(unsaved);
  });

  it("is kept with nothing but a chosen start, and opens with it again", async () => {
    const { unmount } = render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger"]));
    const daily = { node_type: "orchestr:schedule", parameters: { interval_minutes: 15 }, metadata: {} };
    act(() => useWorkflow.getState().updateIrNode("trigger", daily));
    await userEvent.click(screen.getByRole("button", { name: "Back to dashboard" }));
    expect(push.mock.calls).toEqual([["/"]]);
    expect(storedDrafts()).toHaveLength(1);
    expect(api.deployWorkflow).not.toHaveBeenCalled();
    unmount();

    search = `?draft=${storedDraft()?.id}`;
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(useWorkflow.getState().workflowJson).toMatchObject({ nodes: [{ id: "trigger", ...daily }] }));
  });

  it("writes its draft's name in the address, which opens it again after a reload", async () => {
    const { unmount } = render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(inAddress()).toMatch(/^[0-9a-f-]{36}$/));
    edit();
    await pastAutosave();
    expect(storedDraft()?.id).toBe(inAddress());
    unmount();

    search = window.location.search;
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger", "send"]));
  });

  it("goes on with the draft its address names, by that draft's own name, and keeps it one", async () => {
    keepAs(MINE, { name: "Monday mail" });
    keepAs(OTHER, { savedAt: "2026-12-01T09:00:00.000Z" });
    search = `draft=${MINE}`;
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger", "build_digest"]));
    act(() => useComposer.setState({ suggestedName: "" }));
    expect(useWorkflow.getState().workflowJson?.name).toBe("Monday mail");

    edit();
    await pastAutosave();
    expect(storedDrafts()).toHaveLength(2);
    expect(storedDrafts().find((d) => d.id === MINE)?.ir).toMatchObject({ nodes: [{}, { id: "send" }] });
  });

  it("is numbered where another draft has its name, which is no edit, and still named by the composer's plan", async () => {
    keepAs(MINE, { name: "", ir: { ...unsaved.ir, name: "Untitled workflow" } });
    const view = render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(useWorkflow.getState().workflowJson?.name).toBe("Untitled workflow 2"));
    await pastAutosave();
    expect(storedDrafts()).toHaveLength(1);

    edit();
    act(() => useComposer.setState({ suggestedName: "Digest" }));
    expect(useWorkflow.getState().workflowJson?.name).toBe("Digest");
    view.unmount();
    expect(storedDrafts()).toHaveLength(2);
  });

  it("keeps the name you gave it, whatever plan its chat brings back", async () => {
    keepAs(MINE, { name: "Monday mail" });
    search = `draft=${MINE}`;
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger", "build_digest"]));
    act(() => useComposer.setState({ suggestedName: "Daily digest" }));
    expect(useWorkflow.getState().workflowJson?.name).toBe("Monday mail");
  });

  it("goes on with a draft from an earlier release, which has no name of its own", async () => {
    localStorage.setItem(draftKey, JSON.stringify(unsaved));
    search = "draft=scratch";
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger", "build_digest"]));
  });

  it("goes on with a copy another tab left as a draft of its own, beside the newer one", async () => {
    keepAs(MINE, { savedAt: "2026-12-01T09:00:00.000Z" });
    localStorage.setItem(draftKeyOf("user-1", null, "other"), JSON.stringify({ ...unsaved, id: MINE, ir: docOf([trigger, step("older", "Older")]) }));
    search = "copy=other";
    window.history.replaceState(null, "", "/workflows/compose?copy=other");
    const { unmount } = render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger", "older"]));
    await waitFor(() => expect(inAddress()).toMatch(/^[0-9a-f-]{36}$/));
    expect([inAddress() === MINE, window.location.search.includes("copy")]).toEqual([false, false]);
    unmount();
    expect(storedDrafts().map((d) => [d.id, d.savedAt])).toEqual([[MINE, "2026-12-01T09:00:00.000Z"], [inAddress(), unsaved.savedAt]]);
  });

  it("opens another workflow when New workflow is pressed on one", async () => {
    const view = render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(inAddress()).not.toBeNull());
    const first = inAddress()!;
    search = `draft=${first}`;
    view.rerender(<ComposeNewWorkflowPage />);
    edit();
    await pastAutosave();
    search = "";
    window.history.replaceState(null, "", "/workflows/compose");
    view.rerender(<ComposeNewWorkflowPage />);

    await waitFor(() => expect(ids()).toEqual(["trigger"]));
    await waitFor(() => expect(inAddress()).not.toBeNull());
    expect(inAddress()).not.toBe(first);
    expect(storedDraft()).toMatchObject({ id: first });
  });
});

describe("the templates on an empty canvas", () => {
  const lead = { slug: "lead", title: "Never miss a website lead", outcome: "", blocked_by: [], line: { place: 1, icon: "x.y" } } as unknown as templatesApi.TemplateSummary;
  const named = (place: string) => within(screen.getByTestId(place)).queryAllByRole("link").map((a) => a.textContent);
  const opened = async () => {
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(named("below-trigger")).toEqual([lead.title]));
  };
  beforeEach(() => void vi.mocked(templatesApi.listTemplates).mockResolvedValue({ templates: [lead] }));

  it.each([
    ["the first step", () => useWorkflow.getState().resumeDraftIr(docOf([trigger, step("send", "Send it")]))],
    ["a changed trigger", () => useWorkflow.getState().updateIrNode("trigger", { node_type: "orchestr:schedule" })],
    ["the first message to the composer", () => useComposer.setState({ thread: [{ kind: "user", text: "A daily digest" }] as never })],
  ])("stand under the trigger until %s", async (_, change) => {
    await opened();
    act(change);
    await waitFor(() => expect(named("below-trigger")).toEqual([]));
  });

  it("stand above the composer's field where the composer covers the canvas", async () => {
    windowOf(390);
    await opened();
    expect(named("above-field")).toEqual([lead.title]);
    cleanup();
    windowOf(1440);
    await opened();
    expect(named("above-field")).toEqual([]);
  });

  it("are not offered beside a draft, a template or the example", async () => {
    localStorage.setItem(draftKey, JSON.stringify(unsaved));
    vi.mocked(templatesApi.getTemplate).mockResolvedValue({ workflow: unsaved.ir } as unknown as templatesApi.TemplateDetail);
    vi.mocked(templatesApi.getExample).mockResolvedValue({ workflow: unsaved.ir, workflow_id: null });
    for (search of ["draft=scratch", "template=daily-digest", "template=example"]) {
      render(<ComposeNewWorkflowPage />);
      await waitFor(() => expect(ids()).toEqual(["trigger", "build_digest"]));
      cleanup();
    }
    expect(templatesApi.listTemplates).not.toHaveBeenCalled();
  });
});

describe("the composer's offer to save, on the compose page", () => {
  const lastNote = () => vi.mocked(agent.composerStream).mock.calls.at(-1)?.[0].message;

  it("replayed onto a blank canvas creates nothing, says why, and tells the composer its draft isn't there", async () => {
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger"]));
    const built = docOf([trigger, step("build_digest", "Build the digest"), sendReport("Digest")]);
    vi.mocked(agent.composerAttach).mockImplementationOnce(async function* () {
      yield { event: "session", data: { session_id: "s-1" }, seq: 6 } as agent.SequencedComposerEvent;
      yield { event: "user_message", data: { text: "Email me a daily digest" }, seq: 1 } as agent.SequencedComposerEvent;
      yield { event: "op_applied", data: { ops: [], ir: built }, seq: 2 } as agent.SequencedComposerEvent;
      yield { event: "assistant_text", data: { text: "It's built and tested — want me to save it?" }, seq: 3 } as agent.SequencedComposerEvent;
      yield { event: "offer", data: { offer_id: "o1" }, seq: 4 } as agent.SequencedComposerEvent;
      yield { event: "done", data: { session_id: "s-1", duration_ms: 1 }, seq: 5 } as agent.SequencedComposerEvent;
      yield { event: "replayed", data: {}, seq: 5 } as agent.SequencedComposerEvent;
    });
    await act(() => useComposer.getState().attach());
    expect(useComposer.getState().offerPending).toBe(true);
    expect(ids()).toEqual(["trigger"]);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    await act(() => useComposer.getState().acceptOffer("live"));

    expect(api.deployWorkflow).not.toHaveBeenCalled();
    expect(useWorkflow.getState().workflowId).toBeNull();
    expect(useComposer.getState().failure).toBe("Nothing was created: the canvas has no steps yet.");
    expect(lastNote()).toBe(
      "(canvas note) Nothing was created — the canvas has no step beyond the trigger, so it doesn't hold your draft.",
    );
  });

  it("refuses a canvas with a required field empty, as the header's Save does", async () => {
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger"]));
    act(() => useWorkflow.getState().resumeDraftIr(docOf([trigger, sendReport("")])));
    await userEvent.click(await screen.findByRole("button", { name: "Fill in to save: Email me the report: Subject" }));
    expect(openStep.mock.calls).toEqual([[sendReport("").id]]);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    await act(() => useComposer.getState().acceptOffer("live"));

    expect(api.deployWorkflow).not.toHaveBeenCalled();
    expect(useComposer.getState().failure).toBe("Nothing was created: 1 required field is empty.");
    expect(lastNote()).toBe(
      "(canvas note) Nothing was created — required fields are empty on the canvas: Email me the report (subject).",
    );
  });
});

describe("the compose page opened from a template", () => {
  const templateDoc = docOf([trigger, step("summarize", "Summarize")]);
  const templateName = () => (useWorkflow.getState().workflowJson as { name: string }).name;
  const found = { workflow: { ...templateDoc, name: "Daily digest" } } as unknown as templatesApi.TemplateDetail;

  beforeEach(() => {
    search = "template=daily-digest";
  });

  it("loads the template as the canvas, and keeps nothing as a draft until it is edited", async () => {
    vi.mocked(templatesApi.getTemplate).mockResolvedValue(found);
    render(<ComposeNewWorkflowPage />);

    await waitFor(() => expect(ids()).toEqual(["trigger", "summarize"]));
    expect(templatesApi.getTemplate).toHaveBeenCalledWith("daily-digest");
    expect(templateName()).toBe("Daily digest");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(screen.getByText("From a template · not saved. Saving doesn't put it live.")).toBeInTheDocument();
    await pastAutosave();
    expect(storedDraft()).toBeNull();

    act(() => useWorkflow.getState().resumeDraftIr(docOf([trigger, step("send", "Send it")])));
    await pastAutosave();
    await waitFor(() => expect(storedDraft()).toMatchObject({ ir: docOf([trigger, step("send", "Send it")]) }));
  });

  it("gets a number when a draft of it is there already, which saving keeps", async () => {
    localStorage.setItem(draftKey, JSON.stringify({ ...unsaved, name: "", ir: { ...unsaved.ir, name: "Daily digest" }, template: "daily-digest" }));
    vi.mocked(templatesApi.getTemplate).mockResolvedValue(found);
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger", "summarize"]));
    expect(templateName()).toBe("Daily digest 2");
    await pastAutosave();
    expect(storedDrafts()).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(vi.mocked(api.deployWorkflow).mock.lastCall![0].name).toBe("Daily digest 2");
  });

  it("says in a team that saving puts it there", async () => {
    useOrgs.setState({ activeOrgId: "org-a" });
    vi.mocked(api.listOrgs).mockResolvedValue({ orgs: [{ id: "org-a", name: "Acme", is_personal: false, role: "member" } as api.OrgSummary] });
    vi.mocked(templatesApi.getTemplate).mockResolvedValue(found);
    render(<ComposeNewWorkflowPage />);
    expect(await screen.findByText("From a template · not saved. Saving puts it in Acme, not live.")).toBeInTheDocument();
  });

  it("doesn't name what Run asks for before Run was pressed, and names what Run doesn't", async () => {
    const post = { ...sendReport(""), id: "post", name: "Tell the team", node_type: "slack.send_channel_message", parameters: { channel: "" } };
    const workflow = docOf([trigger, post]);
    vi.mocked(templatesApi.getTemplate).mockResolvedValue({
      ...found,
      workflow,
      first_run: { does: [{ node_id: "post", says: "Sends a message" }] },
      setup: [{ node_id: "post", field: "channel", note: "The channel for the digest.", blocks_save: true }],
    } as never);
    search = "template=asks-for-a-channel";
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger", "post"]));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeDisabled());
    await act(async () => {});
    const line = () => screen.queryByRole("button", { name: /^Fill in to save/ });
    expect(line()).toBeNull();

    act(() => useWorkflow.getState().resumeDraftIr(docOf([trigger, post, sendReport("")])));
    await waitFor(() => expect(line()).toHaveAccessibleName("Fill in to save: Tell the team: Channel · Email me the report: Subject"));
    act(() => useWorkflow.getState().resumeDraftIr(workflow));
    await waitFor(() => expect(line()).toBeNull());

    act(() => noteRunPressed(sampleScopeOf(useWorkflow.getState())));
    expect(line()).toHaveAccessibleName("Fill in to save: Tell the team: Channel");
  });

  it("keeps its own name, whatever plan an earlier chat gives", async () => {
    vi.mocked(templatesApi.getTemplate).mockResolvedValue(found);
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger", "summarize"]));
    act(() => useComposer.setState({ suggestedName: "Weekly report" }));

    expect(useWorkflow.getState().workflowJson?.name).toBe("Daily digest");
    await pastAutosave();
    expect(storedDraft()).toBeNull();
  });

  it("is saved without going live whoever saves it, says which template it came from, and opens the editor's setup", async () => {
    vi.mocked(templatesApi.getTemplate).mockResolvedValue(found);
    vi.mocked(api.deployWorkflow).mockResolvedValue({
      workflow_id: "wf-1",
      workflow_url: "",
      name: "Daily digest",
      version_number: 1,
      is_live: false,
      activated: false,
      activation_error: null,
      ref_warnings: [],
      warnings: [],
    } as unknown as api.DeployResult);
    render(<ComposeNewWorkflowPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    expect(api.deployWorkflow).toHaveBeenCalledWith(expect.objectContaining({ name: "Daily digest" }), { live: false, template: "daily-digest" });
    expect(replace).toHaveBeenCalledWith("/workflows/wf-1/edit?setup=daily-digest");
  });

  it("leaves an older draft alone, also one of the same template, and asks nothing", async () => {
    localStorage.setItem(draftKey, JSON.stringify({ ...unsaved, template: "daily-digest" }));
    vi.mocked(templatesApi.getTemplate).mockResolvedValue(found);
    render(<ComposeNewWorkflowPage />);

    await waitFor(() => expect(ids()).toEqual(["trigger", "summarize"]));
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => useWorkflow.getState().resumeDraftIr(docOf([trigger, step("send", "Send it")])));
    await pastAutosave();
    expect(storedDrafts()).toHaveLength(2);
    expect(storedDrafts()).toEqual(expect.arrayContaining([expect.objectContaining(unsaved)]));
  });

  it("says a template the release lacks isn't there, with nothing to retry", async () => {
    vi.mocked(templatesApi.getTemplate).mockRejectedValue(new api.ApiError("Template 'daily-digest' not found", 404));
    render(<ComposeNewWorkflowPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("This instance's release doesn't include that template.");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Start blank instead" }));
    expect(ids()).toEqual(["trigger"]);
    expect(useWorkflow.getState().templateSlug).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });

  it("goes on with the draft its address names in place of the template, still as one", async () => {
    localStorage.setItem(draftKey, JSON.stringify({ ...unsaved, template: "daily-digest" }));
    search = "template=daily-digest&draft=scratch";
    render(<ComposeNewWorkflowPage />);

    await waitFor(() => expect(ids()).toEqual(["trigger", "build_digest"]));
    expect(templatesApi.getTemplate).not.toHaveBeenCalled();
    expect(useWorkflow.getState().templateSlug).toBe("daily-digest");
    expect(screen.getByText(/^From a template/)).toBeInTheDocument();
  });

  it("keeps a template's origin in its autosaved draft", async () => {
    vi.mocked(templatesApi.getTemplate).mockResolvedValue(found);
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger", "summarize"]));

    act(() => useWorkflow.getState().resumeDraftIr(docOf([trigger, step("send", "Send it")])));
    await pastAutosave();
    await waitFor(() => expect(storedDraft()).toMatchObject({ template: "daily-digest" }));
  });

  it("a save the composer made from a template opens the editor's setup", async () => {
    vi.mocked(templatesApi.getTemplate).mockResolvedValue(found);
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger", "summarize"]));

    act(() => useWorkflow.setState({ workflowId: "wf-9" }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/workflows/wf-9/edit?setup=daily-digest"));
  });

  it("holds its Retry, reading Retrying…, while the template loads again, says so afresh when that fails, and hands focus to the canvas once it loads", async () => {
    const again = Promise.withResolvers<templatesApi.TemplateDetail>();
    const last = Promise.withResolvers<templatesApi.TemplateDetail>();
    vi.mocked(templatesApi.getTemplate)
      .mockRejectedValueOnce(new Error("Couldn't reach the server"))
      .mockReturnValueOnce(again.promise)
      .mockReturnValueOnce(last.promise);
    const user = userEvent.setup();
    render(<ComposeNewWorkflowPage />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());
    const added = alertsAdded();

    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(templatesApi.getTemplate).toHaveBeenCalledTimes(2);
    await act(async () => again.reject(new Error("Couldn't reach the server")));
    expect(added).toEqual(["Couldn't reach the server"]);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await act(async () => last.resolve(found));
    await waitFor(() => expect(ids()).toEqual(["trigger", "summarize"]));
    expect(screen.getByRole("main")).toHaveFocus();
  });

  it("says a template that failed to load failed, and retries or starts blank", async () => {
    vi.mocked(templatesApi.getTemplate)
      .mockRejectedValueOnce(new Error("Couldn't reach the server"))
      .mockResolvedValueOnce(found);
    render(<ComposeNewWorkflowPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't reach the server");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(ids()).toEqual(["trigger", "summarize"]));
  });
});

describe("the compose page opened on the example", () => {
  const example = docOf([trigger, step("convert", "Convert the amount")]);
  const save = () => screen.getByRole("button", { name: "Save" });
  const opened = async () => {
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger", "convert"]));
  };

  beforeEach(() => {
    search = "template=example";
    vi.mocked(templatesApi.getExample).mockResolvedValue({ workflow: example, workflow_id: null });
  });

  it("only shows it: Back leaves no workflow and no draft behind", async () => {
    await opened();
    expect(screen.getByText("Example · not saved")).toBeInTheDocument();
    await pastAutosave();
    await userEvent.click(screen.getByRole("button", { name: "Back to dashboard" }));

    expect(push.mock.calls).toEqual([["/"]]);
    expect(storedDraft()).toBeNull();
    expect(templatesApi.saveExample).not.toHaveBeenCalled();
    expect(api.deployWorkflow).not.toHaveBeenCalled();
  });

  it("Save makes it once, however often it is pressed, and opens its editor", async () => {
    const answer = Promise.withResolvers<{ workflow_id: string }>();
    vi.mocked(templatesApi.saveExample).mockReturnValue(answer.promise);
    await opened();
    await userEvent.dblClick(save());

    expect(screen.getByRole("button", { name: "Saving…" })).toHaveAttribute("aria-disabled", "true");
    await act(async () => answer.resolve({ workflow_id: "wf-example" }));
    expect(templatesApi.saveExample).toHaveBeenCalledTimes(1);
    expect(replace.mock.calls).toEqual([["/workflows/wf-example/edit"]]);
    expect(api.deployWorkflow).not.toHaveBeenCalled();
  });

  it("leaves a draft of yours where it is, unasked, with no chat beside it", async () => {
    localStorage.setItem(draftKey, JSON.stringify(unsaved));
    await opened();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("complementary", { name: "Composer" })).toBeNull();
    expect(storedDrafts()).toMatchObject([unsaved]);

    act(() => useWorkflow.getState().resumeDraftIr(docOf([trigger, step("send", "Send it")])));
    await pastAutosave();
    await waitFor(() => expect(storedDrafts()).toHaveLength(2));
    expect(storedDrafts()).toEqual(expect.arrayContaining([expect.objectContaining(unsaved)]));
  });

  it("doesn't leave the blank canvas you started when a retry finds yours after all", async () => {
    const again = Promise.withResolvers<{ workflow: Record<string, unknown>; workflow_id: string | null }>();
    vi.mocked(templatesApi.getExample).mockRejectedValueOnce(new Error("Couldn't reach the server")).mockReturnValueOnce(again.promise);
    render(<ComposeNewWorkflowPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await userEvent.click(screen.getByRole("button", { name: "Start blank instead" }));
    await act(async () => again.resolve({ workflow: example, workflow_id: "wf-example" }));
    expect(ids()).toEqual(["trigger"]);
    expect(replace).not.toHaveBeenCalled();
  });

  it("once saved, opens yours as you left it", async () => {
    vi.mocked(templatesApi.getExample).mockResolvedValue({ workflow: example, workflow_id: "wf-example" });
    render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(replace.mock.calls).toEqual([["/workflows/wf-example/edit"]]));
    expect(useWorkflow.getState().workflowJson).toBeNull();
  });

  it("can't be renamed while it is being saved", async () => {
    vi.mocked(templatesApi.saveExample).mockReturnValue(Promise.withResolvers<{ workflow_id: string }>().promise);
    await opened();
    expect(screen.getByRole("button", { name: /rename/i })).toBeInTheDocument();
    await userEvent.click(save());
    expect(screen.queryByRole("button", { name: /rename/i })).toBeNull();
  });

  it("doesn't pull you back to it when it is saved after you left", async () => {
    const answer = Promise.withResolvers<{ workflow_id: string }>();
    vi.mocked(templatesApi.saveExample).mockReturnValue(answer.promise);
    const { unmount } = render(<ComposeNewWorkflowPage />);
    await waitFor(() => expect(ids()).toEqual(["trigger", "convert"]));
    await userEvent.click(save());
    unmount();
    await act(async () => answer.resolve({ workflow_id: "wf-example" }));
    expect(replace).not.toHaveBeenCalled();
  });

  it("says why it couldn't be saved, and can be saved again", async () => {
    const failed = vi.spyOn(toast, "error");
    vi.mocked(templatesApi.saveExample).mockRejectedValueOnce(new Error("The service is busy"));
    await opened();
    await userEvent.click(save());

    await waitFor(() => expect(failed.mock.calls).toEqual([["Couldn't save the example", "The service is busy"]]));
    expect(save()).toBeEnabled();
    expect(replace).not.toHaveBeenCalled();
  });

  it.each([
    ["edited", () => useWorkflow.getState().resumeDraftIr(docOf([trigger, step("send", "Send it")]))],
    ["renamed", () => useWorkflow.getState().setWorkflowDocName("Mine")],
  ])("%s, it is saved as a workflow of your own", async (how, change) => {
    vi.mocked(api.deployWorkflow).mockResolvedValue({ workflow_id: "wf-mine", name: "Mine", ref_warnings: [], warnings: [] } as unknown as api.DeployResult);
    await opened();
    act(change);
    if (how === "edited") await waitFor(() => expect(screen.queryByText("Example · not saved")).toBeNull());
    await userEvent.click(save());

    await waitFor(() => expect(replace.mock.calls).toEqual([["/workflows/wf-mine/edit"]]));
    expect(vi.mocked(api.deployWorkflow).mock.calls[0]?.[1]).toEqual({});
    expect(templatesApi.saveExample).not.toHaveBeenCalled();
  });
});
