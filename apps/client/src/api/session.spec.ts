import { afterEach, describe, expect, it, vi } from "vitest";
import { dueForRefresh, refreshSession, resumeSession } from "@/api/session";
import { LOCAL_SESSION_COOKIE, readLocalSession, writeLocalSession } from "@/lib/localSession";

const REFRESH = "http://localhost:8001/api/auth/session/refresh";
const DAY_AHEAD = () => new Date(Date.now() + 86_400_000).toISOString();

/** A JWT-shaped access token lapsing `inSeconds` from now; only its payload is read here. */
function token(inSeconds: number, sub = "u1"): string {
  const payload = btoa(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + inSeconds }));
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
    const fresh = token(600, "u1-fresh");
    writeLocalSession(stale, DAY_AHEAD());
    const fetchMock = vi.fn(() => Promise.resolve(grant(fresh)));
    vi.stubGlobal("fetch", fetchMock);

    const renewed = { kind: "renewed", token: fresh };
    await expect(Promise.all([refreshSession(stale), refreshSession(stale)])).resolves.toEqual([renewed, renewed]);
    expect(fetchMock.mock.calls).toEqual([[REFRESH, { method: "POST", credentials: "include" }]]);
    expect(readLocalSession()).toBe(fresh);
  });

  it("takes the token another tab renewed while it waited, without renewing again", async () => {
    const renewed = token(600, "other-tab");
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
    const fresh = token(600, "u1-fresh");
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

describe("resumeSession", () => {
  it("takes up the session the refresh cookie names though nothing here holds its token", async () => {
    const fresh = token(600, "u-resumed");
    const fetchMock = vi.fn(() => Promise.resolve(grant(fresh)));
    vi.stubGlobal("fetch", fetchMock);
    await expect(resumeSession()).resolves.toBe("held");
    expect(fetchMock.mock.calls).toEqual([[REFRESH, { method: "POST", credentials: "include" }]]);
    expect(readLocalSession()).toBe(fresh);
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
