import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SecondFactorRequired } from "@/api/client";
import {
  SECOND_FACTOR_KEY,
  backupCodeAmiss,
  backupCodeOf,
  factorOf,
  factorReady,
  forgetSecondFactorStep,
  keepSecondFactorStep,
  keptSecondFactorStep,
} from "@/lib/secondFactor";

const STEP: SecondFactorRequired = { second_factor_required: true, second_factor_token: "sf-1", expires_in: 300, expires_at: "" };

beforeEach(() => {
  window.sessionStorage.clear();
  vi.useFakeTimers({ now: new Date("2026-12-14T10:00:00Z") });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the step a tab keeps", () => {
  it("times the step from now by the seconds the service gave, and keeps no password", () => {
    const kept = keepSecondFactorStep(STEP, "google", "/workflows");
    expect(kept).toEqual({ token: "sf-1", expiresAt: Date.parse("2026-12-14T10:05:00Z"), door: "google", returnTo: "/workflows" });
    expect(JSON.parse(window.sessionStorage.getItem(SECOND_FACTOR_KEY) ?? "null")).toEqual(kept);
  });

  it("hands a step only to the doors that asked for it", () => {
    keepSecondFactorStep(STEP, "github");
    expect(keptSecondFactorStep(["password", "reset"])).toBeNull();
    expect(keptSecondFactorStep(["google"])).toBeNull();
    expect(keptSecondFactorStep(["github"])).toMatchObject({ token: "sf-1", door: "github" });
  });

  it("forgets it", () => {
    keepSecondFactorStep(STEP, "password");
    forgetSecondFactorStep();
    expect(keptSecondFactorStep(["password"])).toBeNull();
  });

  it.each([
    ["not JSON", "{"],
    ["an empty token", JSON.stringify({ token: "", expiresAt: 1, door: "password" })],
    ["an unknown door", JSON.stringify({ token: "t", expiresAt: 1, door: "saml" })],
    ["a time that isn't a number", JSON.stringify({ token: "t", expiresAt: "soon", door: "password" })],
    ["a return that isn't a path", JSON.stringify({ token: "t", expiresAt: 1, door: "oidc", returnTo: 7 })],
  ])("takes nothing up from storage holding %s", (_, stored) => {
    window.sessionStorage.setItem(SECOND_FACTOR_KEY, stored);
    expect(keptSecondFactorStep(["password", "reset", "google", "github", "oidc"])).toBeNull();
  });
});

describe("a second factor as typed", () => {
  it.each([
    ["ABCD-EFGH-IJKL-MNOP", "ABCDEFGHIJKLMNOP"],
    ["abcd efgh ijkl mnop", "ABCDEFGHIJKLMNOP"],
    [" abcdefgh234567AB ", "ABCDEFGH234567AB"],
  ])("reads %j as the backup code %s, as the service does", (typed, code) => {
    expect(backupCodeOf(typed)).toBe(code);
    expect(factorOf({ mode: "backup", value: typed })).toEqual({ backup_code: code });
  });

  it.each(["ABCD-EFGH-IJKL-MNO", "ABCD-EFGH-IJKL-MNOPQ", "ABCD-EFGH-IJKL-MN01", "ABCD_EFGH_IJKL_MNOP"])(
    "takes %j for no backup code, spending no try on it",
    (typed) => {
      expect(backupCodeOf(typed)).toBeNull();
      expect(factorReady({ mode: "backup", value: typed })).toBe(false);
    },
  );

  it.each([
    ["", false, false],
    ["ABCD-EFGH", false, false],
    ["ABCD-EFGH", true, true],
    ["abcd efgh ijkl mnop", true, false],
    ["ABCD-EFGH-IJKL-MN0P", false, true],
    ["ABCD-EFGH-IJKL-MNOP-Q", false, true],
    ["ABCD_EFGH", false, true],
  ])("finds %j amiss as a backup code, sent: %s, %s", (typed, sent, amiss) => {
    expect(backupCodeAmiss(typed, sent)).toBe(amiss);
  });

  it("takes six digits, and only six, for an authenticator code", () => {
    expect(factorReady({ mode: "totp", value: "123456" })).toBe(true);
    expect(factorReady({ mode: "totp", value: "12345" })).toBe(false);
    expect(factorReady({ mode: "totp", value: "1234567" })).toBe(false);
    expect(factorOf({ mode: "totp", value: "123456" })).toEqual({ totp: "123456" });
  });
});
