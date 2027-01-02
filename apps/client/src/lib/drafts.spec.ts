import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkflowVersionSummary } from "@/api/client";
import { changesIn, draftKeyOf, draftSavedAs, draftsOfGoneBranches, draftToOpen, deleteNewDraft, dropDraft, dropDraftsOf, dropEveryDraft, editedWorkflows, endSavedDraft, hasEnded, loadDrafts, nameOfDraft, newWorkflowDrafts, saveDraft, withBase } from "@/lib/drafts";
import type { WorkflowDraft } from "@/lib/drafts";

const draft = (name = "My flow"): WorkflowDraft => ({
  ir: { nodes: [{ id: "n1" }], edges: [] },
  name,
  savedAt: "2026-03-10T12:00:00.000Z",
});

const realStorage = window.localStorage;

afterEach(() => {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: realStorage });
  realStorage.clear();
});

const keep = (userId: string, workflowId: string | null, editor: string, d = draft()) =>
  saveDraft(userId, draftKeyOf(userId, workflowId, editor), d);
const names = (userId: string | null | undefined, workflowId: string | null) => loadDrafts(userId, workflowId).map((d) => d.name);

describe("drafts: one per open editor", () => {
  it("round-trips a draft, with what it was edited from and the key that drops it", () => {
    const base = { versionId: "v-1", ir: { nodes: [] } };
    expect(keep("user_1", "wf_1", "a", { ...draft(), base })).toBe(true);
    expect(loadDrafts("user_1", "wf_1")).toEqual([{ ...draft(), base, key: "orchestr:draft:user_1:~a:wf_1" }]);
  });

  it("keeps two editors' drafts of one workflow apart, the newest first", () => {
    keep("user_1", "wf_1", "a", draft("First"));
    keep("user_1", "wf_1", "b", { ...draft("Second"), savedAt: "2026-03-10T12:05:00.000Z" });
    expect(names("user_1", "wf_1")).toEqual(["Second", "First"]);
    dropDraft("user_1", draftKeyOf("user_1", "wf_1", "b"));
    expect(names("user_1", "wf_1")).toEqual(["First"]);
  });

  it("still finds and drops the one draft an earlier release kept of a workflow", () => {
    window.localStorage.setItem("orchestr:draft:user_1:wf_1", JSON.stringify(draft("Earlier")));
    const [earlier] = loadDrafts("user_1", "wf_1");
    expect(earlier).toEqual({ ...draft("Earlier"), key: "orchestr:draft:user_1:wf_1" });
    dropDraft("user_1", earlier!.key);
    expect(names("user_1", "wf_1")).toEqual([]);
  });

  it("never mixes a new workflow's draft, a branch's or an older version's with the workflow's own", () => {
    for (const id of [null, "wf_1", "wf_1@lane", "wf_1#v2", "wf_10"]) keep("user_1", id, "a", draft(String(id)));
    for (const id of [null, "wf_1", "wf_1@lane", "wf_1#v2", "wf_10"]) expect(names("user_1", id)).toEqual([String(id)]);
  });

  it("never lets one account read another's draft on a shared browser", () => {
    keep("user_1", "wf_1", "a", draft("Mine"));
    expect(names("user_2", "wf_1")).toEqual([]);
  });
});

describe("draftsOfGoneBranches", () => {
  it("finds the drafts of branches that are no longer there, from any tab, release or older version, and names the branch", () => {
    const based = (name: string) => ({ ...draft(name), base: { versionId: "v-1", ir: { nodes: [] } } });
    keep("user_1", "wf_1@gone", "a", based("tab"));
    keep("user_1", "wf_1@gone#v3", "b", based("older version"));
    saveDraft("user_1", "orchestr:draft:user_1:wf_1@gone", based("earlier release"));
    keep("user_1", "wf_1@gone", "c", draft("without its base"));
    keep("user_1", "wf_1", "a", draft("main"));
    keep("user_1", "wf_1#v3", "a", draft("main's older version"));
    keep("user_1", "wf_1@lane", "a", draft("still there"));
    keep("user_1", "wf_1@lane#v3", "a", draft("still there, older version"));
    keep("user_1", "wf_1@fix#v3", "a", draft("still there, named like a version"));
    keep("user_1", "wf_10@gone", "a", draft("another workflow"));
    keep("user_2", "wf_1@gone", "a", draft("another account"));

    const found = draftsOfGoneBranches("user_1", "wf_1", ["main", "lane", "fix#v3"]);
    expect(found.map((d) => [d.name, d.goneBranch]).sort()).toEqual([
      ["earlier release", "gone"],
      ["older version", "gone"],
      ["tab", "gone"],
    ]);
    expect(draftsOfGoneBranches(null, "wf_1", [])).toEqual([]);
  });
});

describe("dropDraftsOf", () => {
  it("forgets every draft of the workflow, whichever editor, branch, version or release kept it, and nothing else", () => {
    const others = ["wf_10", "wf_2", null];
    for (const id of ["wf_1", "wf_1@lane", "wf_1#v2", "wf_1@lane#v2", ...others]) keep("user_1", id, "a", draft(String(id)));
    keep("user_1", "wf_1", "b");
    keep("user_2", "wf_1", "a");
    window.localStorage.setItem("orchestr:draft:user_1:wf_1@old", JSON.stringify(draft("Earlier")));
    window.localStorage.setItem("theme", "dark");
    dropDraftsOf("user_1", "wf_1");

    const left = Array.from({ length: window.localStorage.length }, (_, i) => window.localStorage.key(i)).sort();
    expect(left).toEqual([
      "orchestr:draft:user_1:~a:scratch",
      "orchestr:draft:user_1:~a:wf_10",
      "orchestr:draft:user_1:~a:wf_2",
      "orchestr:draft:user_2:~a:wf_1",
      "theme",
    ]);
  });
});

describe("newWorkflowDrafts", () => {
  it("has each workflow never saved once, by its newer draft where two tabs keep the same, and none of a saved one", () => {
    keep("user_1", null, "a", { ...draft("Leads"), id: "d-1", savedAt: "2026-03-10T12:01:00.000Z" });
    keep("user_1", null, "b", { ...draft("Leads"), id: "d-1", savedAt: "2026-03-10T12:03:00.000Z" });
    keep("user_1", null, "c", { ...draft("Orders"), id: "d-2", savedAt: "2026-03-10T12:02:00.000Z" });
    keep("user_1", "wf_1", "d");
    keep("user_2", null, "e");
    expect(newWorkflowDrafts("user_1").map((d) => [d.name, d.savedAt.slice(14, 16), d.copy])).toEqual([["Leads", "03", undefined], ["Orders", "02", undefined]]);
  });

  it("has one that two tabs left in different states twice, the older with what opens just that", () => {
    keep("user_1", null, "a", { ...draft("Leads"), id: "d-1", savedAt: "2026-03-10T12:01:00.000Z" });
    keep("user_1", null, "b", { ...draft("Leads"), ir: { nodes: [{ id: "n2" }], edges: [] }, id: "d-1", savedAt: "2026-03-10T12:03:00.000Z" });
    expect(newWorkflowDrafts("user_1").map((d) => d.copy)).toEqual([undefined, "a"]);
    const opened = (id: string, copy: string | null) => (draftToOpen("user_1", id, copy)?.ir.nodes as { id: string }[] | undefined)?.[0]!.id;
    expect([opened("d-1", null), opened("new", "a"), opened("d-2", null)]).toEqual(["n2", "n1", undefined]);
  });
});

describe("a draft that ended", () => {
  afterEach(() => vi.useRealTimers());

  const D = "0f0f0f0f-0000-4000-8000-000000000001";
  const at = (minute: number) => `2026-03-10T12:0${minute}:00.000Z`;
  const stepped = (step: string) => ({ nodes: [{ id: step }], edges: [] });

  it("takes along what went into it or says the same, never another tab's own work, and is remembered for a month as the workflow it was saved as", () => {
    vi.useFakeTimers({ now: new Date("2026-03-10T13:00:00.000Z") });
    keep("user_1", null, "a", { ...draft("As it opened"), ir: stepped("n2"), id: D, savedAt: at(1), made: { first: at(1) } });
    keep("user_1", null, "b", { ...draft("Own work, older"), ir: stepped("n3"), id: D, savedAt: at(2), made: { first: at(1), b: at(2) } });
    keep("user_1", null, "c", { ...draft("Saved"), id: D, savedAt: at(4), made: { c: at(4) } });
    keep("user_1", null, "d", { ...draft("Other"), id: "d-2" });
    keep("user_2", null, "e", { ...draft(), id: D });
    endSavedDraft("user_1", D, { made: { first: at(1), saving: at(3) }, ir: { ...draft().ir, name: "Saved" } }, "wf_9");

    expect([names("user_1", null).sort(), names("user_2", null)]).toEqual([["Other", "Own work, older"], ["My flow"]]);
    const ended = (made: Record<string, string>, user = "user_1") => hasEnded(user, D, made);
    expect([ended({ first: at(1) }), ended({ first: at(1), saving: at(2) }), ended({ c: at(4) })]).toEqual([true, true, true]);
    expect([ended({ first: at(1), saving: at(4) }), ended({ first: at(1), b: at(2) }), ended({ first: at(1) }, "user_2")]).toEqual([false, false, false]);
    expect([draftSavedAs("user_1", "wf_9"), draftSavedAs("user_1", "wf_8"), draftSavedAs("user_2", "wf_9")]).toEqual([D, undefined, undefined]);

    vi.setSystemTime(new Date("2026-04-11T13:00:00.000Z"));
    deleteNewDraft("user_1", loadDrafts("user_1", null).find((d) => d.id === "d-2")!);
    expect(draftSavedAs("user_1", "wf_9")).toBeUndefined();
  });

  it("stays the workflow it was saved as, and ended, when another tab's own work goes too", () => {
    keep("user_1", null, "b", { ...draft("Own work"), id: D, savedAt: at(2), made: { first: at(1), b: at(2) } });
    endSavedDraft("user_1", D, { made: { first: at(1), saving: at(3) }, ir: stepped("n2") }, "wf_9");
    deleteNewDraft("user_1", loadDrafts("user_1", null)[0]!);
    expect(names("user_1", null)).toEqual([]);
    expect(draftSavedAs("user_1", "wf_9")).toBe(D);
    expect([hasEnded("user_1", D, { saving: at(3) }), hasEnded("user_1", D, { b: at(2) })]).toEqual([true, true]);
  });

  it("from an earlier release goes by when that kept it", () => {
    keep("user_1", null, "old", { ...draft(), savedAt: at(2) });
    const [old] = loadDrafts("user_1", null);
    expect(changesIn(old!)).toEqual({ old: at(2) });
    deleteNewDraft("user_1", old!);
    expect([at(2), at(3)].map((then) => hasEnded("user_1", "old", { old: then }))).toEqual([true, false]);
  });
});

it.each([
  [{ name: " Leads ", ir: { name: "Other" } }, "Leads"],
  [{ name: "", ir: { name: "Untitled workflow 2" } }, "Untitled workflow 2"],
  [{ name: "  ", ir: {} }, "Untitled workflow"],
])("%j is called %s", (kept, name) => {
  expect(nameOfDraft({ ...draft(), ...kept })).toBe(name);
});

describe("editedWorkflows and dropEveryDraft", () => {
  const at = (minute: number, d: WorkflowDraft): WorkflowDraft => ({ ...d, savedAt: `2026-03-10T12:0${minute}:00.000Z` });

  it("names each workflow with unsaved edits once, newest first, whatever branch, version or tab they are on", () => {
    keep("user_1", "wf_1", "a", at(1, draft("Orders")));
    keep("user_1", "wf_1@lane", "b", at(2, draft("Orders")));
    keep("user_1", "wf_1#v2", "c", at(3, draft("Orders")));
    keep("user_1", "wf_2", "a", at(4, draft("Leads")));
    keep("user_2", "wf_3", "a", at(5, draft("Somebody else's")));
    expect(editedWorkflows("user_1")).toEqual(["Leads", "Orders"]);
  });

  it("leaves out the drafts of new workflows", () => {
    keep("user_1", null, "a", at(1, draft("Weekly report")));
    expect(editedWorkflows("user_1")).toEqual([]);
  });

  it("leaves out a draft that changes nothing on the version it was made on", () => {
    const base = { versionId: "v-1", ir: draft().ir };
    keep("user_1", "wf_1", "a", { ...draft("Unchanged"), base });
    keep("user_1", "wf_2", "a", { ...draft("Changed"), ir: { nodes: [], edges: [] }, base });
    expect(editedWorkflows("user_1")).toEqual(["Changed"]);
  });

  it("forgets every draft this account keeps here, and nothing of another account", () => {
    for (const id of ["wf_1", "wf_1@lane", "wf_2#v2", null]) keep("user_1", id, "a");
    keep("user_2", "wf_1", "a");
    window.localStorage.setItem("theme", "dark");
    dropEveryDraft("user_1");
    expect([editedWorkflows("user_1"), editedWorkflows("user_2")]).toEqual([[], ["My flow"]]);
    expect(window.localStorage.getItem("theme")).toBe("dark");
  });

  it.each([null, undefined, ""])("has nothing to name or forget for the signed-out id %s", (userId) => {
    keep("user_1", "wf_1", "a");
    expect(editedWorkflows(userId)).toEqual([]);
    dropEveryDraft(userId);
    expect(editedWorkflows("user_1")).toEqual(["My flow"]);
  });
});

describe("withBase: a draft an earlier release kept", () => {
  const version = (id: string, n: number, time: string, isFork = false): WorkflowVersionSummary => ({
    id,
    version_number: n,
    workflow_json: { doc: id },
    created_at: `2026-03-10T${time}:00.000Z`,
    is_fork_point: isFork,
  });
  const [v1, v2, v3] = [version("v1", 1, "10:00"), version("v2", 2, "11:00"), version("v3", 3, "13:00")];
  const kept = { ...draft(), key: "k" };
  const baseOf = (versions: WorkflowVersionSummary[], from = kept) => withBase(from, versions).base?.versionId;

  it("was made on the newest version there was by then, so one saved since is merged with", () => {
    expect(withBase(kept, [v3, v2, v1])).toEqual({ ...kept, base: { versionId: "v2", ir: { doc: "v2" } } });
  });

  it("on a branch, was made on the version the branch was cut from while that had the higher number", () => {
    const fork = version("main-4", 4, "09:00", true);
    expect(baseOf([v1, fork])).toBe("main-4");
    expect(baseOf([version("own-4", 4, "10:00"), fork])).toBe("own-4");
    expect(baseOf([version("own-5", 5, "10:00"), v1, fork])).toBe("own-5");
  });

  it("was made on the first version when this device's clock says it is older than all of them", () => {
    expect(baseOf([v3, v2, v1], { ...kept, savedAt: "2026-03-10T09:00:00.000Z" })).toBe("v1");
  });

  it("continued from an older version, changed that version's document", () => {
    expect(withBase(kept, [v3, v2, v1], { doc: "opened" }).base).toEqual({ versionId: "v2", ir: { doc: "opened" } });
  });

  it("is left as it is when nothing says how old the versions are, and so is one that has a base", () => {
    expect(withBase(kept, [{ ...v1, created_at: null }])).toEqual(kept);
    const based = { ...kept, base: { versionId: "v0", ir: {} } };
    expect(withBase(based, [v3, v2, v1])).toEqual(based);
  });
});

describe("drafts: no user", () => {
  it.each([null, undefined, ""])("is a no-op for the signed-out id %s", (userId) => {
    expect(saveDraft(userId, "orchestr:draft::~a:wf_1", draft())).toBe(false);
    expect(loadDrafts(userId, "wf_1")).toEqual([]);
    expect(() => dropDraft(userId, "orchestr:draft::~a:wf_1")).not.toThrow();
  });
});

describe("drafts: hostile storage", () => {
  it("reads a hand-edited or stale-schema entry as NO draft", () => {
    const key = "orchestr:draft:user_1:wf_1";
    for (const raw of ["not json", "null", '"a string"', "{}", '{"ir":null,"savedAt":"x"}', '{"ir":{},"savedAt":1}']) {
      window.localStorage.setItem(key, raw);
      expect(loadDrafts("user_1", "wf_1"), `for ${raw}`).toEqual([]);
    }
  });

  it("repairs a missing name instead of surfacing undefined in the UI", () => {
    window.localStorage.setItem(
      "orchestr:draft:user_1:wf_1",
      JSON.stringify({ ir: { nodes: [] }, savedAt: "2026-03-10T12:00:00.000Z" }),
    );
    expect(loadDrafts("user_1", "wf_1")).toMatchObject([{ ir: { nodes: [] }, name: "", savedAt: "2026-03-10T12:00:00.000Z" }]);
  });

  it("no-ops when the browser blocks storage entirely (private mode)", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
    });
    expect(keep("user_1", "wf_1", "a")).toBe(false);
    expect(loadDrafts("user_1", "wf_1")).toEqual([]);
    expect(() => dropDraft("user_1", "any")).not.toThrow();
  });

  it("swallows a quota failure — a lost autosave must never break the editor", () => {
    const quotaExceeded = {
      ...window.localStorage,
      setItem: () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
    } as unknown as Storage;
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: quotaExceeded });
    expect(keep("user_1", "wf_1", "a")).toBe(false);
  });
});
