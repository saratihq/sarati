import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as here from "@/api/client";
import { renameEnvironment } from "@/api/environments";
import { RENEWAL_WAIT_MS, resumeSession } from "@/api/session";
import { webLocks } from "@/api/webLocks.testing";
import { LOCAL_SESSION_COOKIE, localSessionId, readLocalSession } from "@/lib/localSession";
import { pageLoads } from "@/lib/pageAccount";
import { onSessionsChanged } from "@/lib/sessionsChanged";

type Tab = typeof here;

/** Let everything already answered reach the page, and `ms` go by. */
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

/** A JWT-shaped access token of session `sid`, lapsing `inSeconds` from now. */
function tokenOf(sid: string, { sub = "u1", inSeconds = 600 } = {}): string {
  const claims = { sub, sid, method: "password", exp: Math.floor(Date.now() / 1000) + inSeconds };
  return `h.${btoa(JSON.stringify(claims)).replace(/=+$/, "")}.s`;
}

const sidOf = (token: string | undefined) => token && (JSON.parse(atob(token.split(".")[1]!)) as { sid: string }).sid;
const store = (token: string) => (document.cookie = `${LOCAL_SESSION_COOKIE}=${token}; Path=/`);
const answer = (status: number, body: unknown = null) => new Response(JSON.stringify(body), { status });
const refusal = (code: string) => answer(401, { detail: code, code });
const grantOf = (token: string, extra = {}) => ({
  token,
  expires_at: "x",
  session_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  ...extra,
});

/** A service whose one session goes by `live`, this browser holding its refresh cookie, and where Pat may sign in as session `t`; `held` keeps the answers of a path until let go. */
function service(live: string) {
  const state = { live, cookie: live, ran: [] as string[], asked: [] as string[], door: "token_rejected" };
  const gates = new Map<string, Promise<void>>();
  const act = (extra = {}) => {
    state.live = `${state.live}'`;
    return answer(200, grantOf(tokenOf(state.live), extra));
  };
  // A renewal and an act bring a cookie; Pat's own renewal, Pat's.
  const keeps = (path: string, live: string) => {
    if (path === "/auth/session/refresh") return state.cookie === "t" ? "t" : live;
    return path === RESET || ACTS.some(([, act]) => act === path) ? live : null;
  };
  const handle = (path: string, token: string | undefined, sent: string | undefined): Response => {
    if (path === "/auth/session/refresh") {
      if (state.cookie === "t") return answer(200, grantOf(tokenOf("t", { sub: "pat", inSeconds: 601 })));
      return state.cookie === state.live ? answer(200, grantOf(tokenOf(state.live, { inSeconds: 601 }))) : refusal("session_ended");
    }
    if (path === "/auth/session/sign-out") {
      if ((sent ?? sidOf(token)) === state.live) state.live = "nobody";
      return new Response(null, { status: 204 });
    }
    if (path === "/auth/local/login") return answer(200, grantOf(tokenOf("t", { sub: "pat" })));
    const sid = sidOf(token);
    if (sid !== state.live && sid !== "t") return refusal(state.door);
    state.ran.push(path);
    if (path === "/account/password" || path.endsWith("/link")) return act();
    if (path === RESET) return act();
    if (path === "/account/sessions/revoke-others") return act({ revoked: 2 });
    if (path === "/account/two-step/totp/confirm") return act({ backup_codes: ["AAAA"] });
    if (path === "/account/two-step") return refusal("session_ended");
    return answer(200, { ok: true });
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const path = url.replace(/^.*\/api/, "");
      state.asked.push(path);
      const bearer = (init.headers as Record<string, string> | undefined)?.Authorization?.replace("Bearer ", "");
      const withCookie = init.credentials !== "omit";
      const res = handle(path, bearer, withCookie ? state.cookie : undefined);
      const brings = !res.ok || !withCookie ? null : path === "/auth/session/sign-out" ? "none" : path === "/auth/local/login" ? "t" : keeps(path, state.live);
      const cancelled = new Promise<never>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error));
      });
      await Promise.race([gates.get(path), cancelled]);
      // The browser takes the cookie as the answer lands, and none from a request it has cancelled.
      if (brings) state.cookie = brings;
      return res;
    }),
  );
  const held = (path: string) => {
    let letGo = () => undefined as void;
    gates.set(path, new Promise<void>((resolve) => (letGo = resolve)));
    return () => (gates.delete(path), letGo());
  };
  return { state, held };
}

const realLocation = window.location;
let there: Tab;
let navigatedTo: string[];
let reloads: number;

beforeEach(async () => {
  store(tokenOf("s"));
  pageLoads();
  vi.resetModules();
  there = await import("@/api/client");
  vi.useFakeTimers();
  // `AbortSignal.timeout` keeps its own clock, which fake timers do not move.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const limit = new AbortController();
    setTimeout(() => limit.abort(new DOMException("late", "TimeoutError")), ms);
    return limit.signal;
  });
  navigatedTo = [];
  reloads = 0;
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: {
      origin: realLocation.origin,
      protocol: realLocation.protocol,
      href: realLocation.href,
      assign: (url: string) => void navigatedTo.push(url),
      reload: () => void (reloads += 1),
    },
  });
  store(tokenOf("s"));
});

afterEach(() => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: realLocation });
  document.cookie = `${LOCAL_SESSION_COOKIE}=; Path=/; Max-Age=0`;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const changePassword = (tab: Tab) => tab.changePassword({ new_password: "a-new-passphrase" });
const RESET = "/auth/local/password-reset/complete";
/** Nothing came of `work`, not even an error, and its page loads again, once. */
async function neverHeard(work: Promise<unknown>): Promise<void> {
  expect(await Promise.race([settled(work), pass(60_000).then(() => "nothing")])).toBe("nothing");
  expect([reloads, navigatedTo]).toEqual([1, []]);
}
const settled = <T>(work: Promise<T>) => work.then((value) => ({ value }), (error: unknown) => ({ error: error as here.ApiError }));

const ACTS: [string, string, (tab: Tab) => Promise<unknown>, unknown][] = [
  ["changing the password", "/account/password", changePassword, undefined],
  ["signing out every other device", "/account/sessions/revoke-others", (tab) => tab.endOtherSessions(), { revoked: 2 }],
  ["turning two-step on", "/account/two-step/totp/confirm", (tab) => tab.confirmTwoStep("123456"), { backup_codes: ["AAAA"] }],
  ["disconnecting a provider", "/auth/github/link", (tab) => tab.unlinkProvider("github"), undefined],
];

/** Both tabs share one window here, so what one stores is heard as another tab's, a few milliseconds on. */
function tabsHearEachOther(): void {
  const keep = window.localStorage.setItem;
  vi.spyOn(window.localStorage, "setItem").mockImplementation((key, newValue) => {
    keep(key, newValue);
    setTimeout(() => window.dispatchEvent(new StorageEvent("storage", { key, newValue })), 5);
  });
}

const patSignsIn = (tab: Tab) => tab.localLogin("pat@check.example", "a-passphrase");

/** Whether `tab` is Pat's, whose session still renews and is asked for by name. */
async function stillPats(tab: Tab): Promise<boolean> {
  store(tokenOf("t", { sub: "pat", inSeconds: 60 }));
  await tab.request("/workflows");
  return localSessionId() === "t";
}

describe.each(ACTS)("%s", (_name, path, act, says) => {
  it("stores the new token, tells every tab, and a save another tab sent meanwhile is made once", async () => {
    webLocks();
    const { state, held } = service("s");
    const heard = vi.fn();
    const stop = onSessionsChanged(heard);
    const letGo = held(path);
    const acting = act(here);
    await pass();
    const saving = there.request("/workflows/w/commit", { method: "POST" });
    await pass(3_000);
    expect(state.asked).toEqual([path, "/workflows/w/commit"]);

    letGo();
    if (says) await expect(acting).resolves.toMatchObject(says);
    await acting;
    await expect(saving).resolves.toEqual({ ok: true });
    expect(state.ran).toEqual([path, "/workflows/w/commit"]);
    expect(state.asked).not.toContain("/auth/session/refresh");
    expect(localSessionId()).toBe("s'");
    expect(heard).toHaveBeenCalledTimes(1);
    expect(navigatedTo).toEqual([]);
    stop();
  });

  it("still answers, and signs nobody out, when the browser's storage is full", async () => {
    webLocks();
    service("s");
    const heard = vi.fn();
    const stop = onSessionsChanged(heard);
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const done = await act(here);
    if (says) expect(done).toMatchObject(says);
    expect(localSessionId()).toBe("s'");
    expect(heard).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe("a request refused for its access token", () => {
  it.each(["token_expired", "token_rejected"])("as %s is sent once more, whatever it does, and signs out when refused again", async (door) => {
    const { state } = service("s");
    state.door = door;
    store(tokenOf("before"));
    await expect(here.request("/runs", { method: "POST" })).resolves.toEqual({ ok: true });
    expect(state.asked).toEqual(["/runs", "/auth/session/refresh", "/runs"]);
    expect(state.ran).toEqual(["/runs"]);

    const refusing = vi.fn(async (url: string) =>
      url.endsWith("/refresh") ? answer(200, grantOf(tokenOf("s", { inSeconds: 700 }))) : refusal(door),
    );
    vi.stubGlobal("fetch", refusing);
    await expect(here.request("/runs", { method: "POST" })).rejects.toMatchObject({ status: 401, code: door });
    expect(refusing).toHaveBeenCalledTimes(3);
    expect(readLocalSession()).toBeNull();
    expect(navigatedTo).toEqual(["/login"]);
  });

  it("is sent once more from the environments page, and by a form that shows its own 401", async () => {
    const { state } = service("s");
    store(tokenOf("before"));
    await renameEnvironment("e1", "qa");
    expect(state.ran).toEqual(["/environments/e1"]);
    store(tokenOf("before"));
    await here.request("/auth/session/reverify", { method: "POST" }, { redirectOn401: false });
    expect(state.ran).toEqual(["/environments/e1", "/auth/session/reverify"]);
  });

  it("is never sent as another account that signed in here meanwhile, whose session is left alone", async () => {
    const { state } = service("t");
    const other = tokenOf("t", { sub: "u2" });
    const late = here.request("/workflows/w/commit", { method: "POST" });
    store(other);
    await neverHeard(late);
    expect(state.ran).toEqual([]);
    expect(readLocalSession()).toBe(other);
  });
});

it("a 401 to a request sent as the session before leaves the one this browser holds since alone", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => answer(401, { detail: "Not now" })));
  const late = settled(here.request("/workflows"));
  store(tokenOf("t"));
  expect(await late).toMatchObject({ error: { status: 401 } });
  expect(localSessionId()).toBe("t");
  expect(navigatedTo).toEqual([]);
});

it("a request a handler refused because the session got its new id then is not sent again, and nobody is signed out", async () => {
  webLocks();
  const { state, held } = service("s");
  const turningOff = settled(there.turnOffTwoStep({ totp: "123456" }));
  const letGo = held("/account/password");
  const acting = changePassword(here);
  await pass();
  letGo();
  await acting;
  const { error } = (await turningOff) as { error: here.ApiError };
  expect(error).toMatchObject({ status: 401, message: expect.stringContaining("Try again") as string });
  expect(error.code).toBeUndefined();
  expect(state.ran.filter((path) => path === "/account/two-step")).toHaveLength(1);
  expect(localSessionId()).toBe("s'");
  expect(navigatedTo).toEqual([]);
});

describe("an act and a renewal", () => {
  it("take turns across tabs: the act waits for the renewal, and goes out with the token it brought", async () => {
    webLocks();
    const { state, held } = service("s");
    store(tokenOf("s", { inSeconds: 60 }));
    const letGo = held("/auth/session/refresh");
    const reading = there.request("/workflows");
    await pass();
    const acting = changePassword(here);
    await pass(5_000);
    expect(state.asked).toEqual(["/auth/session/refresh"]);
    letGo();
    await Promise.all([reading, acting]);
    expect(state.asked.filter((path) => path.endsWith("/refresh"))).toHaveLength(1);
    expect(localSessionId()).toBe("s'");
  });

  it("whose own token is about to lapse, or refused, is renewed by the act, which never waits for itself", async () => {
    webLocks();
    const { state } = service("s");
    store(tokenOf("s", { inSeconds: 60 }));
    await changePassword(here);
    expect(state.asked).toEqual(["/auth/session/refresh", "/account/password"]);

    store(tokenOf("before"));
    await changePassword(here);
    expect(state.asked.slice(2)).toEqual(["/account/password", "/auth/session/refresh", "/account/password"]);
    expect(localSessionId()).toBe("s''");
  });

  it("with no answer for ten seconds: the act is not sent and says so, and a sign-out never waits for it", async () => {
    webLocks();
    const { state, held } = service("s");
    store(tokenOf("s", { inSeconds: 60 }));
    const letGo = held("/auth/session/refresh");
    void settled(there.request("/workflows"));
    await pass();
    const acting = settled(changePassword(here));
    await pass(RENEWAL_WAIT_MS);
    expect(await acting).toMatchObject({ error: { message: expect.stringContaining("Can't reach the Sarati server") as string } });
    expect(state.asked).not.toContain("/account/password");

    const leaving = here.signOut();
    await pass();
    await leaving;
    expect(state.asked).toContain("/auth/session/sign-out");
    expect(navigatedTo).toEqual(["/login"]);
    letGo();
  });
});

it("a sign-out in one tab while another's act is under way ends the session under its new id", async () => {
  webLocks();
  const { state, held } = service("s");
  const letGo = held("/account/password");
  const acting = changePassword(here);
  await pass();
  const leaving = there.signOut();
  await pass(2_000);
  expect(state.asked).toEqual(["/account/password"]);
  letGo();
  await Promise.all([acting, leaving]);
  expect(state.live).toBe("nobody");
  expect(readLocalSession()).toBeNull();
});

it("a sign-out waits for no act that is itself still waiting for a renewal", async () => {
  webLocks();
  const { state, held } = service("s");
  store(tokenOf("s", { inSeconds: 60 }));
  const letGo = held("/auth/session/refresh");
  void settled(there.request("/workflows"));
  void settled(changePassword(here));
  await pass(3_000);
  const leaving = there.signOut();
  await pass();
  expect(state.asked).toEqual(["/auth/session/refresh", "/auth/session/sign-out"]);
  await leaving;
  letGo();
  await pass();
  expect(readLocalSession()).toBeNull();
});

/** `act` under way in one tab, its answer held, with storage off, so neither tab hears the other. */
async function unheard(path: string, act: (tab: Tab) => Promise<unknown>) {
  webLocks();
  vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
    throw new DOMException("off", "SecurityError");
  });
  const { state, held } = service("s");
  const letGo = held(path);
  const acting = settled(act(here));
  await pass(1_000);
  // This window's own events are the other tab's in a browser, which would not hear them.
  vi.spyOn(window, "dispatchEvent").mockImplementation(() => true);
  return { state, letGo, acting };
}

describe.each(ACTS)("%s in one tab, its answer sixteen seconds late", (_name, path, act) => {
  it("a sign-out in another waits ten seconds for it, then signs this browser out for good, whatever the answer brings", async () => {
    webLocks();
    tabsHearEachOther();
    const { state, held } = service("s");
    const letGo = held(path);
    const acting = settled(act(here));
    await pass(1_000);
    const leaving = there.signOut();
    await pass(RENEWAL_WAIT_MS - 1);
    expect(state.asked).toEqual([path]);
    await pass(1);
    await leaving;
    expect(state.asked).toEqual([path, "/auth/session/sign-out"]);
    expect([readLocalSession(), state.cookie]).toEqual([null, "none"]);

    await pass(5_000);
    letGo();
    await pass(60_000);
    expect([readLocalSession(), state.cookie]).toEqual([null, "none"]);
    expect(await acting).toMatchObject({ error: { message: expect.stringMatching(/signed out before Sarati answered.*may have gone through/) } });
  });

  it.each([
    ["once this account signed out there", true],
    ["without a sign-out first", false],
  ])("somebody else who signs in in another, %s, stays signed in past it", async (_how, signsOut) => {
    webLocks();
    tabsHearEachOther();
    const { state, held } = service("s");
    const letGo = held(path);
    const acting = settled(act(here));
    await pass(1_000);
    if (signsOut) void there.signOut();
    await pass(RENEWAL_WAIT_MS + 1_000);
    await patSignsIn(there);
    await pass(4_000);
    letGo();
    await pass(60_000);
    expect([localSessionId(), state.cookie]).toEqual(["t", "t"]);
    expect(await acting).toMatchObject({ error: { message: expect.stringMatching(/may have gone through/) } });
    pageLoads();
    for (const tab of [here, there]) expect(await stillPats(tab)).toBe(true);
    expect(state.cookie).toBe("t");
  });

  it("with storage off, so no tab hears another, its answer after a sign-out is not taken up, and its session ends", async () => {
    const { state, letGo, acting } = await unheard(path, act);
    void there.signOut();
    await pass(RENEWAL_WAIT_MS);
    expect(state.live).toBe("s'");
    letGo();
    await pass(1_000);
    expect([readLocalSession(), state.live]).toEqual([null, "nobody"]);
    expect(await acting).toMatchObject({ error: { message: expect.stringContaining("signed out before Sarati answered") } });
    const resumed = resumeSession();
    await pass();
    expect([await resumed, readLocalSession()]).toEqual(["none", null]);
  });

  it.each([
    ["and its session ends", false],
    ["not even when that session can't be ended", true],
  ])("with storage off, somebody else who signed in meanwhile never goes on as this account, %s", async (_how, offline) => {
    const { state, letGo } = await unheard(path, act);
    await patSignsIn(there);
    if (offline) {
      const reach = globalThis.fetch;
      vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
        url.endsWith("/sign-out") ? Promise.reject(new TypeError("Failed to fetch")) : reach(url, init),
      );
    }
    letGo();
    await pass(1_000);
    expect([localSessionId(), state.cookie, state.live]).toEqual(["t", "s'", offline ? "s'" : "nobody"]);
    store(tokenOf("t", { sub: "pat", inSeconds: 60 }));
    await settled(there.request("/workflows"));
    expect(readLocalSession()).toBeNull();
    expect(state.ran).toEqual([path]);
  });
});

describe("on a page that has seen somebody else sign in here, and is loading again as theirs", () => {
  /** `act` answered in `here` only once Pat has signed in in `there` and `here` has noticed. */
  const answeredTooLate = async (path: string, act: (tab: Tab) => Promise<unknown>) => {
    const { state, letGo, acting } = await unheard(path, act);
    await patSignsIn(there);
    void here.request("/workflows");
    await pass();
    expect(reloads).toBe(1);
    letGo();
    return { state, acting };
  };

  it.each(ACTS)("%s, once answered, leaves no session of this account behind, and nothing is said", async (_name, path, act) => {
    const { state, acting } = await answeredTooLate(path, act);
    await neverHeard(acting);
    expect([localSessionId(), state.live]).toEqual(["t", "nobody"]);
    const ending = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/sign-out"));
    // Outlives the page, whose load would cut it off.
    expect(ending?.[1]).toMatchObject({ credentials: "omit", keepalive: true });
  });

  it("a password reset, once answered, signs this browser in whole: its token and its cookie are one session's", async () => {
    const { state, acting } = await answeredTooLate(RESET, (tab) => tab.completePasswordReset("c", "123456", "a-new-passphrase"));
    await pass();
    expect([localSessionId(), state.cookie, state.live]).toEqual(["s'", "s'", "s'"]);
    expect(await acting).toHaveProperty("value");
  });
});

it("a sign-out cancels another tab's act before it asks the service, so the act's cookie never lands after it", async () => {
  webLocks();
  tabsHearEachOther();
  const { state, held } = service("s");
  const answerAct = held("/account/password");
  const answerSignOut = held("/auth/session/sign-out");
  void settled(changePassword(here));
  await pass(1_000);
  const leaving = there.signOut();
  await pass(RENEWAL_WAIT_MS + 100);
  answerAct();
  await pass(100);
  expect([localSessionId(), state.cookie]).toEqual(["s", "s"]);
  answerSignOut();
  await leaving;
  expect([readLocalSession(), state.cookie]).toEqual([null, "none"]);
});

it("an act another tab begins while a sign-out is on its way never signs the browser back in", async () => {
  tabsHearEachOther();
  const { state, held } = service("s");
  const answerAct = held("/account/password");
  const reach = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/auth/session/sign-out")) await new Promise((resolve) => setTimeout(resolve, 500));
    return reach(url, init);
  });
  const leaving = there.signOut();
  await pass(200);
  void settled(changePassword(here));
  await pass(300);
  await leaving;
  expect(state.asked).toEqual(["/account/password", "/auth/session/sign-out"]);
  await pass(1_000);
  answerAct();
  await pass(1_000);
  expect([readLocalSession(), state.cookie]).toEqual([null, "none"]);
});

it("a sign-out in the tab of an act under way ends the act too", async () => {
  webLocks();
  const { state, held } = service("s");
  const letGo = held("/account/password");
  const acting = settled(changePassword(here));
  await pass(1_000);
  void here.signOut();
  await pass(RENEWAL_WAIT_MS);
  letGo();
  await pass(1_000);
  expect([readLocalSession(), state.cookie]).toEqual([null, "none"]);
  expect(await acting).toHaveProperty("error");
});

it("an act still waiting for its turn when somebody else signs in is never sent as them", async () => {
  webLocks();
  tabsHearEachOther();
  const { state, held } = service("s");
  store(tokenOf("s", { inSeconds: 60 }));
  const letGo = held("/auth/session/refresh");
  void settled(there.request("/workflows"));
  await pass(1_000);
  const acting = changePassword(here);
  await pass(1_000);
  document.cookie = `${LOCAL_SESSION_COOKIE}=; Path=/; Max-Age=0`;
  await patSignsIn(there);
  letGo();
  await neverHeard(acting);
  expect(state.asked).not.toContain("/account/password");
  expect(localSessionId()).toBe("t");
});

it("an act's answer is taken up when another tab only renewed or confirmed meanwhile", async () => {
  tabsHearEachOther();
  const { held } = service("s");
  const letGo = held("/account/password");
  const acting = settled(changePassword(here));
  await pass(1_000);
  store(tokenOf("s", { inSeconds: 601 }));
  window.localStorage.setItem("sarati:sessions-changed", "1");
  await pass(1_000);
  letGo();
  await pass();
  expect(await acting).toEqual({ value: undefined });
  expect(localSessionId()).toBe("s'");
});

describe("without Web Locks, over plain http", () => {
  it("a tab refused while another's act is answered waits a second for its token before it calls the session over", async () => {
    const { state, held } = service("s");
    const letGo = held("/account/password");
    const acting = changePassword(here);
    await pass();
    const saving = there.request("/workflows/w/commit", { method: "POST" });
    await pass(900);
    letGo();
    await acting;
    await pass(100);
    await expect(saving).resolves.toEqual({ ok: true });
    expect(state.ran).toEqual(["/account/password", "/workflows/w/commit"]);
    expect(navigatedTo).toEqual([]);

    state.live = "someone else's";
    const over = settled(here.request("/workflows"));
    await pass(999);
    expect(readLocalSession()).not.toBeNull();
    await pass(1);
    expect(await over).toMatchObject({ error: { status: 401 } });
    expect(navigatedTo).toEqual(["/login"]);
  });
});

it("a decision sent later goes with its account's token of now, and never with another account's", async () => {
  const { state } = service("s");
  const decided = await here.currentSender();
  await changePassword(here);
  await here.sendRunEvent("r", { topic: "approval" }, { as: decided });
  expect(state.ran).toEqual(["/account/password", "/runs/r/events"]);
  expect(state.asked).toHaveLength(2);

  store(tokenOf("t", { sub: "u2" }));
  await neverHeard(here.sendRunEvent("r", { topic: "approval" }, { as: decided }));
  expect(state.ran).toHaveLength(2);
  expect(localSessionId()).toBe("t");
});
