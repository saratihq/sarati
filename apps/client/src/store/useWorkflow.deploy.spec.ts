import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { useToasts } from "@/lib/toast";
import { useOrgs } from "@/store/useOrgs";
import { NO_WARNINGS, useStepWarnings } from "@/store/useStepWarnings";
import { useStepSamples } from "@/store/useStepSamples";
import { sampleScopeOf, useWorkflow } from "@/store/useWorkflow";
import { irContentKey } from "@/lib/irCompare";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  deployWorkflow: vi.fn(),
  commitVersion: vi.fn(),
  getWorkflow: vi.fn(),
  listVersions: vi.fn(),
  composeMerge: vi.fn(),
}));

const deployWorkflow = vi.mocked(api.deployWorkflow);
const commitVersion = vi.mocked(api.commitVersion);
const listVersions = vi.mocked(api.listVersions);

const result = (over: Partial<api.DeployResult> = {}): api.DeployResult => ({
  workflow_id: "wf-1",
  workflow_url: "",
  name: "Blog watcher",
  version_number: 1,
  activated: true,
  activation_error: null,
  ...over,
});

const warnings = () => useToasts.getState().toasts.filter((t) => t.kind === "warning");

beforeEach(() => {
  useToasts.setState({ toasts: [] });
  useWorkflow.setState({ workflowJson: { nodes: [], edges: [] }, workflowId: null });
});

describe("whether a workflow ran for real", () => {
  const ran = () => useWorkflow.getState().ranForReal;
  const scope = () => sampleScopeOf(useWorkflow.getState());
  const saveAs = (workflow_id: string) => {
    deployWorkflow.mockResolvedValueOnce(result({ workflow_id }));
    return useWorkflow.getState().deploy();
  };

  it("is kept through its first save, whether the run completes before or after that", async () => {
    vi.mocked(api.getWorkflow).mockResolvedValue({ name: "Leads" } as api.WorkflowDetailResponse);
    listVersions.mockResolvedValueOnce({ workflow_id: "wf-before", versions: [{ id: "v-1", version_number: 1, workflow_json: { nodes: [], edges: [] } }] });
    useWorkflow.getState().startScratch();
    useWorkflow.getState().noteRealRun(scope());
    expect(ran()).toBe(true);
    await saveAs("wf-before");
    expect(ran()).toBe(true);
    // As its editor does.
    await useWorkflow.getState().loadForEdit("wf-before");
    expect(ran()).toBe(true);

    useWorkflow.getState().startScratch();
    const started = scope();
    await saveAs("wf-after");
    expect(ran()).toBe(false);
    useWorkflow.getState().noteRealRun(started);
    expect(ran()).toBe(true);
  });

  it("is each draft's own, and still known when you come back to it", () => {
    const openDraft = (nth: number) =>
      useWorkflow.getState().startFromTemplate({ name: "Leads", nodes: [], edges: [] }, "website-lead", `0f0f0f0f-0000-4000-8000-00000000000${nth}`);
    openDraft(1);
    useWorkflow.getState().noteRealRun(scope());
    openDraft(2);
    expect(ran()).toBe(false);
    openDraft(1);
    expect(ran()).toBe(true);
  });
});

describe("the samples seen in a workflow never saved", () => {
  const scope = () => sampleScopeOf(useWorkflow.getState());

  it("are its own after its first save too, with what is pinned and the event given to its trigger", async () => {
    useWorkflow.getState().startScratch();
    useStepSamples.getState().setSample(scope(), "trigger", { email: "ana@example.com" });
    useStepSamples.getState().setSample(scope(), "fetch", { total: 5 });
    useStepSamples.getState().pinStep("fetch");
    deployWorkflow.mockResolvedValue(result());

    await useWorkflow.getState().deploy();
    expect(scope()).toBe("wf-1");
    expect(useStepSamples.getState()).toMatchObject({
      scopeKey: "wf-1",
      samples: { trigger: { email: "ana@example.com" }, fetch: { total: 5 } },
      pinned: { fetch: true },
      triggerGiven: true,
    });
  });

  it("stay with it when it is renamed, and are no other new workflow's, which has the same name", () => {
    useWorkflow.getState().startScratch();
    const first = scope();
    useWorkflow.getState().setWorkflowDocName("Orders");
    expect(scope()).toBe(first);
    useWorkflow.getState().startScratch();
    expect(scope()).not.toBe(first);
  });
});

describe("deploy: the activation the service reports", () => {
  it("warns, and says why, when the trigger did not come up", async () => {
    deployWorkflow.mockResolvedValue(
      result({ activated: false, activation_error: "TypeError: fetch failed" }),
    );
    await useWorkflow.getState().deploy();

    expect(warnings()).toMatchObject([
      { title: "Created, but the trigger is not live yet", description: "TypeError: fetch failed" },
    ]);
  });

  it("still warns when the service gives no reason", async () => {
    deployWorkflow.mockResolvedValue(result({ activated: false, activation_error: null }));
    await useWorkflow.getState().deploy();

    expect(warnings()).toMatchObject([{ description: undefined }]);
  });

  it("stays quiet when the trigger is live", async () => {
    deployWorkflow.mockResolvedValue(result());
    await useWorkflow.getState().deploy();

    expect(warnings()).toEqual([]);
  });

  it("stays quiet for a service that does not report activation at all", async () => {
    deployWorkflow.mockResolvedValue(result({ activated: undefined, activation_error: undefined }));
    await useWorkflow.getState().deploy();

    expect(warnings()).toEqual([]);
  });
});

describe("deploy: what the service flagged about the document it saved", () => {
  const unchecked = {
    code: "trigger_type_unverified",
    message: 'Node "start" is this workflow\'s trigger, "gmail.new_mail", an app trigger only Composio can fire, and this workspace has no Composio key.',
    node_id: "start",
  };

  it("says what it flagged, and how many more", async () => {
    deployWorkflow.mockResolvedValue(result({ warnings: [unchecked] }));
    await useWorkflow.getState().deploy();
    expect(warnings()).toMatchObject([{ title: "Saved, with a warning", description: unchecked.message }]);

    useToasts.setState({ toasts: [] });
    deployWorkflow.mockResolvedValue(result({ warnings: [unchecked, { ...unchecked, node_id: "other" }] }));
    await useWorkflow.getState().deploy();
    expect(warnings()).toMatchObject([{ description: `${unchecked.message} (+1 more)` }]);
  });

  it.each([
    ["all of a list that isn't cut", 100, null, "(+99 more)"],
    ["what a cut one left out too", 100, "And 1 more.", "(+100 more)"],
    ["thousands of them", 100, "And 24,900 more.", "(+24,999 more)"],
    ["a million", 100, "And 1,234,567 more.", "(+1,234,666 more)"],
  ])("counts %s, of warnings and of broken references", async (_, told, leftOut, more) => {
    const refs = Array.from({ length: told }, (_, i) => `"Step ${i}" references {{gone.x}}, but no step "gone" exists`);
    const flagged = refs.map((message) => ({ ...unchecked, message }));
    deployWorkflow.mockResolvedValue(
      result({
        warnings: leftOut ? [...flagged, { code: "and_more", message: leftOut }] : flagged,
        ref_warnings: leftOut ? [...refs, leftOut] : refs,
      }),
    );
    await useWorkflow.getState().deploy();

    expect(warnings().map(({ title, description }) => [title, description]).sort()).toEqual([
      ["Saved, but a data reference looks broken", `${refs[0]} ${more}`],
      ["Saved, with a warning", `${refs[0]} ${more}`],
    ]);
  });

  it("counts what comes after a cut list as well", async () => {
    deployWorkflow.mockResolvedValue(
      result({ warnings: [unchecked, unchecked, { code: "and_more", message: "And 1,500 more." }, unchecked] }),
    );
    await useWorkflow.getState().deploy();
    expect(warnings()).toMatchObject([{ description: `${unchecked.message} (+1,502 more)` }]);
  });

  it("stays quiet when it flagged nothing", async () => {
    deployWorkflow.mockResolvedValue(result({ warnings: [] }));
    await useWorkflow.getState().deploy();
    expect(warnings()).toEqual([]);
  });

  it("says what it flagged on a save of an edit, too", async () => {
    useWorkflow.setState({
      workflowId: "wf-1",
      workflowJson: { nodes: [{ id: "start" }], edges: [] },
      lastGeneratedJson: { nodes: [], edges: [] },
      editBranch: "lane",
      baseVersionId: "v1",
    });
    commitVersion.mockResolvedValue({
      id: "v2",
      version_number: 2,
      warnings: [{ code: "variables_not_set", message: "production lacks channel" }],
    } as Awaited<ReturnType<typeof api.commitVersion>>);

    expect(await useWorkflow.getState().saveDeployedEdits()).toMatchObject({ kind: "committed" });
    expect(warnings()).toMatchObject([{ title: "Saved, with a warning", description: "production lacks channel" }]);
  });
});

describe("a save of what the editor shows at its steps", () => {
  const doc = { nodes: [{ id: "start" }], edges: [] };
  const atStep: api.SaveWarning = { code: "reads_failed_step", message: "fails too", node_id: "start" };
  const nowhere: api.SaveWarning = { code: "variables_not_set", message: "production lacks channel" };
  const flagged = { warnings: [atStep, nowhere], ref_warnings: ["{{gone.x}}"] };
  const said = () => warnings().map(({ description }) => description);
  const save = () => {
    useWorkflow.setState({ workflowId: "wf-1", workflowJson: doc, lastGeneratedJson: { nodes: [], edges: [] }, editBranch: "main", baseVersionId: "v1" });
    commitVersion.mockResolvedValue({ id: "v2", version_number: 2, ...flagged } as api.WorkflowVersionSummary);
    return useWorkflow.getState().saveDeployedEdits();
  };
  const first = () => {
    useWorkflow.setState({ workflowJson: doc });
    deployWorkflow.mockResolvedValue(result(flagged));
    return useWorkflow.getState().deploy();
  };
  afterEach(() => useStepWarnings.setState(NO_WARNINGS));

  describe.each([["a later save", save], ["the first one", first]])("%s", (_, act) => {
    it("repeats none of what it shows, only what has no step", async () => {
      useStepWarnings.setState({ of: irContentKey(doc) });
      await act();
      expect(said()).toEqual(["production lacks channel"]);
    });

    it("says it all once the editor was left, where nothing shows it", async () => {
      useStepWarnings.setState({ of: irContentKey(doc) });
      const saving = act();
      useWorkflow.getState().reset();
      await saving;
      expect(said()).toEqual(["{{gone.x}}", "fails too (+1 more)"]);
    });
  });

  const shown = () => useStepWarnings.getState().byStep.get("start");
  const ofAnother = () => useStepWarnings.setState({ of: irContentKey({ nodes: [], edges: [] }) });

  it("puts what a later save found at the steps at once where the editor's own check hasn't answered, and says the rest", async () => {
    ofAnother();
    await save();
    expect(shown()).toEqual([atStep]);
    expect(said()).toEqual(["{{gone.x}}", "production lacks channel"]);
  });

  it("says it all then where the document was changed since, or its page is about to go", async () => {
    ofAnother();
    const saving = save();
    useWorkflow.setState({ workflowJson: { nodes: [{ id: "start" }, { id: "since" }], edges: [] } });
    await saving;
    expect([shown(), said()]).toEqual([undefined, ["{{gone.x}}", "fails too (+1 more)"]]);

    useToasts.setState({ toasts: [] });
    await first();
    expect([shown(), said()]).toEqual([undefined, ["{{gone.x}}", "fails too (+1 more)"]]);
  });
});

describe("what a save said that lasts until it is closed", () => {
  const flagged = (message: string): api.SaveWarning => ({ code: "x", message });
  const lasting = () => useToasts.getState().toasts.filter((t) => t.kind !== "success").map((t) => t.description);
  const save = (over: Partial<api.WorkflowVersionSummary> | Error | Promise<api.WorkflowVersionSummary>, branch = "main", workflowId = "wf-1") => {
    useWorkflow.setState({ workflowId, workflowJson: { nodes: [{ id: "start" }], edges: [] }, lastGeneratedJson: { nodes: [], edges: [] }, editBranch: branch, baseVersionId: "v1" });
    if (over instanceof Promise) commitVersion.mockReturnValueOnce(over);
    else if (over instanceof Error) commitVersion.mockRejectedValue(over);
    else commitVersion.mockResolvedValue({ id: "v2", version_number: 2, ...over } as api.WorkflowVersionSummary);
    return useWorkflow.getState().saveDeployedEdits();
  };

  it("goes once a later save of the same branch goes through", async () => {
    deployWorkflow.mockResolvedValue(result({ warnings: [flagged("from creating it")] }));
    await useWorkflow.getState().deploy();
    expect(lasting()).toEqual(["from creating it"]);
    await save({ warnings: [flagged("two last steps")], ref_warnings: ["{{gone.x}}"] });
    expect(lasting()).toEqual(["{{gone.x}}", "two last steps"]);
    await save(new Error("no connection"));
    expect(lasting()).toEqual(["{{gone.x}}", "two last steps", "no connection"]);
    await save({});
    expect(lasting()).toEqual([]);
  });

  it("goes for a save that failed after the editor was left, too", async () => {
    const failed = save(new Error("no connection"));
    useWorkflow.getState().reset();
    expect(await failed).toEqual({ kind: "left" });
    expect(lasting()).toEqual([expect.stringMatching(/^no connection\./)]);
    await save({});
    expect(lasting()).toEqual([]);
  });

  it("stays when a slower save from before it goes through", async () => {
    await save({ warnings: [flagged("from before both")] });
    let land!: (version: api.WorkflowVersionSummary) => void;
    const slow = save(new Promise<api.WorkflowVersionSummary>((resolve) => (land = resolve)));
    useWorkflow.getState().reset();
    await save(new Error("no connection"));
    expect(lasting()).toEqual(["from before both", "no connection"]);
    land({ id: "v2", version_number: 2 } as api.WorkflowVersionSummary);
    expect(await slow).toEqual({ kind: "left" });
    expect(lasting()).toEqual(["no connection"]);
    await save({});
    expect(lasting()).toEqual([]);
  });

  it("goes once the edits are on top of the latest version", async () => {
    const newest = { id: "v5", version_number: 5, workflow_json: { nodes: [], edges: [] } } as unknown as api.WorkflowVersionSummary;
    listVersions.mockRejectedValueOnce(new Error("no connection")).mockResolvedValue({ workflow_id: "wf-1", versions: [newest] });
    vi.mocked(api.composeMerge).mockResolvedValue({ merged: { nodes: [], edges: [] }, conflicts: [] } as unknown as Awaited<ReturnType<typeof api.composeMerge>>);
    useWorkflow.setState({
      workflowId: "wf-1", editBranch: "main", workflowJson: { nodes: [], edges: [] }, lastGeneratedJson: { nodes: [], edges: [] },
      branchMoved: { currentHeadVersionId: "v5", currentHeadVersionNumber: 5, baseVersionId: "v1" },
    });
    await useWorkflow.getState().rebaseOntoHead();
    expect(lasting()).toEqual(["no connection"]);
    await useWorkflow.getState().rebaseOntoHead();
    expect(listVersions).toHaveBeenCalledTimes(2);
    expect(lasting()).toEqual([]);
  });

  it("stays when the save was of another branch or workflow, or found nothing new", async () => {
    await save({ warnings: [flagged("still true")] });
    await save({}, "lane");
    await save({}, "main", "wf-2");
    await save({ no_changes: true, workflow_json: { nodes: [], edges: [] } });
    expect(lasting()).toEqual(["still true"]);
  });
});

describe("deploy: a new workflow that is saved, not live", () => {
  const acme = (role: string) => ({ activeOrgId: "acme", orgs: [{ id: "acme", name: "Acme", role, is_personal: false }] as api.OrgSummary[] });
  afterEach(() => useOrgs.setState({ activeOrgId: null, orgs: [] }));

  it.each([
    ["a member", acme("member"), "an owner or admin makes it live"],
    ["an owner", acme("owner"), "publish it to make it live"],
    ["an admin", acme("admin"), "publish it to make it live"],
    ["the only one in a personal workspace", { activeOrgId: null, orgs: [] }, "publish it to make it live"],
    ["someone whose role isn't known", { activeOrgId: "acme", orgs: [] }, "it isn't live yet"],
  ])("tells %s who makes it live, and does not warn about the trigger", async (_, orgs, whoTurnsItOn) => {
    useOrgs.setState(orgs);
    deployWorkflow.mockResolvedValue(result({ is_live: false, activated: false, activation_error: null }));
    await useWorkflow.getState().deploy();

    const toasts = useToasts.getState().toasts;
    expect(toasts).toMatchObject([
      { kind: "success", title: "Saved on Sarati", description: `"Blog watcher" v1 is saved on main — ${whoTurnsItOn}` },
    ]);
    expect(useWorkflow.getState().createdLive).toBe(false);
  });

  it("says beside it which variable production lacks", async () => {
    const message = 'Saved as a draft, not live: production has no value for the variable "channel", which "Post" uses';
    deployWorkflow.mockResolvedValue(result({ is_live: false, warnings: [{ code: "variables_not_set", message }] as api.DeployResult["warnings"] }));
    await useWorkflow.getState().deploy();

    expect(useToasts.getState().toasts).toMatchObject([
      { kind: "warning", description: message },
      { kind: "success", description: '"Blog watcher" v1 is saved on main — publish it to make it live' },
    ]);
  });

  it("records a live create as live", async () => {
    deployWorkflow.mockResolvedValue(result({ is_live: true }));
    await useWorkflow.getState().deploy();

    expect(useWorkflow.getState().createdLive).toBe(true);
    expect(useToasts.getState().toasts[0]).toMatchObject({
      title: "Created on Sarati",
      description: '"Blog watcher" v1 is on main and live — later saves wait until you publish them',
    });
  });
});

describe("deploy: a draft is asked for only from a template", () => {
  it("a scratch create asks for nothing, so it goes live for someone who may publish", async () => {
    useWorkflow.setState({ templateSlug: null });
    deployWorkflow.mockResolvedValue(result());
    await useWorkflow.getState().deploy();
    expect(deployWorkflow).toHaveBeenLastCalledWith({ nodes: [], edges: [] }, {});
  });

  it("a create from a template asks to stay off, names the template, and says it isn't live yet", async () => {
    useWorkflow.setState({ templateSlug: "daily-digest" });
    deployWorkflow.mockResolvedValue(result({ is_live: false }));
    await useWorkflow.getState().deploy();
    expect(deployWorkflow).toHaveBeenLastCalledWith({ nodes: [], edges: [] }, { live: false, template: "daily-digest" });
    expect(useToasts.getState().toasts.at(-1)?.title).toBe("Saved, not live yet");
    useWorkflow.setState({ templateSlug: null });
  });
});
