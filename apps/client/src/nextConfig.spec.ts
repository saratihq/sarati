import { getRedirectUrl, unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import nextConfig from "../next.config";

const ORIGIN = "https://app.sarati.test";

describe("next.config redirects", () => {
  it("sends a Delete account resumed at the old /settings to Security, which keeps its query", async () => {
    expect(await nextConfig.redirects?.()).toContainEqual({
      source: "/settings",
      has: [{ type: "query", key: "delete", value: "1" }],
      destination: SETTINGS_PAGE.security,
      permanent: false,
    });
  });

  it("sends a stale link to Clerk's old landing page to the app, temporarily", async () => {
    const response = await unstable_getResponseFromNextConfig({ url: `${ORIGIN}/sso-callback`, nextConfig });
    expect(response.status).toBe(307);
    expect(getRedirectUrl(response)).toBe(`${ORIGIN}/`);
  });

  it("leaves every other path to the app", async () => {
    for (const path of ["/sso-callbackx", "/sso", "/login"]) {
      const response = await unstable_getResponseFromNextConfig({ url: `${ORIGIN}${path}`, nextConfig });
      expect(getRedirectUrl(response)).toBeNull();
    }
  });
});

describe("next.config headers", () => {
  it.each(["/", "/login", "/join/a-token", "/settings/security", "/workflows/w1/edit", "/oauth/authorize?request=h1", "/no-such-page"])(
    "lets no other site show %s in a frame, where a click could be led astray",
    async (path) => {
      const response = await unstable_getResponseFromNextConfig({ url: `${ORIGIN}${path}`, nextConfig });
      expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
    },
  );

  it("leaks the request of the page that approves an agent to no other site", async () => {
    const response = await unstable_getResponseFromNextConfig({ url: `${ORIGIN}/oauth/authorize?request=h1`, nextConfig });
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
