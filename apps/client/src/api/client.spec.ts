import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkWorkflow,
  deployWorkflow,
  ApiError,
  absoluteApiUrl,
  apiOrigin,
  asBranchMoved,
  rollbackVersion,
  acceptOrgInvite,
  ANSWER_DEADLINE_MS,
  completeProviderSignIn,
  createApiKey,
  currentSender,
  listCallableWorkflows,
  forgetDeletedSession,
  getActiveOrgId,
  getReviewTestReadiness,
  request,
  sendRunEvent,
  setActiveOrgId,
  signOut,
  startIntegrationOAuth,
  startProviderSignIn,
  requestPasswordReset,
  unlinkProvider,
  abandonProviderSignIn,
  renameAccount,
  requestEmailChange,
  resendEmailChange,
  verifyEmailChange,
  localLogin,
  localRegister,
  memberThroughInvite,
  mergeReview,
  previewOrgInvite,
  SIGN_IN_DEADLINE_MS,
  verifySignUp,
  completePasswordReset,
  completeSecondFactor,
  reverifySecondFactor,
  startTwoStep,
  testReviewBranch,
  confirmTwoStep,
  regenerateBackupCodes,
  turnOffTwoStep,
  isSecondFactorRequired,
  type SecondFactorRequired,
} from "@/api/client";
import { refreshSession } from "@/api/session";
import { LOCAL_SESSION_COOKIE, readLocalSession } from "@/lib/localSession";
import { SECOND_FACTOR_KEY, keepSecondFactorStep } from "@/lib/secondFactor";
import { offerResetEmail, offeredResetEmail } from "@/lib/resetEmail";
import { getEnvironmentReadiness } from "@/api/environments";
import { getTemplate, listTemplates } from "@/api/templates";

// The base the module resolved at load: no NEXT_PUBLIC_API_URL under test ⇒ the dev fallback.
const API = "http://localhost:8001/api";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockFetch(response: Response | Error) {
  const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
    response instanceof Error ? Promise.reject(response) : Promise.resolve(response),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The URL and headers of the request the module actually issued. */
function requestedUrl(fetchMock: ReturnType<typeof mockFetch>): string {
  return fetchMock.mock.calls[0][0];
}

function headersOf(fetchMock: ReturnType<typeof mockFetch>): Record<string, string> {
  return fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
}

let navigatedTo: string[];
const realLocation = window.location;

beforeEach(() => {
  navigatedTo = [];
  // jsdom's `location.assign` is unforgeable AND refuses to navigate, so swap the whole object:
  // the 401 bounce to /login is behaviour worth asserting.
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: {
      origin: realLocation.origin,
      protocol: realLocation.protocol,
      href: realLocation.href,
      assign: (url: string) => void navigatedTo.push(url),
    },
  });
  setActiveOrgId(null);
});

afterEach(() => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: realLocation });
  setActiveOrgId(null);
});

describe("checkWorkflow", () => {
  it.each([
    ["wf-1", `${API}/workflows/wf-1/check`],
    [null, `${API}/workflows/check`],
  ])("asks about %s at its own address", async (id, url) => {
    const fetchMock = mockFetch(jsonResponse(200, { warnings: [] }));
    expect(await checkWorkflow(id, { nodes: [] })).toEqual({ warnings: [] });
    expect(requestedUrl(fetchMock)).toBe(url);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "POST", body: '{"workflow_json":{"nodes":[]}}' });
  });

  it("never takes the person typing to the sign-in page", async () => {
    mockFetch(jsonResponse(401, { detail: "Signed out" }));
    await expect(checkWorkflow("wf-1", {})).rejects.toMatchObject({ status: 401 });
    expect(navigatedTo).toEqual([]);
  });
});

describe("absoluteApiUrl", () => {
  it("hangs a service-relative path off the API HOST, not off /api", () => {
    expect(absoluteApiUrl("/api/hooks/catch/abc")).toBe("http://localhost:8001/api/hooks/catch/abc");
  });

  it("strips only the trailing /api segment", () => {
    expect(absoluteApiUrl("/healthz")).toBe("http://localhost:8001/healthz");
  });
});

describe("apiOrigin", () => {
  it.each([
    ["a same-origin build", "", "https://try.sarati.io", "https://try.sarati.io"],
    ["an API on its own origin", "https://api.example.com", "https://app.example.com", "https://api.example.com"],
    ["an API under a path on this origin", "/sarati", "http://192.168.1.20:8080", "http://192.168.1.20:8080/sarati"],
    ["the dev fallback", "http://localhost:8001", "http://localhost:3100", "http://localhost:8001"],
  ])("is where /api and /mcp are served for %s, absolute and with no trailing slash", (_, base, page, expected) => {
    expect(apiOrigin(base, page)).toBe(expected);
  });
});

describe("absoluteApiUrl in a same-origin build", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("hangs the path off this page's origin, the address a sender outside the browser reaches", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "same-origin");
    vi.resetModules();
    const { absoluteApiUrl: sameOrigin } = await import("@/api/client");

    expect(sameOrigin("/api/hooks/wf1/qa-two")).toBe(`${window.location.origin}/api/hooks/wf1/qa-two`);
  });
});

describe("request: URL building and headers", () => {
  it("prefixes the path with the resolved API base", async () => {
    const fetchMock = mockFetch(jsonResponse(200, { ok: true }));
    await request("/workflows?limit=1");
    expect(requestedUrl(fetchMock)).toBe(`${API}/workflows?limit=1`);
  });

  it("always sends JSON content-type and lets callers override headers", async () => {
    const fetchMock = mockFetch(jsonResponse(200, {}));
    await request("/x", { headers: { "X-Custom": "1", "Content-Type": "text/plain" } });
    expect(headersOf(fetchMock)).toMatchObject({ "X-Custom": "1", "Content-Type": "text/plain" });
  });

  it("sends the bearer token from a local session", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=tok%2Fen; Path=/`;
    const fetchMock = mockFetch(jsonResponse(200, {}));
    await request("/x");
    expect(headersOf(fetchMock).Authorization).toBe("Bearer tok/en");
  });

  it("sends no Authorization header when there is no session", async () => {
    const fetchMock = mockFetch(jsonResponse(200, {}));
    await request("/x");
    expect(headersOf(fetchMock).Authorization).toBeUndefined();
  });

  it("sends X-Org-Id only for a non-personal org", async () => {
    setActiveOrgId("org_42");
    const withOrg = mockFetch(jsonResponse(200, {}));
    await request("/x");
    expect(headersOf(withOrg)["X-Org-Id"]).toBe("org_42");

    setActiveOrgId(null);
    const personal = mockFetch(jsonResponse(200, {}));
    await request("/x");
    expect(headersOf(personal)["X-Org-Id"]).toBeUndefined();
  });

  it("sends in the workspace a caller names instead of the active one", async () => {
    setActiveOrgId("org_42");
    const own = mockFetch(jsonResponse(200, {}));
    await request("/x", undefined, { workspace: null });
    expect(headersOf(own)["X-Org-Id"]).toBeUndefined();

    setActiveOrgId(null);
    const named = mockFetch(jsonResponse(200, {}));
    await request("/x", undefined, { workspace: "org_7" });
    expect(headersOf(named)["X-Org-Id"]).toBe("org_7");
    expect(getActiveOrgId()).toBeNull();
  });
});

describe("sendRunEvent", () => {
  const body = { topic: "approval", step_key: "approve", payload: { decision: "rejected" } };
  const decidedAs = { token: "decided", orgId: "org_a" };

  it("lets a decision sent as the page unloads outlive it", async () => {
    const fetchMock = mockFetch(jsonResponse(200, { status: "sent", step_key: "approve" }));
    await sendRunEvent("u-1:r-1", body, { keepalive: true });

    expect(requestedUrl(fetchMock)).toBe(`${API}/runs/u-1%3Ar-1/events`);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "POST", keepalive: true, body: JSON.stringify(body) });
  });

  it("sends as the decision was made, whatever session and workspace are live now", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=live; Path=/`;
    setActiveOrgId("org_b");
    const pinned = mockFetch(jsonResponse(200, {}));
    await sendRunEvent("u-1:r-1", body, { as: decidedAs });
    expect(headersOf(pinned)).toMatchObject({ Authorization: "Bearer decided", "X-Org-Id": "org_a" });

    const personal = mockFetch(jsonResponse(200, {}));
    await sendRunEvent("u-1:r-1", body, { as: { token: "decided", orgId: null } });
    expect(headersOf(personal)["X-Org-Id"]).toBeUndefined();
  });

  it("leaves the live session alone when the decision's own credentials are refused", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=live; Path=/`;
    mockFetch(jsonResponse(401, { detail: "Token expired", code: "token_expired" }));
    await expect(sendRunEvent("u-1:r-1", body, { as: decidedAs })).rejects.toMatchObject({ status: 401 });
    expect(document.cookie).toContain("live");
    expect(navigatedTo).toEqual([]);
  });

  it("sends an ordinary request as the live session in the active workspace when given no options", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=live; Path=/`;
    setActiveOrgId("org_b");
    const fetchMock = mockFetch(jsonResponse(200, {}));
    await sendRunEvent("u-1:r-1", body);

    expect(headersOf(fetchMock)).toMatchObject({ Authorization: "Bearer live", "X-Org-Id": "org_b" });
    expect(fetchMock.mock.calls[0][1]?.keepalive).toBeFalsy();
  });
});

describe("currentSender", () => {
  it("is the live session in the active workspace", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=live; Path=/`;
    setActiveOrgId("org_b");
    await expect(currentSender()).resolves.toEqual({ token: "live", orgId: "org_b" });
  });

  it("records the workspace as it was when asked, even if it changes before the token arrives", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=live; Path=/`;
    setActiveOrgId("org_b");
    const asked = currentSender();
    setActiveOrgId("org_c");
    await expect(asked).resolves.toEqual({ token: "live", orgId: "org_b" });
  });
});

describe("active organization", () => {
  it("round-trips through localStorage", () => {
    setActiveOrgId("org_1");
    expect(window.localStorage.getItem("orchestr:active-org")).toBe("org_1");
    expect(getActiveOrgId()).toBe("org_1");
  });

  it("clears the stored key on the personal org, so a stale selection heals", () => {
    setActiveOrgId("org_1");
    setActiveOrgId(null);
    expect(window.localStorage.getItem("orchestr:active-org")).toBeNull();
    expect(getActiveOrgId()).toBeNull();
  });
});

describe("request: response handling", () => {
  it("parses a JSON body", async () => {
    mockFetch(jsonResponse(200, { workflows: [], total: 0 }));
    await expect(request("/workflows")).resolves.toEqual({ workflows: [], total: 0 });
  });

  it("tolerates a bodyless 2xx instead of choking on empty JSON", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))));
    await expect(request("/workflows/w1")).resolves.toBeUndefined();
  });

  it("turns an unreachable server into plain-language advice, not a bare TypeError", async () => {
    mockFetch(new TypeError("Failed to fetch"));
    await expect(request("/x")).rejects.toThrow(/Can't reach the Sarati server/);
  });

  it("re-throws a non-network failure untouched", async () => {
    const boom = new RangeError("boom");
    mockFetch(boom);
    await expect(request("/x")).rejects.toBe(boom);
  });
});

describe("request: error translation", () => {
  it("carries status, machine code and the full body on ApiError", async () => {
    mockFetch(jsonResponse(409, { code: "branch_moved", detail: "head moved" }));
    const err = await request("/x").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 409, code: "branch_moved", message: "head moved" });
    expect((err as ApiError).body).toEqual({ code: "branch_moved", detail: "head moved" });
  });

  it.each([
    { label: "a string detail", body: { detail: "nope" }, message: "nope" },
    { label: "a validation detail array", body: { detail: [{ msg: "a" }, { msg: "b" }] }, message: "a; b" },
    { label: "a message field", body: { message: "from message" }, message: "from message" },
    { label: "an error field", body: { error: "from error" }, message: "from error" },
  ])("reads the human message out of $label", async ({ body, message }) => {
    mockFetch(jsonResponse(400, body));
    await expect(request("/x")).rejects.toThrow(message);
  });

  it.each([
    { label: "an empty detail array", body: { detail: [] } },
    { label: "a blank detail", body: { detail: "" } },
    { label: "an unrecognised shape", body: { whatever: 1 } },
    { label: "a bare array", body: [1, 2] },
  ])("falls back to the status when the body carries no message ($label)", async ({ body }) => {
    mockFetch(jsonResponse(500, body));
    await expect(request("/x")).rejects.toThrow("API error 500");
  });

  it("falls back to the status text when the error body is not JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("<html>502</html>", { status: 502, statusText: "Bad Gateway" }))),
    );
    await expect(request("/x")).rejects.toThrow("Bad Gateway");
  });

  it("ignores a non-string code rather than mistyping it", async () => {
    mockFetch(jsonResponse(400, { code: 42, detail: "x" }));
    const err = (await request("/x").catch((e: unknown) => e)) as ApiError;
    expect(err.code).toBeUndefined();
  });
});

describe("request: 401 handling", () => {
  it("drops the dead local session and bounces to /login", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=dead; Path=/`;
    mockFetch(jsonResponse(401, { detail: "expired" }));
    await expect(request("/x")).rejects.toThrow("expired");
    expect(document.cookie).not.toContain("dead");
    expect(navigatedTo).toEqual(["/login"]);
  });

  it("comes back to the page it left once signed in again", async () => {
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: {
        origin: realLocation.origin,
        href: `${realLocation.origin}/oauth/authorize?request=h1`,
        assign: (url: string) => void navigatedTo.push(url),
      },
    });
    document.cookie = `${LOCAL_SESSION_COOKIE}=dead; Path=/`;
    mockFetch(jsonResponse(401, { detail: "expired", code: "token_rejected" }));
    await expect(request("/x")).rejects.toThrow("expired");
    expect(navigatedTo).toEqual([`/login?redirect_url=${encodeURIComponent("/oauth/authorize?request=h1")}`]);
  });

  it("stays put when the caller owns the 401 — a sign-in form must keep its error", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=live; Path=/`;
    mockFetch(jsonResponse(401, { detail: "Incorrect email or password." }));
    await expect(request("/auth/local/login", { method: "POST" }, { redirectOn401: false })).rejects.toThrow(
      "Incorrect email or password.",
    );
    expect(navigatedTo).toEqual([]);
    expect(document.cookie).toContain("live");
  });

  // A 401 says the REQUEST was not authenticated; only these two say the stored credential is dead.
  it.each(["token_expired", "token_rejected"])(
    "drops the session on %s — the credential will never work again",
    async (code) => {
      document.cookie = `${LOCAL_SESSION_COOKIE}=dead; Path=/`;
      mockFetch(jsonResponse(401, { detail: "nope", code }));
      await expect(request("/x")).rejects.toThrow("nope");
      expect(document.cookie).not.toContain("dead");
      expect(navigatedTo).toEqual(["/login"]);
    },
  );

  it("keeps a live session when WE failed to attach it — clearing it would destroy a good credential", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=live; Path=/`;
    mockFetch(jsonResponse(401, { detail: "Not authenticated", code: "no_credentials" }));
    await expect(request("/x")).rejects.toThrow("Not authenticated");
    expect(document.cookie).toContain("live");
    expect(navigatedTo).toEqual([]);
  });

  it("still sends a genuinely signed-out caller to /login", async () => {
    mockFetch(jsonResponse(401, { detail: "Not authenticated", code: "no_credentials" }));
    await expect(request("/x")).rejects.toThrow("Not authenticated");
    expect(navigatedTo).toEqual(["/login"]);
  });

  it("keeps the session when the SERVER failed, not the credential", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=live; Path=/`;
    mockFetch(jsonResponse(401, { detail: "User provisioning failed", code: "provisioning_failed" }));
    await expect(request("/x")).rejects.toThrow("User provisioning failed");
    expect(document.cookie).toContain("live");
    expect(navigatedTo).toEqual([]);
  });
});

/** A JWT-shaped token whose payload is `claims` — only the middle segment is ever read client-side. */
function sessionToken(claims: Record<string, unknown>): string {
  return `h.${btoa(JSON.stringify(claims)).replace(/=+$/, "")}.s`;
}

const inTenMinutes = () => Math.floor(Date.now() / 1000) + 600;

describe("signOut", () => {
  it("tells a single sign-on user the identity provider may still be signed in", async () => {
    mockFetch(new Response(null, { status: 204 }));
    document.cookie = `${LOCAL_SESSION_COOKIE}=${sessionToken({ sub: "u1", method: "oidc", exp: inTenMinutes() })}; Path=/`;
    await signOut();
    expect(document.cookie).not.toContain(LOCAL_SESSION_COOKIE);
    expect(navigatedTo).toEqual(["/login?signed_out=1"]);
  });

  it.each([
    ["password", "/join/inv-1"],
    ["oidc", "/join/inv-1?signed_out=1"],
  ])("lands on the page it is told to, a %s session's with the word about its provider or without", async (method, landed) => {
    mockFetch(new Response(null, { status: 204 }));
    document.cookie = `${LOCAL_SESSION_COOKIE}=${sessionToken({ sub: "u1", method, exp: inTenMinutes() })}; Path=/`;
    await signOut("/join/inv-1");
    await signOut("/join/inv-1");
    expect(navigatedTo).toEqual([landed, "/join/inv-1"]);
  });

  it("ends the session at the service first, with its cookie, then sends a password user to /login", async () => {
    const fetchMock = mockFetch(new Response(null, { status: 204 }));
    const token = sessionToken({ sub: "u1", method: "password", exp: inTenMinutes() });
    document.cookie = `${LOCAL_SESSION_COOKIE}=${token}; Path=/`;
    await signOut();
    expect(fetchMock.mock.calls).toEqual([
      [
        `${API}/auth/session/sign-out`,
        { method: "POST", credentials: "include", headers: { Authorization: `Bearer ${token}` } },
      ],
    ]);
    expect(navigatedTo).toEqual(["/login"]);
  });

  it("sends a lapsed token as it is, without renewing it first: the service ends the session by its cookie", async () => {
    const lapsed = sessionToken({ sub: "u1", method: "password", exp: Math.floor(Date.now() / 1000) - 60 });
    document.cookie = `${LOCAL_SESSION_COOKIE}=${lapsed}; Path=/`;
    const fetchMock = mockFetch(new Response(null, { status: 204 }));
    await signOut();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${API}/auth/session/sign-out`]);
    expect(headersOf(fetchMock).Authorization).toBe(`Bearer ${lapsed}`);
    expect(document.cookie).not.toContain(LOCAL_SESSION_COOKIE);
    expect(navigatedTo).toEqual(["/login"]);
  });

  it("forgets a session the service says nothing here can resume", async () => {
    mockFetch(jsonResponse(401, { detail: "Invalid token", code: "token_rejected" }));
    document.cookie = `${LOCAL_SESSION_COOKIE}=${sessionToken({ sub: "u1", method: "password", exp: inTenMinutes() })}; Path=/`;
    await signOut();
    expect(document.cookie).not.toContain(LOCAL_SESSION_COOKIE);
    expect(navigatedTo).toEqual(["/login"]);
  });

  it("forgets the address this tab offered a reset and the reset it is waiting on, so the next account here sees neither", async () => {
    const leftBehind = () => {
      offerResetEmail("me@example.com");
      window.sessionStorage.setItem("sarati.password-reset", JSON.stringify({ challengeId: "ch-1", email: "me@example.com" }));
    };
    mockFetch(new Response(null, { status: 204 }));
    document.cookie = `${LOCAL_SESSION_COOKIE}=${sessionToken({ sub: "u1", method: "password", exp: inTenMinutes() })}; Path=/`;
    leftBehind();
    await signOut();
    expect(offeredResetEmail()).toBe("");
    expect(window.sessionStorage.getItem("sarati.password-reset")).toBeNull();

    leftBehind();
    forgetDeletedSession();
    expect(offeredResetEmail()).toBe("");
    expect(window.sessionStorage.getItem("sarati.password-reset")).toBeNull();
  });

  it("forgets the reset a sign-in refused for a breached password was sent, so the next account here never resumes it", async () => {
    const leftBehind = () =>
      window.sessionStorage.setItem("sarati.breached-reset", JSON.stringify({ challengeId: "ch-2", email: "me@example.com" }));
    mockFetch(new Response(null, { status: 204 }));
    document.cookie = `${LOCAL_SESSION_COOKIE}=${sessionToken({ sub: "u1", method: "password", exp: inTenMinutes() })}; Path=/`;
    leftBehind();
    await signOut();
    expect(window.sessionStorage.getItem("sarati.breached-reset")).toBeNull();

    leftBehind();
    forgetDeletedSession();
    expect(window.sessionStorage.getItem("sarati.breached-reset")).toBeNull();
  });

  it("forgets the provider flow this tab's callback took up and the offer to connect a provider, so the next account here sees neither", async () => {
    const leftBehind = () => {
      window.sessionStorage.setItem(
        "sarati:provider-callback",
        JSON.stringify({ flow: { provider: "github", purpose: "link", return_to: "/settings" }, failure: null }),
      );
      window.sessionStorage.setItem("sarati:connect-offer", "google");
    };
    mockFetch(new Response(null, { status: 204 }));
    document.cookie = `${LOCAL_SESSION_COOKIE}=${sessionToken({ sub: "u1", method: "password", exp: inTenMinutes() })}; Path=/`;
    leftBehind();
    await signOut();
    expect(window.sessionStorage.getItem("sarati:provider-callback")).toBeNull();
    expect(window.sessionStorage.getItem("sarati:connect-offer")).toBeNull();

    leftBehind();
    forgetDeletedSession();
    expect(window.sessionStorage.getItem("sarati:provider-callback")).toBeNull();
    expect(window.sessionStorage.getItem("sarati:connect-offer")).toBeNull();
  });

  it("keeps the session, and says so, when the service did not confirm it ended", async () => {
    const token = sessionToken({ sub: "u1", method: "password", exp: inTenMinutes() });
    const cases: Array<[Response | TypeError, number | null]> = [
      [new TypeError("Failed to fetch"), null],
      [jsonResponse(503, { detail: "Service unavailable" }), 503],
      [jsonResponse(429, { detail: "Too many requests" }), 429],
      [jsonResponse(403, { detail: "Forbidden" }), 403],
    ];
    for (const [answer, status] of cases) {
      document.cookie = `${LOCAL_SESSION_COOKIE}=${token}; Path=/`;
      mockFetch(answer);
      const failure = await signOut().then(
        () => null,
        (e: unknown) => e,
      );
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain("this device is still signed in");
      expect(failure instanceof ApiError ? failure.status : null).toBe(status);
      expect(readLocalSession()).toBe(token);
    }
    expect(navigatedTo).toEqual([]);
  });
});

describe("request: a lapsed access token", () => {
  afterEach(() => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=; Path=/; Max-Age=0`;
  });

  it("is renewed for a request sent in another workspace, which stays in that workspace", async () => {
    setActiveOrgId("org_active");
    const stale = sessionToken({ sub: "u1", exp: inTenMinutes() });
    const fresh = sessionToken({ sub: "u1", exp: inTenMinutes() + 1 });
    document.cookie = `${LOCAL_SESSION_COOKIE}=${stale}; Path=/`;
    const answers = [
      jsonResponse(401, { detail: "Token expired", code: "token_expired" }),
      jsonResponse(200, { token: fresh, expires_at: "x", session_expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
      jsonResponse(200, { ok: true }),
    ];
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(answers.shift()!));
    vi.stubGlobal("fetch", fetchMock);

    await expect(request("/platform-keys", undefined, { workspace: null })).resolves.toEqual({ ok: true });
    const sent = (call: number) => fetchMock.mock.calls[call][1]?.headers as Record<string, string>;
    expect(sent(0)["X-Org-Id"]).toBeUndefined();
    expect(sent(2)).toMatchObject({ Authorization: `Bearer ${fresh}` });
    expect(sent(2)["X-Org-Id"]).toBeUndefined();
    expect(navigatedTo).toEqual([]);
  });

  it("is renewed once through the refresh cookie and the request sent again with the new one", async () => {
    const stale = sessionToken({ sub: "u1", exp: inTenMinutes() });
    const fresh = sessionToken({ sub: "u1", exp: inTenMinutes() + 1 });
    document.cookie = `${LOCAL_SESSION_COOKIE}=${stale}; Path=/`;
    const answers = [
      jsonResponse(401, { detail: "Token expired", code: "token_expired" }),
      jsonResponse(200, { token: fresh, expires_at: "x", session_expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
      jsonResponse(200, { ok: true }),
    ];
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(answers.shift()!));
    vi.stubGlobal("fetch", fetchMock);

    await expect(request("/x")).resolves.toEqual({ ok: true });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${API}/x`, `${API}/auth/session/refresh`, `${API}/x`]);
    expect(fetchMock.mock.calls[1][1]).toEqual({ method: "POST", credentials: "include", signal: expect.any(AbortSignal) });
    expect((fetchMock.mock.calls[2][1]?.headers as Record<string, string>).Authorization).toBe(`Bearer ${fresh}`);
    expect(navigatedTo).toEqual([]);
  });

  it("is renewed before it is sent when it lapses within two minutes", async () => {
    const stale = sessionToken({ sub: "u1", exp: Math.floor(Date.now() / 1000) + 60 });
    const fresh = sessionToken({ sub: "u1", exp: inTenMinutes() });
    document.cookie = `${LOCAL_SESSION_COOKIE}=${stale}; Path=/`;
    const answers = [
      jsonResponse(200, { token: fresh, expires_at: "x", session_expires_at: new Date(Date.now() + 86_400_000).toISOString() }),
      jsonResponse(200, {}),
    ];
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(answers.shift()!));
    vi.stubGlobal("fetch", fetchMock);

    await request("/x");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${API}/auth/session/refresh`, `${API}/x`]);
    expect((fetchMock.mock.calls[1][1]?.headers as Record<string, string>).Authorization).toBe(`Bearer ${fresh}`);
  });

  it("reports a renewal the service could not answer as the request's own failure, and keeps the session", async () => {
    const lapsed = sessionToken({ sub: "u1", exp: inTenMinutes() });
    const cases: Array<[Response | TypeError, number | null, string | undefined]> = [
      [jsonResponse(429, { detail: "Too many requests" }), 429, undefined],
      [jsonResponse(503, { detail: "Service unavailable" }), 503, undefined],
      [jsonResponse(403, { detail: "A session is refreshed only from this site.", code: "origin_refused" }), 403, "origin_refused"],
      [new TypeError("Failed to fetch"), null, undefined],
    ];
    for (const [refreshAnswer, status, code] of cases) {
      document.cookie = `${LOCAL_SESSION_COOKIE}=${lapsed}; Path=/`;
      const calls: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          calls.push(url);
          if (url.endsWith("/auth/session/refresh")) {
            return refreshAnswer instanceof TypeError ? Promise.reject(refreshAnswer) : Promise.resolve(refreshAnswer.clone());
          }
          return Promise.resolve(jsonResponse(401, { detail: "Token expired", code: "token_expired" }));
        }),
      );
      const failure = await request("/workflows").then(
        () => null,
        (e: unknown) => e,
      );
      if (status === null) {
        expect(failure).toEqual(new Error("Can't reach the Sarati server. Check your connection, or try again in a moment."));
      } else {
        expect(failure).toBeInstanceOf(ApiError);
        expect({ status: (failure as ApiError).status, code: (failure as ApiError).code }).toEqual({ status, code });
      }
      expect(calls.filter((url) => url.endsWith("/workflows"))).toHaveLength(1);
      expect(readLocalSession()).toBe(lapsed);
    }
    expect(navigatedTo).toEqual([]);
  });

  it("signs out to /login when its session has ended", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=${sessionToken({ sub: "u1", exp: inTenMinutes() })}; Path=/`;
    const answers = [
      jsonResponse(401, { detail: "Token expired", code: "token_expired" }),
      jsonResponse(401, { detail: "Your session has ended — sign in again.", code: "session_ended" }),
    ];
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(answers.shift()!)));

    await expect(request("/x")).rejects.toThrow("Token expired");
    expect(document.cookie).not.toContain(LOCAL_SESSION_COOKIE);
    expect(navigatedTo).toEqual(["/login"]);
  });
});

describe("sign-in provider calls", () => {
  it("never bounce on a 401 — the refusal IS the answer the callback shows", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=live; Path=/`;
    mockFetch(jsonResponse(401, { detail: "not verified", code: "oidc_token_rejected" }));
    await expect(completeProviderSignIn("oidc", { code: "c", state: "s", binding: "b" })).rejects.toMatchObject({
      status: 401,
      code: "oidc_token_rejected",
    });
    expect(navigatedTo).toEqual([]);
    expect(document.cookie).toContain("live");
  });

  it("stores the session a completed sign-in grants, and lets its answer set the refresh cookie", async () => {
    const fetchMock = mockFetch(
      jsonResponse(200, {
        token: "tok-1",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        session_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        user: {},
      }),
    );
    await completeProviderSignIn("google", { code: "c", state: "s", binding: "b" });
    expect(document.cookie).toContain(`${LOCAL_SESSION_COOKIE}=tok-1`);
    expect(fetchMock.mock.calls[0][0]).toBe(`${API}/auth/google/complete`);
    expect(fetchMock.mock.calls[0][1]?.credentials).toBe("include");
  });

  it("tells every list of sessions once a disconnect ended the ones it opened, and only then", async () => {
    const heard = vi.fn();
    window.addEventListener("sarati:sessions-changed", heard);
    try {
      mockFetch(jsonResponse(409, { code: "oidc_last_sign_in_method", detail: "only way in" }));
      await expect(unlinkProvider("github")).rejects.toMatchObject({ status: 409 });
      expect(heard).not.toHaveBeenCalled();
      const fetchMock = mockFetch(new Response(null, { status: 204 }));
      await unlinkProvider("github");
      expect(fetchMock.mock.calls[0][0]).toBe(`${API}/auth/github/link`);
      expect(heard).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("sarati:sessions-changed", heard);
    }
  });

  it("gives up a sign-in at its provider's route by its state and binding, naming the session to keep only when there is one", async () => {
    const fetchMock = mockFetch(new Response(null, { status: 204 }));
    await abandonProviderSignIn("github", { state: "st", binding: "b", keepSessionId: null });
    expect(fetchMock.mock.calls[0][0]).toBe(`${API}/auth/github/abandon`);
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({ state: "st", binding: "b" });
    const again = mockFetch(new Response(null, { status: 204 }));
    await abandonProviderSignIn("google", { state: "st", binding: "b", keepSessionId: "s-1" });
    expect(again.mock.calls[0][0]).toBe(`${API}/auth/google/abandon`);
    expect(JSON.parse(again.mock.calls[0][1]?.body as string)).toEqual({ state: "st", binding: "b", keep_session_id: "s-1" });
  });

  it("starts at the provider's own route, carrying an invite and an account choice only when there is one", async () => {
    const fetchMock = mockFetch(jsonResponse(200, { authorize_url: "https://idp/a", state: "s" }));
    await startProviderSignIn("github", "h".repeat(43));
    expect(fetchMock.mock.calls[0][0]).toBe(`${API}/auth/github/start`);
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({ binding_hash: "h".repeat(43) });
    const again = mockFetch(jsonResponse(200, { authorize_url: "https://idp/a", state: "s" }));
    await startProviderSignIn("google", "h".repeat(43), { inviteToken: "inv", chooseAccount: true, botToken: "tok" });
    expect(JSON.parse(again.mock.calls[0][1]?.body as string)).toEqual({
      binding_hash: "h".repeat(43),
      invite_token: "inv",
      choose_account: true,
      bot_token: "tok",
    });
  });

  it("sends a reset request's bot check token only when it has one", async () => {
    const fetchMock = mockFetch(jsonResponse(202, { challenge_id: "c", resend_after: 30, expires_in: 600, resends_left: 2 }));
    await requestPasswordReset("pat@example.com");
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({ email: "pat@example.com" });
    const again = mockFetch(jsonResponse(202, { challenge_id: "c", resend_after: 30, expires_in: 600, resends_left: 2 }));
    await requestPasswordReset("pat@example.com", "tok");
    expect(JSON.parse(again.mock.calls[0][1]?.body as string)).toEqual({ email: "pat@example.com", bot_token: "tok" });
  });
});

describe("profile calls", () => {
  it("sends a name and an email change to the account's own routes, as the signed-in session", async () => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=a-sarati-session; Path=/`;
    const pending = { challenge_id: "c", resend_after: 30, expires_in: 600, resends_left: 2 };
    const sent: Array<[string, string | undefined, unknown]> = [];
    for (const [call, answer] of [
      [() => renameAccount("Ada King"), { name: "Ada King" }],
      [() => requestEmailChange("ada@new.example"), pending],
      [() => resendEmailChange("c"), pending],
      [() => verifyEmailChange("c", "123456"), { email: "ada@new.example" }],
    ] as const) {
      const fetchMock = mockFetch(jsonResponse(200, answer));
      expect(await call()).toEqual(answer);
      const init = fetchMock.mock.calls[0][1];
      expect(headersOf(fetchMock).Authorization).toBe("Bearer a-sarati-session");
      sent.push([requestedUrl(fetchMock), init?.method, JSON.parse(init?.body as string)]);
    }
    expect(sent).toEqual([
      [`${API}/account/profile`, "PATCH", { name: "Ada King" }],
      [`${API}/account/email`, "POST", { new_email: "ada@new.example" }],
      [`${API}/account/email/resend`, "POST", { challenge_id: "c" }],
      [`${API}/account/email/verify`, "POST", { challenge_id: "c", code: "123456" }],
    ]);
  });
});

describe("rollbackVersion", () => {
  it("names the version and its branch in the address, and answers as a save does", async () => {
    const version = { id: "v7", version_number: 7, workflow_json: { nodes: [] } };
    const fetchMock = mockFetch(jsonResponse(201, { status: "no_changes", new_version_number: 7, rolled_back_to: 1, no_changes: true, version }));
    const sent = { commit_message: "Back to v1", base_version_id: "v7" };

    expect(await rollbackVersion("wf-1", 1, { branch: "new totals", ...sent })).toEqual({ ...version, no_changes: true });
    expect(requestedUrl(fetchMock)).toBe(`${API}/workflows/wf-1/versions/1/rollback?branch=new%20totals`);
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual(sent);
  });
});

describe("asBranchMoved", () => {
  const body = {
    code: "branch_moved",
    current_head_version_id: "v9",
    current_head_version_number: 9,
    base_version_id: "v7",
  };

  it("narrows the 409 branch_moved payload", () => {
    expect(asBranchMoved(new ApiError("moved", 409, "branch_moved", body))).toEqual(body);
  });

  it.each([
    { label: "a non-ApiError", err: new Error("moved") },
    { label: "another status", err: new ApiError("moved", 400, "branch_moved", body) },
    { label: "another code", err: new ApiError("moved", 409, "conflict", body) },
    { label: "no body", err: new ApiError("moved", 409, "branch_moved", undefined) },
    { label: "a body missing the head id", err: new ApiError("moved", 409, "branch_moved", { ...body, current_head_version_id: undefined }) },
    { label: "a body with a non-numeric head number", err: new ApiError("moved", 409, "branch_moved", { ...body, current_head_version_number: "9" }) },
  ])("returns null for $label", ({ err }) => {
    expect(asBranchMoved(err)).toBeNull();
  });
});

describe("a review's merge and test", () => {
  const shown = { source: "v-lane", target: "v-main" };
  const named = { source_version_id: "v-lane", target_version_id: "v-main" };

  it.each([
    ["merge", () => mergeReview("wf-1", "r-1", shown), named],
    ["test", () => testReviewBranch("wf-1", "r-1", shown, { environment_id: "env-1" }), { ...named, environment_id: "env-1" }],
  ])("a %s names the versions the person was shown", async (door, ask, body) => {
    const asked = mockFetch(jsonResponse(201, {}));
    await ask();
    expect(requestedUrl(asked)).toBe(`${API}/workflows/wf-1/reviews/r-1/${door}`);
    expect(JSON.parse(asked.mock.calls[0][1]!.body as string)).toEqual(body);
  });
});

describe("the note before a review's test", () => {
  it.each([
    ["the version on the card", { source: "v-lane" }, undefined, "?source_version_id=v-lane"],
    ["it under an environment", { source: "v-lane" }, "env-1", "?source_version_id=v-lane&environment_id=env-1"],
    ["the branch as it is when the card has no version", {}, undefined, ""],
  ])("asks about %s", async (_, shown, environment, query) => {
    const asked = mockFetch(jsonResponse(200, {}));
    await getReviewTestReadiness("wf-1", "r-1", shown, environment);
    expect(requestedUrl(asked)).toBe(`${API}/workflows/wf-1/reviews/r-1/test/readiness${query}`);
  });
});

describe("the template and draft requests", () => {
  const doc = { nodes: [{ id: "t", node_type: "orchestr:trigger" }], edges: [] };

  it("asks for a draft only when told to", async () => {
    const asked = mockFetch(jsonResponse(201, {}));
    await deployWorkflow(doc, { live: false });
    expect(requestedUrl(asked)).toBe(`${API}/deploy`);
    expect(JSON.parse(asked.mock.calls[0][1]!.body as string)).toEqual({ workflow_json: doc, live: false });

    const plain = mockFetch(jsonResponse(201, {}));
    await deployWorkflow(doc);
    expect(JSON.parse(plain.mock.calls[0][1]!.body as string)).toEqual({ workflow_json: doc });
  });

  it("reads the gallery, a template by its slug, and an environment's readiness at their routes", async () => {
    const list = mockFetch(jsonResponse(200, { templates: [] }));
    await listTemplates();
    expect(requestedUrl(list)).toBe(`${API}/templates`);

    const one = mockFetch(jsonResponse(200, {}));
    await getTemplate("a b");
    expect(requestedUrl(one)).toBe(`${API}/templates/a%20b`);

    const ready = mockFetch(jsonResponse(200, {}));
    await getEnvironmentReadiness("wf-1", "env-1");
    expect(requestedUrl(ready)).toBe(`${API}/workflows/wf-1/environments/env-1/readiness`);
  });
});

describe("two-step verification calls", () => {
  const STEP: SecondFactorRequired = {
    second_factor_required: true,
    second_factor_token: "sf-1",
    expires_in: 300,
    expires_at: new Date(Date.now() + 300_000).toISOString(),
  };
  const grant = (token: string) => ({
    token,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    session_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    user: {},
  });
  const bodyOf = (fetchMock: ReturnType<typeof mockFetch>) => JSON.parse(fetchMock.mock.calls[0][1]?.body as string);

  afterEach(() => {
    document.cookie = `${LOCAL_SESSION_COOKIE}=; Path=/; Max-Age=0`;
    window.sessionStorage.clear();
  });

  it.each([
    ["a password", () => localLogin("me@example.com", "pw")],
    ["a sign-up's code", () => verifySignUp("ch-1", "123456")],
    ["a reset's new password", () => completePasswordReset("ch-1", "123456", "a-new-passphrase")],
    ["a provider", () => completeProviderSignIn("github", { code: "c", state: "s", binding: "b" })],
  ])("store no session when %s answers with a second step, so no route takes it as signed in", async (_, door) => {
    mockFetch(jsonResponse(200, STEP));
    const answer = await door();
    expect(isSecondFactorRequired(answer)).toBe(true);
    expect(readLocalSession()).toBeNull();
    expect(document.cookie).not.toContain(LOCAL_SESSION_COOKIE);
    expect(navigatedTo).toEqual([]);
  });

  it("finishes a step with an authenticator code or a backup code, storing its session and forgetting the step", async () => {
    keepSecondFactorStep(STEP, "password");
    const fetchMock = mockFetch(jsonResponse(200, grant("tok-2")));
    await completeSecondFactor("sf-1", { totp: "123456" });

    expect(fetchMock.mock.calls[0][0]).toBe(`${API}/auth/session/second-factor`);
    expect(fetchMock.mock.calls[0][1]?.credentials).toBe("include");
    expect(bodyOf(fetchMock)).toEqual({ second_factor_token: "sf-1", totp: "123456" });
    expect(document.cookie).toContain(`${LOCAL_SESSION_COOKIE}=tok-2`);
    expect(window.sessionStorage.getItem(SECOND_FACTOR_KEY)).toBeNull();

    const again = mockFetch(jsonResponse(200, grant("tok-3")));
    await completeSecondFactor("sf-2", { backup_code: "ABCDEFGHIJKLMNOP" });
    expect(bodyOf(again)).toEqual({ second_factor_token: "sf-2", backup_code: "ABCDEFGHIJKLMNOP" });
  });

  it("never bounces a refused code to /login — the step shows the refusal", async () => {
    mockFetch(jsonResponse(401, { code: "session_required", detail: "no" }));
    await expect(completeSecondFactor("sf-1", { totp: "123456" })).rejects.toMatchObject({ status: 401 });
    expect(navigatedTo).toEqual([]);
  });

  it("forgets a step any other sign-in in this tab finished", async () => {
    keepSecondFactorStep(STEP, "github", "/workflows");
    mockFetch(jsonResponse(200, grant("tok-4")));
    await localLogin("me@example.com", "pw");
    expect(window.sessionStorage.getItem(SECOND_FACTOR_KEY)).toBeNull();
  });

  it("forgets a step on sign-out and on a deleted account, so the next account here never takes it up", async () => {
    mockFetch(new Response(null, { status: 204 }));
    document.cookie = `${LOCAL_SESSION_COOKIE}=${sessionToken({ sub: "u1", method: "password", exp: inTenMinutes() })}; Path=/`;
    keepSecondFactorStep(STEP, "password");
    await signOut();
    expect(window.sessionStorage.getItem(SECOND_FACTOR_KEY)).toBeNull();

    keepSecondFactorStep(STEP, "password");
    forgetDeletedSession();
    expect(window.sessionStorage.getItem(SECOND_FACTOR_KEY)).toBeNull();
  });

  it("confirms it's you by a code, storing the renewed session", async () => {
    const fetchMock = mockFetch(jsonResponse(200, grant("tok-5")));
    await reverifySecondFactor({ backup_code: "ABCDEFGHIJKLMNOP" });
    expect(fetchMock.mock.calls[0][0]).toBe(`${API}/auth/session/reverify`);
    expect(bodyOf(fetchMock)).toEqual({ backup_code: "ABCDEFGHIJKLMNOP" });
    expect(document.cookie).toContain(`${LOCAL_SESSION_COOKIE}=tok-5`);
  });

  it("sets up, turns on, renews codes and turns off at the account's two-step routes", async () => {
    const begun = mockFetch(jsonResponse(200, { otpauth_uri: "otpauth://totp/x?secret=ABC", secret: "ABC" }));
    await expect(startTwoStep()).resolves.toEqual({ otpauth_uri: "otpauth://totp/x?secret=ABC", secret: "ABC" });
    expect(begun.mock.calls[0][0]).toBe(`${API}/account/two-step/totp`);
    expect(begun.mock.calls[0][1]?.method).toBe("POST");

    const renewed = mockFetch(jsonResponse(200, { backup_codes: ["AAAA-BBBB-CCCC-DDDD"] }));
    await regenerateBackupCodes({ totp: "123456" });
    expect(renewed.mock.calls[0][0]).toBe(`${API}/account/two-step/backup-codes`);
    expect(bodyOf(renewed)).toEqual({ totp: "123456" });

    const off = mockFetch(new Response(null, { status: 204 }));
    await turnOffTwoStep({ backup_code: "ABCDEFGHIJKLMNOP" });
    expect(off.mock.calls[0][0]).toBe(`${API}/account/two-step`);
    expect(off.mock.calls[0][1]?.method).toBe("DELETE");
    expect(bodyOf(off)).toEqual({ backup_code: "ABCDEFGHIJKLMNOP" });

    const discarded = mockFetch(new Response(null, { status: 204 }));
    await turnOffTwoStep(null);
    expect(bodyOf(discarded)).toEqual({});
  });

  it("tells every list of sessions once turning on ended the others, and only then", async () => {
    const heard = vi.fn();
    window.addEventListener("sarati:sessions-changed", heard);
    try {
      mockFetch(jsonResponse(400, { code: "code_invalid", detail: "wrong" }));
      await expect(confirmTwoStep("000000")).rejects.toMatchObject({ code: "code_invalid" });
      expect(heard).not.toHaveBeenCalled();
      const fetchMock = mockFetch(jsonResponse(200, { backup_codes: ["AAAA-BBBB-CCCC-DDDD"] }));
      await expect(confirmTwoStep("123456")).resolves.toEqual({ backup_codes: ["AAAA-BBBB-CCCC-DDDD"] });
      expect(fetchMock.mock.calls[0][0]).toBe(`${API}/account/two-step/totp/confirm`);
      expect(bodyOf(fetchMock)).toEqual({ code: "123456" });
      expect(heard).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("sarati:sessions-changed", heard);
    }
  });
});

describe("API keys and callable workflows", () => {
  it("sends a key's Idempotency-Key, so a send repeated after a dropped answer makes no second key", async () => {
    const issued = { id: "k1", name: "n", key: "ork_x", prefix: "ork_x", created_at: null };
    const fetchMock = mockFetch(jsonResponse(201, issued));
    expect(await createApiKey("n", ["workflow:read"], "idem-1")).toEqual(issued);
    expect(headersOf(fetchMock)["Idempotency-Key"]).toBe("idem-1");
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({ name: "n", scopes: ["workflow:read"] });

    const without = mockFetch(jsonResponse(201, issued));
    await createApiKey("n", ["workflow:read"]);
    expect(headersOf(without)).not.toHaveProperty("Idempotency-Key");
  });

  it("asks for the personal workspace's callable workflows with no organization header, whatever workspace is active", async () => {
    setActiveOrgId("org-team");
    const fetchMock = mockFetch(jsonResponse(200, { workflows: [] }));
    await listCallableWorkflows({ workspace: null });
    expect(requestedUrl(fetchMock)).toBe(`${API}/workflows/callable`);
    expect(headersOf(fetchMock)).not.toHaveProperty("X-Org-Id");

    const active = mockFetch(jsonResponse(200, { workflows: [] }));
    await listCallableWorkflows();
    expect(headersOf(active)["X-Org-Id"]).toBe("org-team");
  });
});

describe("a request the service never answers", () => {
  const SILENT = "Can't reach the Sarati server.";
  const unanswered = (sent: string[]) =>
    vi.fn((url: string, init?: RequestInit) => {
      sent.push(url.replace(API, ""));
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error)));
    });

  beforeEach(() => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const limit = new AbortController();
      setTimeout(() => limit.abort(new DOMException("timed out", "TimeoutError")), ms);
      return limit.signal;
    });
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    ["an invite's preview", () => previewOrgInvite("t"), "/orgs/invites/t", ANSWER_DEADLINE_MS],
    ["whether an invite's reader is a member", () => memberThroughInvite("t"), "/orgs/invites/t/membership", ANSWER_DEADLINE_MS],
    ["a Join", () => acceptOrgInvite("t"), "/orgs/invites/t/accept", ANSWER_DEADLINE_MS],
    ["giving up a sign-in", () => abandonProviderSignIn("google", { state: "s", binding: "b", keepSessionId: null }), "/auth/google/abandon", ANSWER_DEADLINE_MS],
    ["a provider sign-in", () => completeProviderSignIn("google", { code: "c", state: "s", binding: "b" }), "/auth/google/complete", SIGN_IN_DEADLINE_MS],
    ["a sign-up", () => localRegister({ email: "a@example.com", password: "p" }), "/auth/local/register", SIGN_IN_DEADLINE_MS],
    ["a sign-up's code", () => verifySignUp("ch", "123456"), "/auth/local/register/verify", SIGN_IN_DEADLINE_MS],
  ])("counts as unreachable once %s has waited its limit, and not before", async (_what, ask, path, limit) => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", unanswered(sent));
    let failed: unknown = null;
    void ask().catch((e: unknown) => (failed = e));
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(failed).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect((failed as Error).message).toContain(SILENT);
    expect(failed).not.toBeInstanceOf(ApiError);
    expect(sent).toEqual([path]);
  });
});

describe("a sign-in that lands while a renewal is under way", () => {
  it("gives the renewal up, whose late answer would put the old session's cookie back", async () => {
    const claims = (sub: string, exp: number) => `h.${btoa(JSON.stringify({ sub, exp }))}.s`;
    const now = Math.floor(Date.now() / 1000);
    document.cookie = `${LOCAL_SESSION_COOKIE}=${claims("u1", now + 600)}; Path=/`;
    const fresh = claims("u2", now + 600);
    const grant = { token: fresh, expires_at: "x", session_expires_at: new Date(Date.now() + 86_400_000).toISOString(), user: { id: "u2" } };
    let renewal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn((url: string, init: RequestInit) => {
      if (!url.endsWith("/auth/session/refresh")) return Promise.resolve(jsonResponse(200, grant));
      renewal = init.signal!;
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason as Error)));
    }));
    const renewed = refreshSession(claims("u1", now + 600));
    await vi.waitFor(() => expect(renewal).toBeDefined());
    await verifySignUp("ch", "123456");
    expect(renewal!.aborted).toBe(true);
    await expect(renewed).resolves.toEqual({ kind: "renewed", token: fresh });
    expect(readLocalSession()).toBe(fresh);
  });
});

describe("memberThroughInvite", () => {
  it("answers the org to a member, null to anyone the service turns down, and throws when it can't tell", async () => {
    mockFetch(jsonResponse(200, { org_id: "o1", name: "Acme" }));
    await expect(memberThroughInvite("a/b")).resolves.toEqual({ org_id: "o1", name: "Acme" });
    for (const status of [401, 403, 404]) {
      mockFetch(jsonResponse(status, { detail: "no" }));
      await expect(memberThroughInvite("t")).resolves.toBeNull();
    }
    for (const status of [429, 500, 502]) {
      mockFetch(jsonResponse(status, { detail: "busy" }));
      await expect(memberThroughInvite("t")).rejects.toMatchObject({ status });
    }
  });
});

describe("previewOrgInvite", () => {
  it("asks signed out, so a session about to lapse is not renewed first", async () => {
    const lapsing = `h.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 30 }))}.s`;
    document.cookie = `${LOCAL_SESSION_COOKIE}=${lapsing}; Path=/`;
    const fetchMock = mockFetch(jsonResponse(200, { org_id: "o1", org_name: "Acme", role: "member" }));
    await previewOrgInvite("t");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${API}/orgs/invites/t`]);
    expect(headersOf(fetchMock)).not.toHaveProperty("Authorization");
  });
});

describe("signing in to an app", () => {
  const own = { client_id: "id", client_secret: "secret", auth_url: "https://a.example.com", token_url: "https://t.example.com" };

  it.each([
    { through: "the operator's app", app: undefined, sent: {} },
    { through: "the person's own", app: own, sent: { oauth_client: own } },
    { through: "the one an earlier connection was made with", app: { same_app_as: "c1" }, sent: { same_app_as: "c1" } },
  ])("asks for it through $through", async ({ app, sent }) => {
    const fetchMock = mockFetch(jsonResponse(201, { authorize_url: "https://a", state: "s" }));
    await startIntegrationOAuth("asana", app);
    expect(JSON.parse(fetchMock.mock.calls[0][1]?.body as string)).toEqual({ provider: "asana", ...sent });
  });
});
