import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as agent from "@/api/agent";
import * as api from "@/api/client";
import { draftKeyOf, loadDrafts, saveDraft, signedOutKey } from "@/lib/drafts";
import { keepAttempt } from "@/lib/keptAttempts";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { signOut } from "@/lib/signOut";

vi.mock("@/api/agent", async (importOriginal) => ({ ...(await importOriginal<typeof agent>()), composerClear: vi.fn() }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  createApiKey: vi.fn(),
  revokeApiKey: vi.fn(),
  signOut: vi.fn(),
}));

const order: string[] = [];

beforeEach(() => {
  order.length = 0;
  writeLocalSession("a-sarati-session", new Date(Date.now() + 3_600_000).toISOString());
  vi.mocked(api.createApiKey).mockResolvedValue({ id: "made", name: "Assistant", key: "ork_x", prefix: "ork_x", created_at: null });
  vi.mocked(api.revokeApiKey).mockImplementation(async (id) => void order.push(`revoked ${id}`));
  vi.mocked(api.signOut).mockImplementation(async () => void order.push("signed out"));
  vi.mocked(agent.composerClear).mockReset().mockImplementation(async ({ draftId }) => {
    order.push(`chat of ${draftId ?? "earlier releases"}`);
    return { cleared: true };
  });
});

afterEach(() => {
  clearLocalSession();
  sessionStorage.clear();
  localStorage.clear();
});

const keepDraft = () =>
  saveDraft("u1", draftKeyOf("u1", "wf_1", "a"), { ir: { nodes: [] }, name: "Orders", savedAt: "2026-12-22T09:00:00.000Z" });
const drafts = () => loadDrafts("u1", "wf_1").length;

describe("signOut", () => {
  it("revokes the key an attempt this tab holds made before the session ends", async () => {
    await keepAttempt({ name: "Assistant", scopes: ["workflow:read"], idempotencyKey: "idem-held", user: null });
    await signOut();
    expect(order).toEqual(["revoked made", "signed out"]);
  });

  it("rejects, as the service's sign-out does, when the session didn't end", async () => {
    vi.mocked(api.signOut).mockRejectedValue(new Error("Sarati didn't confirm it, so this device is still signed in."));
    await expect(signOut()).rejects.toThrow("still signed in");
  });

  it("deletes the drafts of whoever is signed in, once the session has ended and its token is forgotten", async () => {
    writeLocalSession(`h.${btoa(JSON.stringify({ sub: "u1" })).replace(/=+$/, "")}.s`, new Date(Date.now() + 3_600_000).toISOString());
    keepDraft();
    let during = 0;
    vi.mocked(api.signOut).mockImplementation(async () => {
      clearLocalSession();
      during = drafts();
    });
    await signOut();
    expect([during, drafts()]).toEqual([1, 0]);
  });

  it("deletes the drafts of the person it asked, when another tab ended their session meanwhile", async () => {
    clearLocalSession();
    keepDraft();
    await signOut("u1");
    expect(drafts()).toBe(0);
  });

  describe("with workflows never saved", () => {
    const NEW = "0f0f0f0f-0000-4000-8000-000000000001";
    const keepNew = (editor: string, id?: string) =>
      saveDraft("u1", draftKeyOf("u1", null, editor), { ir: { nodes: [] }, name: "", savedAt: "2026-12-22T09:00:00.000Z", id });

    it("deletes the chat of each, once, while the session still can", async () => {
      keepNew("a", NEW);
      keepNew("b", NEW);
      keepNew("c");
      keepDraft();
      await signOut("u1");
      expect(order.toSorted()).toEqual([`chat of ${NEW}`, "chat of earlier releases", "signed out"]);
      expect(order.at(-1)).toBe("signed out");
    });

    it("signs out all the same when a chat can't be deleted, or takes too long", async () => {
      vi.useFakeTimers();
      try {
        keepNew("a", NEW);
        keepNew("b");
        vi.mocked(agent.composerClear).mockRejectedValueOnce(new Error("down")).mockReturnValueOnce(new Promise(() => undefined));
        const out = signOut("u1");
        await vi.advanceTimersByTimeAsync(2000);
        await out;
        expect(order).toEqual(["signed out"]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("tells the person's other tabs only once their session has ended", async () => {
    const told = () => localStorage.getItem(signedOutKey("u1")) !== null;
    let before = true;
    vi.mocked(api.signOut).mockImplementation(async () => void (before = told()));
    await signOut("u1");
    expect([before, told()]).toEqual([false, true]);
  });

  it("keeps every draft, and tells no other tab, when the session didn't end", async () => {
    keepDraft();
    vi.mocked(api.signOut).mockRejectedValue(new Error("Can't reach the Sarati server."));
    await expect(signOut("u1")).rejects.toThrow("Can't reach");
    expect(drafts()).toBe(1);
    expect(localStorage.getItem(signedOutKey("u1"))).toBeNull();
  });
});
