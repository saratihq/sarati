import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { abandonAttempt, beginAttempt, giveUpAttempt, sendAttempt, settleLeftoverAttempts, settleUnshown, type KeyAttempt } from "@/lib/issueApiKey";
import { keepAttempt, releaseAttempt } from "@/lib/keptAttempts";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { toast } from "@/lib/toast";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listApiKeys: vi.fn(),
  createApiKey: vi.fn(),
  revokeApiKey: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const list = vi.mocked(api.listApiKeys);
const create = vi.mocked(api.createApiKey);
const revoke = vi.mocked(api.revokeApiKey);
const noPause = () => Promise.resolve();

const summary = (id: string, name: string, revoked = false): api.ApiKeySummary => ({
  id,
  name,
  prefix: "ork_abcdefgh",
  scopes: ["workflow:read"],
  last_used_at: null,
  expires_at: null,
  revoked_at: revoked ? "2026-12-20T00:00:00Z" : null,
  created_at: "2026-12-20T00:00:00Z",
});
const issued = (id: string, name: string): api.IssuedApiKey => ({ id, name, key: `ork_${id}_secret`, prefix: "ork_abcdefgh", created_at: null });
const listing = (...keys: api.ApiKeySummary[]) => ({ api_keys: keys, grantable_scopes: [] });
const refusal = (status: number, code?: string) => new api.ApiError(code ?? "refused", status, code, code ? { code } : {});
const DROPPED = new Error("Can't reach the Sarati server. Check your connection, or try again in a moment.");
const nameFor = (taken: ReadonlySet<string>) => (taken.has("Build agent") ? "Build agent (2)" : "Build agent");

const attempt = (over: Partial<KeyAttempt> = {}): KeyAttempt => ({
  name: "Build agent",
  scopes: ["workflow:read"],
  idempotencyKey: "idem-1",
  before: new Set(["old"]),
  ...over,
});

const kept = () =>
  Object.fromEntries(
    Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i)!)
      .filter((k) => k.startsWith("sarati:key-attempt:"))
      .map((k) => [k.slice("sarati:key-attempt:".length), JSON.parse(sessionStorage.getItem(k)!) as unknown]),
  );

const signedIn = () => writeLocalSession("a-sarati-session", new Date(Date.now() + 3_600_000).toISOString());

beforeEach(() => {
  list.mockReset();
  create.mockReset();
  revoke.mockReset().mockResolvedValue(undefined);
  vi.mocked(toast.error).mockReset();
  signedIn();
});

afterEach(() => {
  clearLocalSession();
  sessionStorage.clear();
});

describe("issueApiKey: beginning an attempt", () => {
  it("names it apart from the keys there are, remembers them, and gives it its own Idempotency-Key", async () => {
    list.mockResolvedValue(listing(summary("k1", "Build agent"), summary("k2", "CI")));
    const first = await beginAttempt(nameFor, ["workflow:read"]);
    const second = await beginAttempt(nameFor, ["workflow:read"]);

    expect(first.name).toBe("Build agent (2)");
    expect(first.before).toEqual(new Set(["k1", "k2"]));
    expect(first.idempotencyKey).toMatch(/^[0-9a-f]{32}$/);
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it("keeps it, never a key, before it is sent, so a page that closes first leaves it to settle", async () => {
    list.mockResolvedValue(listing(summary("k1", "CI")));
    const begun = await beginAttempt(nameFor, ["workflow:read"]);
    expect(kept()).toEqual({ [begun.idempotencyKey]: { name: "Build agent", scopes: ["workflow:read"], before: ["k1"] } });
  });
});

describe("issueApiKey: sending an attempt", () => {
  it("sends its name, scopes and Idempotency-Key, and shows the key made", async () => {
    create.mockResolvedValue(issued("new", "Build agent"));
    expect(await sendAttempt(attempt(), nameFor, noPause)).toEqual({ kind: "issued", key: issued("new", "Build agent"), attempt: attempt() });
    expect(create).toHaveBeenCalledWith("Build agent", ["workflow:read"], "idem-1");
  });

  it.each([
    ["a dropped connection", DROPPED],
    ["a gateway with no answer from Sarati", refusal(502)],
    ["Sarati unavailable behind its proxy", refusal(503)],
    ["a gateway timeout", refusal(504)],
  ])("keeps the same attempt to send again after %s", async (_, error) => {
    create.mockRejectedValueOnce(error).mockResolvedValueOnce(issued("new", "Build agent"));
    const first = await sendAttempt(attempt(), nameFor, noPause);
    expect(first).toEqual({ kind: "unanswered", attempt: attempt() });

    await sendAttempt(first.kind === "unanswered" ? first.attempt : attempt(), nameFor, noPause);
    expect(create.mock.calls.map((call) => call[2])).toEqual(["idem-1", "idem-1"]);
  });

  it.each([
    ["signed out", refusal(401, "token_revoked"), "token_revoked"],
    ["throttled", new api.ApiError("Rate limit exceeded. Please try again later.", 429), "Rate limit exceeded. Please try again later."],
  ])("keeps the same attempt to send again when Sarati refuses it %s, before it runs, saying why", async (_, error, message) => {
    create.mockRejectedValueOnce(error).mockResolvedValueOnce(issued("new", "Build agent"));
    await keepAttempt(attempt());
    expect(await sendAttempt(attempt(), nameFor, noPause)).toEqual({ kind: "unanswered", attempt: attempt(), message });
    expect(Object.keys(kept())).toEqual(["idem-1"]);

    await sendAttempt(attempt(), nameFor, noPause);
    expect(create.mock.calls.map((call) => call[2])).toEqual(["idem-1", "idem-1"]);
  });

  it("waits out a send still in progress, a few times, then says Sarati is still making it", async () => {
    const pause = vi.fn(noPause);
    create.mockRejectedValue(refusal(409, "idempotency_in_progress"));
    expect(await sendAttempt(attempt(), nameFor, pause)).toEqual({ kind: "in_progress", attempt: attempt() });
    expect(create).toHaveBeenCalledTimes(5);
    expect(pause).toHaveBeenCalledTimes(4);
    expect(pause).toHaveBeenCalledWith(1000);
  });

  it("shows the key once the send in progress finishes", async () => {
    create.mockRejectedValueOnce(refusal(409, "idempotency_in_progress")).mockResolvedValueOnce(issued("new", "Build agent"));
    expect((await sendAttempt(attempt(), nameFor, noPause)).kind).toBe("issued");
  });

  it("revokes only the key a lost answer made — the new one with its name — then makes a fresh one under a new Idempotency-Key", async () => {
    create.mockRejectedValueOnce(refusal(409, "answer_shown_once")).mockResolvedValueOnce(issued("fresh", "Build agent (2)"));
    list
      .mockResolvedValueOnce(listing(summary("old", "Build agent"), summary("lost", "Build agent"), summary("gone", "Build agent", true)))
      .mockResolvedValueOnce(listing(summary("old", "Build agent"), summary("lost", "Build agent", true)));

    await keepAttempt(attempt());
    const outcome = await sendAttempt(attempt(), nameFor, noPause);

    expect(revoke.mock.calls).toEqual([["lost"]]);
    expect(Object.keys(kept())).toEqual([create.mock.calls[1][2]]);
    expect(outcome).toMatchObject({ kind: "issued", key: issued("fresh", "Build agent (2)"), attempt: { name: "Build agent (2)" } });
    expect(create.mock.calls[1][0]).toBe("Build agent (2)");
    expect(create.mock.calls[1][2]).not.toBe("idem-1");
  });

  it("revokes nothing it can't tell apart, and says so by name", async () => {
    create.mockRejectedValue(refusal(409, "answer_shown_once"));
    list.mockResolvedValue(listing(summary("a", "Build agent"), summary("b", "Build agent")));
    expect(await sendAttempt(attempt(), nameFor, noPause)).toEqual({ kind: "lost", name: "Build agent" });
    expect(revoke).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("makes a fresh one when the key a lost answer made is already gone", async () => {
    create.mockRejectedValueOnce(refusal(409, "answer_shown_once")).mockResolvedValueOnce(issued("fresh", "Build agent"));
    list.mockResolvedValue(listing(summary("old", "CI")));
    expect((await sendAttempt(attempt(), nameFor, noPause)).kind).toBe("issued");
    expect(revoke).not.toHaveBeenCalled();
  });

  it("keeps the attempt to send again when revoking a lost key can't reach Sarati, so the next send finds it again", async () => {
    create.mockRejectedValue(refusal(409, "answer_shown_once"));
    list.mockRejectedValue(DROPPED);
    expect(await sendAttempt(attempt(), nameFor, noPause)).toEqual({ kind: "unanswered", attempt: attempt() });
  });

  it("asks to confirm it's you, and the attempt it refused is never sent again", async () => {
    create.mockRejectedValue(refusal(403, "reauth_required"));
    await keepAttempt(attempt());
    expect(await sendAttempt(attempt(), nameFor, noPause)).toEqual({ kind: "reauth" });
    expect(kept()).toEqual({});
  });

  it.each([
    ["no personal workspace", refusal(409, "no_personal_workspace"), "no_personal_workspace"],
    ["a refusal with no code", refusal(400), undefined],
    ["an error Sarati answered", refusal(500, "internal"), "internal"],
  ] as const)("shows %s as a refusal, whose attempt is never sent again", async (_, error, code) => {
    create.mockRejectedValue(error);
    await keepAttempt(attempt());
    const outcome = await sendAttempt(attempt(), nameFor, noPause);
    expect(outcome.kind).toBe("refused");
    expect(outcome).toMatchObject({ code });
    expect(create).toHaveBeenCalledTimes(1);
    expect(kept()).toEqual({});
  });
});

describe("issueApiKey: giving an attempt up", () => {
  it("revokes the key a send that had no answer made, never showing it", async () => {
    create.mockResolvedValue(issued("made", "Build agent"));
    expect(await abandonAttempt(attempt(), noPause)).toBe("settled");
    expect(create).toHaveBeenCalledWith("Build agent", ["workflow:read"], "idem-1");
    expect(revoke).toHaveBeenCalledWith("made");
  });

  it("revokes the key an earlier send made, found by its name", async () => {
    create.mockRejectedValue(refusal(409, "answer_shown_once"));
    list.mockResolvedValue(listing(summary("old", "Build agent"), summary("lost", "Build agent")));
    expect(await abandonAttempt(attempt(), noPause)).toBe("settled");
    expect(revoke).toHaveBeenCalledWith("lost");
  });

  it.each([
    ["confirming it's you", refusal(403, "reauth_required")],
    ["a refusal", refusal(409, "no_personal_workspace")],
  ])("knows no key was made once Sarati answers with %s", async (_, error) => {
    create.mockRejectedValue(error);
    expect(await abandonAttempt(attempt(), noPause)).toBe("settled");
    expect(revoke).not.toHaveBeenCalled();
  });

  it.each([
    ["still no answer", () => create.mockRejectedValue(DROPPED)],
    ["a refusal while signed out, before it ran", () => create.mockRejectedValue(refusal(401, "token_revoked"))],
    ["a refusal while throttled, before it ran", () => create.mockRejectedValue(refusal(429))],
    ["a send still in progress", () => create.mockRejectedValue(refusal(409, "idempotency_in_progress"))],
    ["a key made whose revoke fails", () => {
      create.mockResolvedValue(issued("made", "Build agent"));
      revoke.mockRejectedValue(refusal(500, "internal"));
    }],
    ["two keys with its name", () => {
      create.mockRejectedValue(refusal(409, "answer_shown_once"));
      list.mockResolvedValue(listing(summary("a", "Build agent"), summary("b", "Build agent")));
    }],
  ])("says it could not settle it on %s", async (_, arrange) => {
    arrange();
    expect(await abandonAttempt(attempt(), noPause)).toBe("unsettled");
  });
});

describe("issueApiKey: settling an attempt no screen shows", () => {
  const leftBehind = (over: Partial<KeyAttempt> = {}) => {
    const left = attempt({ idempotencyKey: "idem-left", ...over });
    sessionStorage.setItem(`sarati:key-attempt:${left.idempotencyKey}`, JSON.stringify({ name: left.name, scopes: left.scopes, before: [...left.before] }));
    return left;
  };

  it("revokes the key it made, then forgets it, saying nothing", async () => {
    create.mockResolvedValue(issued("made", "Build agent"));
    await keepAttempt(attempt());
    await giveUpAttempt(attempt());
    expect(revoke).toHaveBeenCalledWith("made");
    expect(kept()).toEqual({});
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("names the key to revoke when it can't be settled, then forgets it", async () => {
    create.mockRejectedValue(DROPPED);
    await keepAttempt(attempt());
    await giveUpAttempt(attempt());
    expect(toast.error).toHaveBeenCalledWith("A key may have been made", "If “Build agent” is in Settings › Keys, revoke it there.");
    expect(kept()).toEqual({});
  });

  it("keeps it, saying nothing, when the session ended, for the next signed-in page to settle", async () => {
    create.mockRejectedValueOnce(refusal(401, "token_revoked")).mockResolvedValueOnce(issued("made", "Build agent"));
    await keepAttempt(attempt());
    clearLocalSession();
    await giveUpAttempt(attempt());
    expect(toast.error).not.toHaveBeenCalled();
    expect(Object.keys(kept())).toEqual(["idem-1"]);

    await settleLeftoverAttempts();
    expect(create).toHaveBeenCalledTimes(1);

    signedIn();
    await settleLeftoverAttempts();
    expect(revoke).toHaveBeenCalledWith("made");
    expect(kept()).toEqual({});
  });

  it("gives an attempt up once, however often it is asked to at the same time", async () => {
    create.mockResolvedValue(issued("made", "Build agent"));
    await Promise.all([giveUpAttempt(attempt()), giveUpAttempt(attempt())]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it("revokes a key that arrives once the screen is gone, by its id", async () => {
    await keepAttempt(attempt());
    await settleUnshown({ kind: "issued", key: issued("late", "Build agent"), attempt: attempt() });
    expect(revoke.mock.calls).toEqual([["late"]]);
    expect(create).not.toHaveBeenCalled();
    expect(kept()).toEqual({});
  });

  it("gives the attempt up when revoking a key that arrived late fails, finding it again by its name", async () => {
    revoke.mockRejectedValueOnce(DROPPED).mockResolvedValueOnce(undefined);
    create.mockRejectedValue(refusal(409, "answer_shown_once"));
    list.mockResolvedValue(listing(summary("old", "CI"), summary("late", "Build agent")));
    await keepAttempt(attempt());
    await settleUnshown({ kind: "issued", key: issued("late", "Build agent"), attempt: attempt() });
    expect(revoke.mock.calls).toEqual([["late"], ["late"]]);
    expect(kept()).toEqual({});
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ["went unanswered", { kind: "unanswered", attempt: attempt() }],
    ["was still in progress", { kind: "in_progress", attempt: attempt() }],
  ] as const)("gives up an attempt whose send %s once the screen is gone", async (_, outcome) => {
    create.mockResolvedValue(issued("made", "Build agent"));
    await settleUnshown(outcome);
    expect(create).toHaveBeenCalledWith("Build agent", ["workflow:read"], "idem-1");
    expect(revoke).toHaveBeenCalledWith("made");
  });

  it("names a lost key once the screen is gone", async () => {
    await settleUnshown({ kind: "lost", name: "Build agent" });
    expect(toast.error).toHaveBeenCalledWith("A key may have been made", "If “Build agent” is in Settings › Keys, revoke it there.");
  });

  it("settles an attempt a closed or reloaded page left, revoking the key it made", async () => {
    create.mockResolvedValue(issued("made", "Build agent"));
    leftBehind();
    await settleLeftoverAttempts();
    expect(create).toHaveBeenCalledWith("Build agent", ["workflow:read"], "idem-left");
    expect(revoke).toHaveBeenCalledWith("made");
    expect(kept()).toEqual({});
  });

  it("leaves alone an attempt this page is still sending, and settles nothing while signed out", async () => {
    await keepAttempt(attempt());
    await settleLeftoverAttempts();
    expect(create).not.toHaveBeenCalled();
    releaseAttempt(attempt());

    clearLocalSession();
    await settleLeftoverAttempts();
    expect(create).not.toHaveBeenCalled();
    expect(Object.keys(kept())).toEqual(["idem-1"]);
  });

  it("forgets a record it can't read", async () => {
    sessionStorage.setItem("sarati:key-attempt:broken", "{not json");
    sessionStorage.setItem("sarati:key-attempt:odd", JSON.stringify({ name: 1 }));
    await settleLeftoverAttempts();
    expect(create).not.toHaveBeenCalled();
    expect(kept()).toEqual({});
  });
});
