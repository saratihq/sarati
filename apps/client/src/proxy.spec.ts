import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { LOCAL_SESSION_COOKIE } from "@/lib/localSession";
import { config, proxy } from "@/proxy";

const ORIGIN = "https://app.sarati.test";

function visit(path: string, cookie?: string) {
  const request = new NextRequest(`${ORIGIN}${path}`, cookie ? { headers: { cookie } } : undefined);
  return proxy(request);
}

function loginRedirectFor(path: string): URL {
  const location = visit(path)?.headers.get("location");
  if (!location) throw new Error(`no redirect for ${path}`);
  return new URL(location);
}

const runsOn = (url: string) => unstable_doesMiddlewareMatch({ config, url });

describe("proxy: what a signed-out visitor reaches", () => {
  it.each([
    "/login",
    "/signup",
    "/forgot-password",
    "/auth/oidc/callback",
    "/auth/google/callback",
    "/auth/github/callback",
    "/integrations/callback",
    "/account-deleted",
    "/api/health",
    "/join",
    "/join/inv-1",
    "/join/inv-1/anything/below",
    "/login?redirect_url=%2Fworkflows%2F42",
    "/auth/google/callback?code=c-1&state=st-1",
    "/join/inv%201",
  ])("lets %s through", (path) => {
    expect(visit(path)).toBeUndefined();
  });

  it.each([
    "/",
    "/workflows/42",
    "/settings/security",
    "/approvals",
    "/templates/slack-digest",
    "/integrations",
    "/sso-callback",
    "/joinx",
    "/join-us",
    "/loginx",
    "/login/extra",
    "/LOGIN",
    "/Join/inv-1",
    "/api/healthz",
    "/api/health/x",
    "/auth/oidc",
    "/auth/saml/callback",
    "/%6Cogin",
    "/%",
    "/join/%E0%A4%A",
    "/join/inv%",
    "//login",
    "//join/inv-1",
  ])("sends %s to /login", (path) => {
    const to = loginRedirectFor(path);
    expect(to.origin + to.pathname).toBe(`${ORIGIN}/login`);
  });

  it("lets a gated path through with a session cookie, which it checks only for presence", () => {
    expect(visit("/workflows/42", `${LOCAL_SESSION_COOKIE}=anything`)).toBeUndefined();
    expect(visit("/%", `${LOCAL_SESSION_COOKIE}=anything`)).toBeUndefined();
    expect(visit("/workflows/42", `${LOCAL_SESSION_COOKIE}=`)?.headers.get("location")).toBe(
      `${ORIGIN}/login?redirect_url=%2Fworkflows%2F42`,
    );
  });
});

describe("proxy: the sign-in bounce", () => {
  it("carries a deep link to /login as redirect_url", () => {
    const to = loginRedirectFor("/workflows/42/overview?branch=feat%2Fx");
    expect(to.searchParams.get("redirect_url")).toBe("/workflows/42/overview?branch=feat%2Fx");
  });

  it("carries no redirect_url for the dashboard", () => {
    expect(loginRedirectFor("/").searchParams.has("redirect_url")).toBe(false);
  });

  it("carries a malformed path back as it came, still on this origin", () => {
    const returnTo = loginRedirectFor("/join/%E0%A4%A").searchParams.get("redirect_url");
    expect(returnTo).toBe("/join/%E0%A4%A");
    expect(new URL(returnTo!, ORIGIN).origin).toBe(ORIGIN);
  });

  it.each(["//evil.com", "//evil.com/join/abc", "/.//evil.com", "//evil.com/login"])(
    "never echoes a path that would leave the origin: %s",
    (path) => {
      const to = loginRedirectFor(path);
      expect(to.origin + to.pathname).toBe(`${ORIGIN}/login`);
      const returnTo = to.searchParams.get("redirect_url");
      if (returnTo !== null) expect(new URL(returnTo, ORIGIN).origin).toBe(ORIGIN);
    },
  );
});

describe("proxy: where it runs", () => {
  it.each([
    "/fonts",
    "/fonts/",
    "/fonts/inter/v20",
    "/fonts/inter/v20/OFL.txt",
    "/fonts/inter/v20/latin.woff2",
    "/_next/static/chunks/main.js",
    "/_next/static/css/app.css",
    "/_next/image?url=%2Fa.png&w=64&q=75",
    "/favicon.ico",
    "/icon.svg",
    "/manifest.webmanifest",
  ])("never answers the static asset %s with a sign-in redirect", (url) => {
    expect(runsOn(url)).toBe(false);
  });

  it.each(["/fontsx", "/fonts-admin", "/workflows/42/overview", "/", "/api/health", "/data.json", "/sso-callback", "/join/inv-1"])(
    "runs on %s",
    (url) => {
      expect(runsOn(url)).toBe(true);
    },
  );
});
