import { afterEach, describe, expect, it } from "vitest";
import { resumeHref, takeResumeFlag } from "@/lib/resumeFlag";

afterEach(() => window.history.replaceState(null, "", "/"));

describe("resumeFlag", () => {
  it.each([
    ["/settings/security", "two-step", "/settings/security?two-step=1"],
    ["/settings", "change-email", "/settings?change-email=1"],
  ])("asks a plain page %s to take up %s again, as before", (page, flag, href) => {
    expect(resumeHref(page, flag)).toBe(href);
  });

  it("keeps a query and a fragment the page already has", () => {
    expect(resumeHref("/workflows/w1?branch=fix&tab=runs#top", "connect-agent")).toBe("/workflows/w1?branch=fix&tab=runs&connect-agent=1#top");
  });

  it("sets the params beside the flag, after a query the page already has", () => {
    expect(resumeHref("/settings/profile", "confirm-email", { invite: "t 1" })).toBe("/settings/profile?confirm-email=1&invite=t+1");
    expect(resumeHref("/workflows/w1?branch=fix", "connect-agent", { back: "1" })).toBe("/workflows/w1?branch=fix&connect-agent=1&back=1");
  });

  it("takes the flag off the address once, keeping the rest of it", () => {
    window.history.replaceState(null, "", "/workflows/w1?branch=fix&connect-agent=1");
    expect(takeResumeFlag("connect-agent")).toBe(true);
    expect(window.location.pathname + window.location.search).toBe("/workflows/w1?branch=fix");
    expect(takeResumeFlag("connect-agent")).toBe(false);
  });
});
