import { describe, expect, it } from "vitest";

import { composerDisabledHint } from "./useComposerAvailable";

const personal = { kind: "personal" } as const;

describe("composerDisabledHint", () => {
  it.each([
    ["Acme", "Acme"],
    [null, "this organization"],
  ])("in an organization says whose key is missing and who adds it, for yours is not used there (%s)", (name, words) => {
    expect(composerDisabledHint({ available: false, reason: "anthropic_api_key_missing" }, { kind: "team", name })).toBe(
      `AI composer needs an Anthropic API key for ${words} — an owner or admin adds it in Settings`,
    );
  });

  it("says a rate-limited visitor asked too often, not that a key is missing", () => {
    expect(composerDisabledHint({ available: false, reason: "rate_limited" }, personal)).toBe(
      "AI composer: too many requests — try again in a minute",
    );
  });

  it("keeps one hint per other reason", () => {
    expect(composerDisabledHint({ available: false, reason: "anthropic_api_key_missing" }, personal)).toBe(
      "AI composer needs an Anthropic API key — add one under Settings",
    );
    expect(composerDisabledHint({ available: false, reason: "caller_auth_unconfigured" }, personal)).toBe(
      "AI composer isn't configured on this instance — see docs",
    );
    expect(composerDisabledHint({ available: false, reason: "unreachable" }, personal)).toBe(
      "AI composer isn't available on this instance",
    );
  });
});
