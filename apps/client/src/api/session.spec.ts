import { afterEach, describe, expect, it, vi } from "vitest";
import { dueForRefresh, refreshSession } from "@/api/session";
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

    await expect(Promise.all([refreshSession(stale), refreshSession(stale)])).resolves.toEqual([fresh, fresh]);
    expect(fetchMock.mock.calls).toEqual([[REFRESH, { method: "POST", credentials: "include" }]]);
    expect(readLocalSession()).toBe(fresh);
  });

  it("takes the token another tab renewed while it waited, without renewing again", async () => {
    const renewed = token(600, "other-tab");
    writeLocalSession(renewed, DAY_AHEAD());
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(refreshSession(token(30))).resolves.toBe(renewed);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forgets the session here once the service says it has ended", async () => {
    const stale = token(30);
    writeLocalSession(stale, DAY_AHEAD());
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("{}", { status: 401 }))));

    await expect(refreshSession(stale)).resolves.toBeNull();
    expect(readLocalSession()).toBeNull();
  });

  it("keeps the token it has when the service is unreachable or busy, so the request reports that itself", async () => {
    const stale = token(30);
    writeLocalSession(stale, DAY_AHEAD());
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))));
    await expect(refreshSession(stale)).resolves.toBe(stale);
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("{}", { status: 429 }))));
    await expect(refreshSession(stale)).resolves.toBe(stale);
    expect(readLocalSession()).toBe(stale);
  });

  it("asks for nothing once this browser has signed out", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(refreshSession(token(30))).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
