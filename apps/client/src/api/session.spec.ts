import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dropRenewal, dueForRefresh, refreshSession, RENEWAL_RESEND_MS, RENEWAL_WAIT_MS, resumeSession } from "@/api/session";
import { clearLocalSession, LOCAL_SESSION_COOKIE, readLocalSession, writeLocalSession } from "@/lib/localSession";

const REFRESH = "http://localhost:8001/api/auth/session/refresh";
const DAY_AHEAD = () => new Date(Date.now() + 86_400_000).toISOString();

/** A JWT-shaped access token of session `sid`, lapsing `inSeconds` from now; only its payload is read here. */
function token(inSeconds: number, sid = "s", sub = "u1"): string {
  const payload = btoa(JSON.stringify({ sub, sid, exp: Math.floor(Date.now() / 1000) + inSeconds }));
  return `h.${payload.replace(/=+$/, "")}.s`;
}

function grant(value: string): Response {
  return new Response(JSON.stringify({ token: value, expires_at: "x", session_expires_at: DAY_AHEAD() }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  document.cookie = `${LOCAL_SESSION_COOKIE}=; Path=/; Max-Age=0`;
  vi.unstubAllGlobals();
});

describe("dueForRefresh", () => {
  it("is due within two minutes of the token lapsing, and not before", () => {
    writeLocalSession(token(119), DAY_AHEAD());
    expect(dueForRefresh()).toBe(true);
    writeLocalSession(token(300), DAY_AHEAD());
    expect(dueForRefresh()).toBe(false);
  });

  it("is never due for a token it cannot read, or none", () => {
    expect(dueForRefresh()).toBe(false);
    writeLocalSession("opaque", DAY_AHEAD());
    expect(dueForRefresh()).toBe(false);
  });
});

describe("refreshSession", () => {
  it("renews once for every caller in this tab at the same moment, rotating the cookie once", async () => {
    const stale = token(30);
    const fresh = token(600);
    writeLocalSession(stale, DAY_AHEAD());
    const fetchMock = vi.fn(() => Promise.resolve(grant(fresh)));
    vi.stubGlobal("fetch", fetchMock);

    const renewed = { kind: "renewed", token: fresh };
    await expect(Promise.all([refreshSession(stale), refreshSession(stale)])).resolves.toEqual([renewed, renewed]);
    expect(fetchMock.mock.calls).toEqual([[REFRESH, { method: "POST", credentials: "include", signal: expect.any(AbortSignal) }]]);
    expect(readLocalSession()).toBe(fresh);
  });

  it("takes the token another tab renewed while it waited, without renewing again", async () => {
    const renewed = token(600);
    writeLocalSession(renewed, DAY_AHEAD());
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(refreshSession(token(30))).resolves.toEqual({ kind: "renewed", token: renewed });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forgets the session here once the service says it has ended", async () => {
    const stale = token(30);
    writeLocalSession(stale, DAY_AHEAD());
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("{}", { status: 401 }))));

    await expect(refreshSession(stale)).resolves.toEqual({ kind: "ended" });
    expect(readLocalSession()).toBeNull();
  });

  it("never goes on as another account whose cookie a late answer left here: nothing is stored, and this browser signs in again", async () => {
    const pats = token(30, "t", "pat");
    writeLocalSession(pats, DAY_AHEAD());
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(grant(token(600, "s", "ann")))));

    await expect(refreshSession(pats)).resolves.toEqual({ kind: "ended" });
    expect(readLocalSession()).toBeNull();
  });

  it("leaves somebody else signed in who signed in while the renewal was out, whoever its answer is for", async () => {
    for (const answered of [token(600, "s", "ann"), token(600, "t", "pat")]) {
      const anns = token(30, "s", "ann");
      const pats = token(500, "t", "pat");
      writeLocalSession(anns, DAY_AHEAD());
      let answer: (res: Response) => void = () => undefined;
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))));
      const renewal = refreshSession(anns);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      writeLocalSession(pats, DAY_AHEAD());
      answer(grant(answered));

      await expect(renewal).resolves.toEqual({ kind: "renewed", token: pats });
      expect(readLocalSession()).toBe(pats);
    }
  });

  it("says the service could not answer for now, keeping the session here, when it is busy or refuses the site", async () => {
    const stale = token(30);
    writeLocalSession(stale, DAY_AHEAD());
    for (const [status, body] of [
      [429, { detail: "Too many requests" }],
      [503, { detail: "Unavailable" }],
      [403, { detail: "A session is refreshed only from this site.", code: "origin_refused" }],
    ] as const) {
      const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status })));
      vi.stubGlobal("fetch", fetchMock);
      await expect(refreshSession(stale)).resolves.toEqual({ kind: "unavailable", status, body });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
    expect(readLocalSession()).toBe(stale);
  });

  it("tries once more when no answer came back, since a rotation whose answer was lost is answered again", async () => {
    const stale = token(30);
    const fresh = token(600);
    writeLocalSession(stale, DAY_AHEAD());
    const answers = [Promise.reject(new TypeError("Failed to fetch")), Promise.resolve(grant(fresh))];
    const fetchMock = vi.fn(() => answers.shift()!);
    vi.stubGlobal("fetch", fetchMock);
    await expect(refreshSession(stale)).resolves.toEqual({ kind: "renewed", token: fresh });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    writeLocalSession(stale, DAY_AHEAD());
    const unreachable = vi.fn(() => Promise.reject(new TypeError("Failed to fetch")));
    vi.stubGlobal("fetch", unreachable);
    await expect(refreshSession(stale)).resolves.toEqual({ kind: "unavailable", status: null, body: null });
    expect(unreachable).toHaveBeenCalledTimes(2);
    expect(readLocalSession()).toBe(stale);
  });

  it("asks for nothing once this browser has signed out", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(refreshSession(token(30))).resolves.toEqual({ kind: "ended" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("a renewal the service holds up", () => {
  const unavailable = { kind: "unavailable", status: null, body: null };

  /** Requests held until answered by `answer`, or given up by this browser. */
  function held() {
    const requests: { signal: AbortSignal; answer: (res: Response) => void }[] = [];
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      const signal = init.signal!;
      return new Promise<Response>((resolve, reject) => {
        requests.push({ signal, answer: resolve });
        signal.addEventListener("abort", () => reject(signal.reason as Error));
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    return requests;
  }

  /** What `promise` has come to by now. */
  function outcome<T>(promise: Promise<T>): { value?: T } {
    const seen: { value?: T } = {};
    void promise.then((value) => (seen.value = value));
    return seen;
  }

  /** The browser's own locks, shared by every tab: one holder at a time. */
  function sharedLock() {
    let last: Promise<unknown> = Promise.resolve();
    vi.stubGlobal("navigator", {
      locks: {
        request: (_name: string, work: () => Promise<unknown>) => (last = last.then(work, work)),
      },
    });
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(async () => {
    clearLocalSession();
    dropRenewal();
    await vi.advanceTimersByTimeAsync(RENEWAL_RESEND_MS);
    vi.useRealTimers();
  });

  it("stops keeping a page waiting after ten seconds, keeping the session, and answers the next caller at once", async () => {
    const stale = token(30);
    writeLocalSession(stale, DAY_AHEAD());
    const requests = held();
    const first = outcome(refreshSession(stale));
    await vi.advanceTimersByTimeAsync(RENEWAL_WAIT_MS - 1);
    expect(first.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(first.value).toEqual(unavailable);

    const next = outcome(refreshSession(stale));
    await vi.advanceTimersByTimeAsync(0);
    expect(next.value).toEqual(unavailable);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.signal.aborted).toBe(false);
    expect(readLocalSession()).toBe(stale);
  });

  it("goes on by itself, one request at a time, each asked again inside the service's 30 seconds, and its answer renews the session", async () => {
    const stale = token(30);
    const fresh = token(600);
    writeLocalSession(stale, DAY_AHEAD());
    const requests = held();
    void refreshSession(stale);
    expect(RENEWAL_RESEND_MS).toBeLessThan(30_000);
    await vi.advanceTimersByTimeAsync(3 * RENEWAL_RESEND_MS);
    expect(requests.map(({ signal }) => signal.aborted)).toEqual([true, true, true, false]);
    expect(readLocalSession()).toBe(stale);

    requests[3]!.answer(grant(fresh));
    await vi.advanceTimersByTimeAsync(0);
    expect(readLocalSession()).toBe(fresh);
    await expect(refreshSession(stale)).resolves.toEqual({ kind: "renewed", token: fresh });
    expect(requests).toHaveLength(4);
  });

  it("asks again when the answer began and its body never came", async () => {
    const stale = token(30);
    const fresh = token(600);
    writeLocalSession(stale, DAY_AHEAD());
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      const cut = () => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason as Error)));
      return Promise.resolve(fetchMock.mock.calls.length === 1 ? ({ ok: true, status: 200, json: cut } as unknown as Response) : grant(fresh));
    });
    vi.stubGlobal("fetch", fetchMock);
    void refreshSession(stale);
    await vi.advanceTimersByTimeAsync(RENEWAL_RESEND_MS);
    expect(readLocalSession()).toBe(fresh);
  });

  it("ends the session on a refusal whose body never comes", async () => {
    const stale = token(30);
    writeLocalSession(stale, DAY_AHEAD());
    const never = () => new Promise(() => undefined);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401, text: never, json: never }) as unknown as Response));
    const renewal = outcome(refreshSession(stale));
    // The second another tab's act has to land where no Web Lock says one is under way.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(renewal.value).toEqual({ kind: "ended" });
    expect(readLocalSession()).toBeNull();
  });

  it("keeps every other tab from sending the same cookie while it goes on, and hands them its answer", async () => {
    sharedLock();
    vi.resetModules();
    const otherTab = await import("@/api/session");
    const stale = token(30);
    const fresh = token(600);
    writeLocalSession(stale, DAY_AHEAD());
    const requests = held();
    const here = outcome(refreshSession(stale));
    const there = outcome(otherTab.refreshSession(stale));
    await vi.advanceTimersByTimeAsync(RENEWAL_WAIT_MS);
    expect([here.value, there.value]).toEqual([unavailable, unavailable]);
    await vi.advanceTimersByTimeAsync(RENEWAL_RESEND_MS);
    expect(requests.filter(({ signal }) => !signal.aborted)).toHaveLength(1);

    requests.at(-1)!.answer(grant(fresh));
    await vi.advanceTimersByTimeAsync(0);
    const sent = requests.length;
    await expect(otherTab.refreshSession(stale)).resolves.toEqual({ kind: "renewed", token: fresh });
    expect(requests).toHaveLength(sent);
  });

  it.each([
    ["signs in again or is confirmed", token(600, "u2"), { kind: "renewed", token: expect.any(String) as string }],
    ["signs out", null, { kind: "ended" }],
  ])("drops its answer when the browser %s meanwhile", async (_how, next, says) => {
    const stale = token(30);
    writeLocalSession(stale, DAY_AHEAD());
    const requests = held();
    const renewal = outcome(refreshSession(stale));
    await vi.advanceTimersByTimeAsync(0);
    if (next) writeLocalSession(next, DAY_AHEAD());
    else clearLocalSession();
    requests[0]!.answer(grant(token(600, "u1-late")));
    await vi.advanceTimersByTimeAsync(0);
    expect(readLocalSession()).toBe(next);
    expect(renewal.value).toEqual(says);
  });

  it("is given up at once when a new session lands here, whose cookie a late answer would replace", async () => {
    const stale = token(30);
    writeLocalSession(stale, DAY_AHEAD());
    const requests = held();
    const renewal = outcome(refreshSession(stale));
    await vi.advanceTimersByTimeAsync(0);
    const next = token(600, "u2");
    writeLocalSession(next, DAY_AHEAD());
    dropRenewal();
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.map(({ signal }) => signal.aborted)).toEqual([true]);
    expect(renewal.value).toEqual({ kind: "renewed", token: next });
  });

  it("leaves whether this browser holds a session unknown after ten seconds", async () => {
    held();
    const resumed = outcome(resumeSession());
    await vi.advanceTimersByTimeAsync(RENEWAL_WAIT_MS);
    expect(resumed.value).toBe("unknown");
  });
});

describe("resumeSession", () => {
  it("takes up the session the refresh cookie names though nothing here holds its token", async () => {
    const fresh = token(600);
    const fetchMock = vi.fn(() => Promise.resolve(grant(fresh)));
    vi.stubGlobal("fetch", fetchMock);
    await expect(resumeSession()).resolves.toBe("held");
    expect(fetchMock.mock.calls).toEqual([[REFRESH, { method: "POST", credentials: "include", signal: expect.any(AbortSignal) }]]);
    expect(readLocalSession()).toBe(fresh);
  });

  it("takes up only the session a sign-in is opening, where that one is known, and none a log-out left here", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(grant(token(600, "s")))));
    await expect(resumeSession("t")).resolves.toBe("none");
    expect(readLocalSession()).toBeNull();
    await expect(resumeSession("s")).resolves.toBe("held");
    expect(readLocalSession()).not.toBeNull();
  });

  it("holds none only when the service says the cookie names no live session", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(JSON.stringify({ code: "session_ended" }), { status: 401 }))));
    await expect(resumeSession()).resolves.toBe("none");
    expect(readLocalSession()).toBeNull();
  });

  it("can't tell with no answer, another status, or a grant it couldn't read, and takes nothing up", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("offline"))));
    await expect(resumeSession()).resolves.toBe("unknown");
    for (const status of [429, 502, 503]) {
      vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("Service Unavailable", { status }))));
      await expect(resumeSession()).resolves.toBe("unknown");
    }
    const cut = { ok: true, status: 200, json: () => Promise.reject(new TypeError("Failed to fetch")) } as unknown as Response;
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(cut)));
    await expect(resumeSession()).resolves.toBe("unknown");
    expect(readLocalSession()).toBeNull();
  });
});
