import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import {
  abandonAttempt,
  beginAttempt,
  giveUpAttempt,
  sendAttempt,
  settleBeforeSignOut,
  settleLeftoverAttempts,
  settleUnshown,
  SIGN_IN_CHANGED,
  trackSend,
  type KeyAttempt,
  type KeyOutcome,
} from "@/lib/issueApiKey";
import { heldAttempts, isHeld, keepAttempt, releaseAttempt } from "@/lib/keptAttempts";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { toast } from "@/lib/toast";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listApiKeys: vi.fn(),
  createApiKey: vi.fn(),
  revokeApiKey: vi.fn(),
  revokeApiKeyMadeBy: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const list = vi.mocked(api.listApiKeys);
const create = vi.mocked(api.createApiKey);
const revoke = vi.mocked(api.revokeApiKey);
const revokeMadeBy = vi.mocked(api.revokeApiKeyMadeBy);
const noPause = () => Promise.resolve();

const summary = (id: string, name: string): api.ApiKeySummary => ({
  id,
  name,
  prefix: "ork_abcdefgh",
  scopes: ["workflow:read"],
  last_used_at: null,
  expires_at: null,
  revoked_at: null,
  created_at: "2026-12-20T00:00:00Z",
});
const issued = (id: string, name: string): api.IssuedApiKey => ({ id, name, key: `ork_${id}_secret`, prefix: "ork_abcdefgh", created_at: null });
const listing = (...keys: api.ApiKeySummary[]) => ({ api_keys: keys, grantable_scopes: [] });
const refusal = (status: number, code?: string) => new api.ApiError(code ?? "refused", status, code, code ? { code } : {});
const DROPPED = new Error("Can't reach the Sarati server. Check your connection, or try again in a moment.");
const nameFor = (taken: ReadonlySet<string>) => (taken.has("Build agent") ? "Build agent (2)" : "Build agent");
const MAY_HAVE_MADE = ["A key may have been made", "If “Build agent” is in Settings › Keys, revoke it there."] as const;

const attempt = (over: Partial<KeyAttempt> = {}): KeyAttempt => ({
  name: "Build agent",
  scopes: ["workflow:read"],
  idempotencyKey: "idem-1",
  user: "user-a",
  ...over,
});

const kept = () =>
  Object.fromEntries(
    Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i)!)
      .filter((k) => k.startsWith("sarati:key-attempt:"))
      .map((k) => [k.slice("sarati:key-attempt:".length), JSON.parse(sessionStorage.getItem(k)!) as unknown]),
  );
const leftBehind = (over: Partial<KeyAttempt> = {}) => {
  const left = attempt({ idempotencyKey: "idem-left", ...over });
  sessionStorage.setItem(`sarati:key-attempt:${left.idempotencyKey}`, JSON.stringify({ name: left.name, scopes: left.scopes, user: left.user }));
  return left;
};

/** A JWT-shaped session token for `sub`; only its payload is read here. */
const sessionOf = (sub: string) => `h.${btoa(JSON.stringify({ sub })).replace(/=+$/, "")}.s`;
const signedIn = (as = "user-a") => writeLocalSession(sessionOf(as), new Date(Date.now() + 30 * 24 * 3_600_000).toISOString());
const nothingSent = () => {
  expect(list).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(revoke).not.toHaveBeenCalled();
  expect(revokeMadeBy).not.toHaveBeenCalled();
};

beforeEach(() => {
  list.mockReset();
  create.mockReset();
  revoke.mockReset().mockResolvedValue(undefined);
  revokeMadeBy.mockReset().mockResolvedValue("revoked");
  vi.mocked(toast.error).mockReset();
  signedIn();
});

afterEach(() => {
  heldAttempts().forEach(releaseAttempt);
  clearLocalSession();
  sessionStorage.clear();
});

describe("issueApiKey: beginning an attempt", () => {
  it("names it apart from the keys there are, and gives it its own Idempotency-Key", async () => {
    list.mockResolvedValue(listing(summary("k1", "Build agent"), summary("k2", "CI")));
    const first = await beginAttempt(nameFor, ["workflow:read"]);
    const second = await beginAttempt(nameFor, ["workflow:read"]);

    expect(first.name).toBe("Build agent (2)");
    expect(first.idempotencyKey).toMatch(/^[0-9a-f]{32}$/);
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it("keeps it, never a key, before it is sent, with who began it, so a page that closes first leaves it to settle", async () => {
    list.mockResolvedValue(listing(summary("k1", "CI")));
    const begun = await beginAttempt(nameFor, ["workflow:read"]);
    expect(kept()).toEqual({ [begun.idempotencyKey]: { name: "Build agent", scopes: ["workflow:read"], user: "user-a" } });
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

  it.each([
    ["it", "revoked"],
    ["it, already revoked,", "none"],
  ] as const)(
    "revokes the key a lost answer made by the Idempotency-Key that made %s never by its name, then makes a fresh one under a new Idempotency-Key",
    async (_, revoked) => {
      revokeMadeBy.mockResolvedValue(revoked);
      create.mockRejectedValueOnce(refusal(409, "answer_shown_once")).mockResolvedValueOnce(issued("fresh", "Build agent (2)"));
      list.mockResolvedValue(listing(summary("deliberate", "Build agent")));

      await keepAttempt(attempt());
      const outcome = await sendAttempt(attempt(), nameFor, noPause);

      expect(revokeMadeBy.mock.calls).toEqual([["idem-1"]]);
      expect(revoke).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({ kind: "issued", key: issued("fresh", "Build agent (2)"), attempt: { name: "Build agent (2)" } });
      expect(create.mock.calls[1][2]).not.toBe("idem-1");
      expect(Object.keys(kept())).toEqual([create.mock.calls[1][2]]);
    },
  );

  it("keeps the attempt to send again when revoking a lost key can't reach Sarati, making no fresh one", async () => {
    create.mockRejectedValue(refusal(409, "answer_shown_once"));
    revokeMadeBy.mockRejectedValue(DROPPED);
    await keepAttempt(attempt());
    expect(await sendAttempt(attempt(), nameFor, noPause)).toEqual({ kind: "unanswered", attempt: attempt() });
    expect(create).toHaveBeenCalledTimes(1);
    expect(Object.keys(kept())).toEqual(["idem-1"]);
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
  it("revokes the key a send that had no answer made, by its id, never showing it", async () => {
    create.mockResolvedValue(issued("made", "Build agent"));
    expect(await abandonAttempt(attempt(), noPause)).toBe("settled");
    expect(create).toHaveBeenCalledWith("Build agent", ["workflow:read"], "idem-1");
    expect(revoke.mock.calls).toEqual([["made"]]);
  });

  it("revokes the key an earlier send made by the Idempotency-Key that made it, never listing keys by name", async () => {
    create.mockRejectedValue(refusal(409, "answer_shown_once"));
    expect(await abandonAttempt(attempt(), noPause)).toBe("settled");
    expect(revokeMadeBy.mock.calls).toEqual([["idem-1"]]);
    expect(list).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });

  it.each([
    ["confirming it's you", refusal(403, "reauth_required")],
    ["a refusal", refusal(409, "no_personal_workspace")],
  ])("knows no key was made once Sarati answers with %s", async (_, error) => {
    create.mockRejectedValue(error);
    expect(await abandonAttempt(attempt(), noPause)).toBe("settled");
    expect(revoke).not.toHaveBeenCalled();
    expect(revokeMadeBy).not.toHaveBeenCalled();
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
    ["a key an earlier send made whose revoke fails", () => {
      create.mockRejectedValue(refusal(409, "answer_shown_once"));
      revokeMadeBy.mockRejectedValue(DROPPED);
    }],
  ])("says it could not settle it on %s", async (_, arrange) => {
    arrange();
    expect(await abandonAttempt(attempt(), noPause)).toBe("unsettled");
  });
});

describe("issueApiKey: settling an attempt no screen shows", () => {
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
    expect(toast.error).toHaveBeenCalledWith(...MAY_HAVE_MADE);
    expect(kept()).toEqual({});
  });

  it("keeps one it can't settle, saying nothing, when asked to keep it for its user's next sign-in", async () => {
    create.mockRejectedValue(DROPPED);
    await keepAttempt(attempt());
    await giveUpAttempt(attempt(), "keep");
    expect(toast.error).not.toHaveBeenCalled();
    expect(Object.keys(kept())).toEqual(["idem-1"]);
    expect(isHeld(attempt())).toBe(false);
  });

  it("keeps it, saying nothing, when the session ended, for the next signed-in page to settle", async () => {
    create
      .mockImplementationOnce(() => {
        clearLocalSession();
        return Promise.reject(refusal(401, "token_revoked"));
      })
      .mockResolvedValueOnce(issued("made", "Build agent"));
    await keepAttempt(attempt());
    await giveUpAttempt(attempt());
    expect(toast.error).not.toHaveBeenCalled();
    expect(Object.keys(kept())).toEqual(["idem-1"]);

    await giveUpAttempt(attempt());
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
    await settleUnshown(Promise.resolve({ kind: "issued", key: issued("late", "Build agent"), attempt: attempt() }));
    expect(revoke.mock.calls).toEqual([["late"]]);
    expect(create).not.toHaveBeenCalled();
    expect(kept()).toEqual({});
  });

  it("gives the attempt up when revoking a key that arrived late fails, revoking it by the Idempotency-Key that made it", async () => {
    revoke.mockRejectedValueOnce(DROPPED);
    create.mockRejectedValue(refusal(409, "answer_shown_once"));
    await keepAttempt(attempt());
    await settleUnshown(Promise.resolve({ kind: "issued", key: issued("late", "Build agent"), attempt: attempt() }));
    expect(revoke.mock.calls).toEqual([["late"]]);
    expect(revokeMadeBy.mock.calls).toEqual([["idem-1"]]);
    expect(kept()).toEqual({});
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ["went unanswered", { kind: "unanswered", attempt: attempt() }],
    ["was still in progress", { kind: "in_progress", attempt: attempt() }],
  ] as const)("gives up an attempt whose send %s once the screen is gone", async (_, outcome) => {
    create.mockResolvedValue(issued("made", "Build agent"));
    await settleUnshown(Promise.resolve(outcome));
    expect(create).toHaveBeenCalledWith("Build agent", ["workflow:read"], "idem-1");
    expect(revoke).toHaveBeenCalledWith("made");
  });

  it("settles an attempt a closed or reloaded page left, revoking the key it made", async () => {
    create.mockResolvedValue(issued("made", "Build agent"));
    leftBehind();
    await settleLeftoverAttempts();
    expect(create).toHaveBeenCalledWith("Build agent", ["workflow:read"], "idem-left");
    expect(revoke).toHaveBeenCalledWith("made");
    expect(kept()).toEqual({});
  });

  it("settles a leftover whose key was made long ago by the Idempotency-Key that made it, sparing a key of the same name made since", async () => {
    create.mockRejectedValue(refusal(409, "answer_shown_once"));
    leftBehind({ name: "CI deploy" });
    await settleLeftoverAttempts();
    expect(revokeMadeBy.mock.calls).toEqual([["idem-left"]]);
    expect(list).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
    expect(kept()).toEqual({});
    expect(toast.error).not.toHaveBeenCalled();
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

describe("issueApiKey: an attempt is sent only by its user's session", () => {
  it("leaves another user's leftover alone, never sending its Idempotency-Key, and settles it once its user signs in", async () => {
    create.mockResolvedValue(issued("made", "Build agent"));
    leftBehind({ idempotencyKey: "idem-a" });

    signedIn("user-b");
    await settleLeftoverAttempts();
    nothingSent();
    expect(toast.error).not.toHaveBeenCalled();
    expect(Object.keys(kept())).toEqual(["idem-a"]);

    signedIn("user-a");
    await settleLeftoverAttempts();
    expect(create).toHaveBeenCalledWith("Build agent", ["workflow:read"], "idem-a");
    expect(revoke).toHaveBeenCalledWith("made");
    expect(kept()).toEqual({});
  });

  it("gives nothing up under another user's session — no list, create or revoke — keeping the attempt for its user, saying nothing", async () => {
    create.mockRejectedValue(refusal(409, "answer_shown_once"));
    await keepAttempt(attempt());
    signedIn("user-b");
    expect(await abandonAttempt(attempt(), noPause)).toBe("unsettled");
    await giveUpAttempt(attempt());
    nothingSent();
    expect(toast.error).not.toHaveBeenCalled();
    expect(Object.keys(kept())).toEqual(["idem-1"]);
  });

  it("refuses Try again once someone else is signed in, sending nothing, naming the key it may have made and where it goes", async () => {
    create.mockRejectedValue(refusal(409, "answer_shown_once"));
    await keepAttempt(attempt());
    signedIn("user-b");
    expect(await sendAttempt(attempt(), nameFor, noPause)).toEqual({
      kind: "refused",
      code: SIGN_IN_CHANGED,
      message:
        "You’re signed in as someone else now, so nothing was sent — reload the page. If “Build agent” was made, it’s revoked when its account next signs in here, or revoke it in that account’s Settings › Keys.",
    });
    nothingSent();
    expect(Object.keys(kept())).toEqual(["idem-1"]);
  });

  it("refuses Try again once its user is signed out, sending nothing, never saying someone else signed in", async () => {
    await keepAttempt(attempt());
    clearLocalSession();
    expect(await sendAttempt(attempt(), nameFor, noPause)).toEqual({
      kind: "refused",
      code: SIGN_IN_CHANGED,
      message:
        "You’re signed out now, so nothing was sent — sign in again. If “Build agent” was made, it’s revoked when you next sign in here, or revoke it in Settings › Keys.",
    });
    nothingSent();
    expect(isHeld(attempt())).toBe(false);
    expect(Object.keys(kept())).toEqual(["idem-1"]);
  });

  it("lets go of the attempt it refused, so a page its user signs in to settles it at once", async () => {
    create.mockRejectedValueOnce(refusal(409, "answer_shown_once"));
    await keepAttempt(attempt());
    signedIn("user-b");
    await sendAttempt(attempt(), nameFor, noPause);
    expect(isHeld(attempt())).toBe(false);

    signedIn("user-a");
    await settleLeftoverAttempts();
    expect(revokeMadeBy.mock.calls).toEqual([["idem-1"]]);
    expect(kept()).toEqual({});
  });
});

describe("issueApiKey: waiting for this tab's own settling", () => {
  it("resolves only once a send whose screen is gone has revoked the key it made", async () => {
    const answer = Promise.withResolvers<KeyOutcome | null>();
    const order: string[] = [];
    revoke.mockImplementation(async (id) => void order.push(`revoked ${id}`));
    await keepAttempt(attempt());
    void settleUnshown(answer.promise);

    const waiting = settleLeftoverAttempts().then(() => void order.push("settled"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual([]);

    answer.resolve({ kind: "issued", key: issued("late", "Build agent"), attempt: attempt() });
    await waiting;
    expect(order).toEqual(["revoked late", "settled"]);
  });

  it("resolves only once a give-up already running has settled", async () => {
    const made = Promise.withResolvers<api.IssuedApiKey>();
    const order: string[] = [];
    create.mockReturnValueOnce(made.promise);
    revoke.mockImplementation(async (id) => void order.push(`revoked ${id}`));
    await keepAttempt(attempt());
    void giveUpAttempt(attempt());

    const waiting = settleLeftoverAttempts().then(() => void order.push("settled"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual([]);

    made.resolve(issued("made", "Build agent"));
    await waiting;
    expect(order).toEqual(["revoked made", "settled"]);
  });

  it("forgets a send that never began, with nothing to settle", async () => {
    await settleUnshown(Promise.reject(DROPPED));
    await settleLeftoverAttempts();
    expect(create).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });
});

describe("issueApiKey: settling before a sign-out", () => {
  it("lets a send under way end first, then revokes what this tab holds and a closed page left, keeping one it can't settle for its user's next sign-in, without a toast", async () => {
    const answer = Promise.withResolvers<KeyOutcome | null>();
    create.mockImplementation(async (_, __, key) => {
      if (key === "idem-1") return issued("held", "Build agent");
      throw DROPPED;
    });
    await keepAttempt(attempt());
    leftBehind();
    void trackSend(answer.promise);

    const settled = settleBeforeSignOut();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(create).not.toHaveBeenCalled();

    answer.resolve({ kind: "unanswered", attempt: attempt() });
    await settled;
    expect(create.mock.calls.map((call) => call[2]).sort()).toEqual(["idem-1", "idem-left"]);
    expect(revoke.mock.calls).toEqual([["held"]]);
    expect(Object.keys(kept())).toEqual(["idem-left"]);
    expect(isHeld(attempt())).toBe(false);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("waits out a send under way that fails, and does nothing while signed out", async () => {
    await keepAttempt(attempt());
    const failed = trackSend(Promise.reject(DROPPED));
    failed.catch(() => undefined);
    clearLocalSession();
    await settleBeforeSignOut();
    nothingSent();
    expect(Object.keys(kept())).toEqual(["idem-1"]);

    signedIn();
    create.mockResolvedValue(issued("made", "Build agent"));
    await settleBeforeSignOut();
    expect(revoke.mock.calls).toEqual([["made"]]);
    expect(kept()).toEqual({});
  });
});
