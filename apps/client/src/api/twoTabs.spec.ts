import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGN_IN_DEADLINE_MS } from "@/api/client";
import { RENEWAL_RESEND_MS, RENEWAL_WAIT_MS } from "@/api/session";
import { webLocks } from "@/api/webLocks.testing";
import { LOCAL_SESSION_COOKIE, localSessionId, readLocalSession } from "@/lib/localSession";

type Tab = typeof import("@/api/client");

const REFRESH = "/auth/session/refresh";
const REVERIFY = "/auth/session/reverify";
const PROVIDER_REVERIFY = "/auth/google/reverify/complete";
const LOGIN = "/auth/local/login";
const SIGN_OUT = "/auth/session/sign-out";
const END_OTHERS = "/account/sessions/revoke-others";
/** How long the service answers a secret just rotated away. */
const GRACE_MS = 30_000;

const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function tokenOf(sid: string, inSeconds: number): string {
  const claims = { sub: sid === "t" ? "pat" : "u1", sid, method: "password", exp: Math.floor(Date.now() / 1000) + inSeconds };
  return `h.${btoa(JSON.stringify(claims)).replace(/=+$/, "")}.s`;
}

const store = (token: string) => (document.cookie = `${LOCAL_SESSION_COOKIE}=${token}; Path=/`);
const signedOut = () => (document.cookie = `${LOCAL_SESSION_COOKIE}=; Path=/; Max-Age=0`);

interface Row {
  current: string;
  previous: string | null;
  rotatedAt: number;
  ended: string | null;
}

/** One browser, its refresh cookie shared by every tab, and a service that keeps sessions by session-store.ts's rules. A request is handled as it arrives; `hold` keeps a path's answer on its way, `cut` its body, until let go; `stick` keeps its next one for good. */
function browserAndService() {
  const rows = new Map<string, Row>([["s", { current: "s.0", previous: null, rotatedAt: 0, ended: null }]]);
  const state = { cookie: "s.0", asked: [] as string[], rows, renews: true, confirms: true, lapsed: false };
  const holding = new Map<string, Promise<void>>();
  const cutting = new Map<string, Promise<void>>();
  const sticking = new Set<string>();
  let made = 0;

  const grant = (sid: string, cookie: string | null) => ({
    status: 200,
    cookie,
    body: { token: tokenOf(sid, 600 + ++made), expires_at: "x", session_expires_at: new Date(Date.now() + 86_400_000).toISOString() },
  });
  const over = { status: 401, cookie: null, body: { detail: "Your session has ended", code: "session_ended" } };

  const refresh = (presented: string) => {
    state.lapsed = false;
    const sid = presented.split(".")[0]!;
    const row = rows.get(sid);
    if (!row || row.ended) return over;
    if (presented === row.current) {
      Object.assign(row, { previous: row.current, current: `${row.current}+`, rotatedAt: Date.now() });
      return grant(sid, row.current);
    }
    if (presented === row.previous && Date.now() - row.rotatedAt <= GRACE_MS) {
      return grant(sid, row.current === `${presented}+` ? row.current : null);
    }
    row.ended = "refresh_reuse";
    return over;
  };
  const confirm = (sid: string) => {
    const row = rows.get(sid)!;
    Object.assign(row, { previous: row.current, current: `${sid}.confirmed${++made}`, rotatedAt: Date.now() });
    return grant(sid, row.current);
  };
  /** The kept session goes on under a new id and cookie. */
  const endOthers = (sid: string) => {
    rows.get(sid)!.ended = "sign_out_others";
    const next = `${sid}'`;
    rows.set(next, { current: `${next}.0`, previous: null, rotatedAt: 0, ended: null });
    return grant(next, `${next}.0`);
  };
  const signIn = () => {
    rows.set("t", { current: "t.0", previous: null, rotatedAt: 0, ended: null });
    return grant("t", "t.0");
  };
  const handle = (path: string, token: string | undefined) => {
    if (path === REFRESH) return state.renews ? refresh(state.cookie) : { status: 503, cookie: null, body: { detail: "Unavailable" } };
    if (path === LOGIN) return signIn();
    if (path === SIGN_OUT) {
      const row = rows.get(state.cookie.split(".")[0]!);
      if (row) row.ended ??= "signed_out";
      return { status: 204, cookie: "none", body: null };
    }
    const sid = (JSON.parse(atob(token!.split(".")[1]!)) as { sid: string }).sid;
    if (rows.get(sid)?.ended) return { status: 401, cookie: null, body: { detail: "Rejected", code: "token_rejected" } };
    if (state.lapsed) return { status: 401, cookie: null, body: { detail: "Expired", code: "token_expired" } };
    if (path === END_OTHERS) return endOthers(sid);
    if (path === REVERIFY && !state.confirms) return { status: 401, cookie: null, body: { detail: "Wrong password", code: "invalid_credentials" } };
    return path === REVERIFY || path === PROVIDER_REVERIFY ? confirm(sid) : { status: 200, cookie: null, body: { ok: true } };
  };

  const fetchMock = vi.fn((url: string, init: RequestInit) => {
    const path = url.replace(/^.*\/api/, "");
    state.asked.push(path);
    const token = (init.headers as Record<string, string> | undefined)?.Authorization?.replace("Bearer ", "");
    const answered = handle(path, token);
    const held = sticking.delete(path) ? new Promise<void>(() => undefined) : holding.get(path);
    const cut = cutting.get(path);
    return new Promise<Response>((resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error));
      void Promise.resolve(held).then(() => {
        if (init.signal?.aborted) return;
        // The browser keeps the cookie as the answer's head lands, before any page reads its body.
        if (answered.cookie) state.cookie = answered.cookie;
        const res = new Response(answered.status === 204 ? null : JSON.stringify(answered.body), { status: answered.status });
        const text = res.text.bind(res);
        res.text = async () => (await cut, text());
        resolve(res);
      });
    });
  });
  vi.stubGlobal("fetch", fetchMock);

  const until = (gates: Map<string, Promise<void>>) => (path: string) => {
    let letGo = () => undefined as void;
    gates.set(path, new Promise<void>((resolve) => (letGo = resolve)));
    return () => (gates.delete(path), letGo());
  };
  return { state, hold: until(holding), cut: until(cutting), stick: (path: string) => void sticking.add(path) };
}

const settled = (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as Error);

/** Whether the session this browser is signed in to still renews, nine minutes from now and long past the grace. */
async function livesOn(tab: Tab): Promise<boolean> {
  await pass(9 * 60_000);
  store(tokenOf(localSessionId()!, 60));
  void settled(tab.request("/workflows"));
  await pass();
  return readLocalSession() !== null;
}

let here: Tab;
let there: Tab;

async function openTab(): Promise<Tab> {
  vi.resetModules();
  return import("@/api/client");
}

beforeEach(async () => {
  here = await openTab();
  there = await openTab();
  vi.useFakeTimers();
  // `AbortSignal.timeout` keeps its own clock, which fake timers do not move.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const limit = new AbortController();
    setTimeout(() => limit.abort(new DOMException("late", "TimeoutError")), ms);
    return limit.signal;
  });
  // Both tabs share one window here, so what one stores is heard as another tab's, a few milliseconds on.
  const keep = window.localStorage.setItem;
  vi.spyOn(window.localStorage, "setItem").mockImplementation((key, newValue) => {
    keep(key, newValue);
    setTimeout(() => window.dispatchEvent(new StorageEvent("storage", { key, newValue })), 5);
  });
  store(tokenOf("s", 60));
});

afterEach(() => {
  signedOut();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const CONFIRMS: [string, string, (tab: Tab) => Promise<void>][] = [
  ["by the password", REVERIFY, (tab) => tab.reverifyPassword("a-passphrase")],
  ["by a code", REVERIFY, (tab) => tab.reverifySecondFactor({ totp: "123456" })],
  ["by a provider", PROVIDER_REVERIFY, (tab) => tab.completeProviderReverify("google", { code: "c", state: "s", binding: "b" })],
];

describe.each([
  ["with Web Locks", webLocks],
  ["without them, over plain http", () => vi.stubGlobal("navigator", {})],
])("a renewal held up in one tab, %s", (_where, locks) => {
  it.each(CONFIRMS)("never ends the session another tab confirms %s", async (_how, _path, confirm) => {
    locks();
    const { state, hold } = browserAndService();
    const letGo = hold(REFRESH);
    void settled(there.request("/workflows"));
    await pass(1_000);

    let refused = settled(confirm(here));
    await pass(RENEWAL_WAIT_MS + 4_000);
    letGo();
    await pass();
    // Not sent while the renewal had no answer: confirmed at the next try.
    if (await refused) refused = settled(confirm(here));
    await pass();
    expect(await refused).toBeNull();
    expect(state.cookie).toBe(state.rows.get("s")!.current);
    expect(await livesOn(here)).toBe(true);
    expect(state.rows.get("s")!.ended).toBeNull();
  });

  it("never takes back the cookie of a session signed in to in another tab", async () => {
    locks();
    const { state, hold } = browserAndService();
    const letGo = hold(REFRESH);
    void settled(there.request("/workflows"));
    await pass(1_000);
    signedOut();
    void settled(here.localLogin("pat@check.example", "a-passphrase"));
    await pass(3_000);
    expect(localSessionId()).toBe("t");
    letGo();
    await pass();
    expect(state.cookie).toBe("t.0");
    expect(await livesOn(there)).toBe(true);
  });
});

describe.each([
  ["with Web Locks", webLocks],
  ["without them, over plain http", () => vi.stubGlobal("navigator", {})],
])("a confirmation answered late, %s", (_where, locks) => {
  const lateConfirmation = async (path: string, confirm: (tab: Tab) => Promise<void>) => {
    locks();
    const { origin, protocol, href } = window.location;
    vi.stubGlobal("location", { origin, protocol, href, assign: () => undefined });
    const service = browserAndService();
    store(tokenOf("s", 600));
    const letGo = service.hold(path);
    const confirming = settled(confirm(here));
    await pass(1_000);
    return { ...service, letGo, confirming };
  };

  it.each(CONFIRMS)("%s, never signs a browser back in that signed out meanwhile", async (_how, path, confirm) => {
    const { state, letGo, confirming } = await lateConfirmation(path, confirm);
    void there.signOut();
    await pass(RENEWAL_WAIT_MS + 4_000);
    expect(readLocalSession()).toBeNull();
    letGo();
    await pass(60_000);
    expect([readLocalSession(), state.cookie, state.rows.get("s")!.ended]).toEqual([null, "none", "signed_out"]);
    expect(String(await confirming)).toContain("signed out before Sarati answered");
  });

  it.each(CONFIRMS)("%s, leaves somebody else signed in who signed in meanwhile without a sign-out first", async (_how, path, confirm) => {
    const { state, letGo, confirming } = await lateConfirmation(path, confirm);
    await there.localLogin("pat@check.example", "a-passphrase");
    await pass(3_000);
    letGo();
    await pass(60_000);
    expect([localSessionId(), state.cookie]).toEqual(["t", "t.0"]);
    expect(String(await confirming)).toContain("signed in to another account before Sarati answered");
    expect(state.rows.get("s")!.ended).toBeNull();
    for (const tab of [here, there]) expect(await livesOn(tab)).toBe(true);
    expect(localSessionId()).toBe("t");
    expect(state.rows.get("t")!.ended).toBeNull();
  });
});

it.each(CONFIRMS)("a renewal answered while another tab still reads its confirmation %s never ends the session", async (_how, path, confirm) => {
  webLocks();
  const { state, hold, cut } = browserAndService();
  const answerRenewal = hold(REFRESH);
  void settled(there.request("/workflows"));
  await pass(1_000);
  const readRest = cut(path);
  const first = settled(confirm(here));
  await pass(RENEWAL_WAIT_MS + 1_000);
  answerRenewal();
  await pass();
  readRest();
  await pass();
  if (await first) void settled(confirm(here));
  await pass();
  expect(state.asked).toContain(path);
  expect(state.cookie).toBe(state.rows.get("s")!.current);
  expect(await livesOn(there)).toBe(true);
});

it.each(CONFIRMS)("waits ten seconds in all for a renewal without an answer, its own included, before a confirmation %s says so, sending nothing", async (_how, path, confirm) => {
  webLocks();
  const { state, stick } = browserAndService();
  stick(REFRESH);
  void settled(there.request("/workflows"));
  await pass(1_000);
  let said: Error | null = null;
  const first = settled(confirm(here)).then((error) => (said = error));
  await pass(RENEWAL_WAIT_MS - 1);
  expect(said).toBeNull();
  await pass(1);
  await first;
  expect(String(said)).toContain("Can't reach the Sarati server");
  expect(state.asked).not.toContain(path);

  // Pressed again, it goes out as soon as the renewal, asked again, has its answer.
  const again = settled(confirm(here));
  await pass(RENEWAL_RESEND_MS - RENEWAL_WAIT_MS - 1_000);
  expect(await again).toBeNull();
  expect(state.asked).toEqual([REFRESH, "/workflows", REFRESH, path]);
  expect(await livesOn(there)).toBe(true);
});

it("two tabs confirming at once take turns, so a late answer to the first never undoes the second", async () => {
  webLocks();
  const { state, hold } = browserAndService();
  store(tokenOf("s", 600));
  const letGo = hold(REVERIFY);
  const first = settled(there.reverifyPassword("a-passphrase"));
  await pass(1_000);
  const second = settled(here.reverifyPassword("a-passphrase"));
  await pass(5_000);
  expect(state.asked).toEqual([REVERIFY]);
  letGo();
  await pass();
  expect([await first, await second]).toEqual([null, null]);
  expect(state.cookie).toBe(state.rows.get("s")!.current);
  expect(await livesOn(there)).toBe(true);
});

it("a confirmation without an answer is given up after twenty seconds, lets the other tabs renew, and one made again keeps the session", async () => {
  webLocks();
  const { state, hold } = browserAndService();
  store(tokenOf("s", 600));
  const letGo = hold(REVERIFY);
  const given = settled(here.reverifyPassword("a-passphrase"));
  await pass();
  store(tokenOf("s", 60));
  void settled(there.request("/workflows"));
  await pass(SIGN_IN_DEADLINE_MS - 1);
  expect(state.asked).not.toContain(REFRESH);
  await pass(1);
  expect(String(await given)).toContain("Can't reach the Sarati server");
  expect(state.asked).toContain(REFRESH);
  const before = state.cookie;
  letGo();
  await pass();
  expect(state.cookie).toBe(before);

  const again = settled(here.reverifyPassword("a-passphrase"));
  await pass();
  expect(await again).toBeNull();
  expect(await livesOn(there)).toBe(true);
});

it("a confirmation renews its own lapsing token without waiting for itself", async () => {
  webLocks();
  const { state } = browserAndService();
  void settled(here.reverifyPassword("a-passphrase"));
  await pass();
  expect(state.asked).toEqual([REFRESH, REVERIFY]);
  expect(await livesOn(here)).toBe(true);
});

it("a confirmation goes out at once, by the token in hand, while the service can't renew it", async () => {
  webLocks();
  const { state } = browserAndService();
  state.renews = false;
  const confirmed = settled(here.reverifyPassword("a-passphrase"));
  await pass();
  expect(state.asked).toEqual([REFRESH, REVERIFY]);
  expect(await confirmed).toBeNull();
});

it("without Web Locks, a confirmation still waits for this tab's own renewal", async () => {
  vi.stubGlobal("navigator", {});
  const { state, hold } = browserAndService();
  const letGo = hold(REFRESH);
  const confirmed = settled(here.reverifyPassword("a-passphrase"));
  await pass(3_000);
  expect(state.asked).toEqual([REFRESH]);
  letGo();
  await pass();
  expect(await confirmed).toBeNull();
  expect(await livesOn(here)).toBe(true);
});

it("a refusal that takes longer than the wait for a renewal is still the one shown", async () => {
  webLocks();
  const { state, hold } = browserAndService();
  store(tokenOf("s", 600));
  state.confirms = false;
  const letGo = hold(REVERIFY);
  const refused = settled(here.reverifyPassword("not-it"));
  await pass(RENEWAL_WAIT_MS + 2_000);
  letGo();
  await pass();
  expect(String(await refused)).toContain("Wrong password");
});

describe.each(CONFIRMS)("a confirmation %s in one tab and signing out the other devices in another", (_how, path, confirm) => {
  it("take turns, whichever comes first, and the browser stays signed in under the new id", async () => {
    webLocks();
    const { state, hold } = browserAndService();
    store(tokenOf("s", 600));
    let letGo = hold(path);
    const confirmed = settled(confirm(there));
    await pass(1_000);
    const ended = settled(here.endOtherSessions());
    await pass(5_000);
    expect(state.asked).toEqual([path]);
    letGo();
    await pass();
    expect([await confirmed, await ended]).toEqual([null, null]);
    expect(state.cookie).toBe("s'.0");

    letGo = hold(END_OTHERS);
    const again = settled(here.endOtherSessions());
    await pass(1_000);
    const after = settled(confirm(there));
    await pass(5_000);
    letGo();
    await pass();
    expect([await again, await after]).toEqual([null, null]);
    expect(localSessionId()).toBe("s''");
    expect(state.cookie).toBe(state.rows.get("s''")!.current);
    expect(await livesOn(there)).toBe(true);
  });

  it("never undoes the new id by an answer fifteen seconds late: the other act isn't sent before it, and says so after ten", async () => {
    webLocks();
    const { state, hold } = browserAndService();
    store(tokenOf("s", 600));
    const letGo = hold(path);
    const confirmed = settled(confirm(there));
    await pass(1_000);
    const refused = settled(here.endOtherSessions());
    await pass(RENEWAL_WAIT_MS);
    expect(String(await refused)).toContain("Can't reach the Sarati server");
    expect(state.asked).toEqual([path]);
    await pass(4_000);
    letGo();
    await pass();
    expect(await confirmed).toBeNull();
    const again = settled(here.endOtherSessions());
    await pass();
    expect(await again).toBeNull();
    expect(state.cookie).toBe("s'.0");
    expect(await livesOn(there)).toBe(true);
  });
});

it("an act that ends the other sessions waits ten seconds in all for a renewal without an answer, its own included", async () => {
  webLocks();
  const { state, stick } = browserAndService();
  stick(REFRESH);
  const refused = settled(here.endOtherSessions());
  let over = false;
  void refused.then(() => (over = true));
  await pass(RENEWAL_WAIT_MS - 1);
  expect(over).toBe(false);
  await pass(1);
  expect(String(await refused)).toContain("Can't reach the Sarati server");
  expect(state.asked).toEqual([REFRESH]);
});

it("a token refused in its turn is renewed without waiting for itself, and never past the ten seconds", async () => {
  webLocks();
  const { state, stick } = browserAndService();
  store(tokenOf("s", 600));
  state.lapsed = true;
  const confirmed = settled(here.reverifyPassword("a-passphrase"));
  await pass(1_000);
  expect(await confirmed).toBeNull();
  expect(state.asked).toEqual([REVERIFY, REFRESH, REVERIFY]);

  state.lapsed = true;
  stick(REFRESH);
  const refused = settled(here.endOtherSessions());
  await pass(RENEWAL_WAIT_MS);
  expect(String(await refused)).toContain("Can't reach the Sarati server");
  expect(state.asked.slice(3)).toEqual([END_OTHERS, REFRESH]);
});
