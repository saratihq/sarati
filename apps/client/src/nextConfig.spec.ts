import { describe, expect, it } from "vitest";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import nextConfig from "../next.config";

describe("next.config redirects", () => {
  it("sends a Delete account resumed at the old /settings to Security, which keeps its query", async () => {
    expect(await nextConfig.redirects?.()).toEqual([
      {
        source: "/settings",
        has: [{ type: "query", key: "delete", value: "1" }],
        destination: SETTINGS_PAGE.security,
        permanent: false,
      },
    ]);
  });
});
