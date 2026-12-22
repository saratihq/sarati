import { afterEach, describe, expect, it } from "vitest";
import { draftKeyOf, dropDraft, loadDrafts, saveDraft } from "@/lib/drafts";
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
