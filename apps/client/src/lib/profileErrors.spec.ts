import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ApiError } from "@/api/client";
import { AUTH_ERROR_COPY } from "@/lib/authErrors";
import { PROFILE_ERROR_COPY, profileErrorOf } from "@/lib/profileErrors";

const PROFILE_SERVICE = join(dirname(fileURLToPath(import.meta.url)), "../../../service/src/auth/local/profile.service.ts");

/** The codes Settings → Profile's service answers with itself. */
function serviceCodes(): string[] {
  const source = readFileSync(PROFILE_SERVICE, "utf8");
  return [...new Set([...source.matchAll(/code: '([a-z_]+)'/g)].map(([, code]) => code!))];
}

describe("profileErrors", () => {
  it("explains every code Settings → Profile's service answers with, and words no code no service answers with", () => {
    const codes = serviceCodes();
    expect(codes.length).toBeGreaterThan(4);
    for (const code of codes) expect(Object.keys(PROFILE_ERROR_COPY), code).toContain(code);
    for (const code of Object.keys(PROFILE_ERROR_COPY)) expect([...codes, ...Object.keys(AUTH_ERROR_COPY)], code).toContain(code);
    for (const code of Object.keys(PROFILE_ERROR_COPY)) {
      const copy = profileErrorOf(new ApiError("service words", 400, code, { code }));
      expect(copy.title, code).not.toBe("");
      expect(copy.body, code).not.toBe("");
    }
  });

  it("words the sign-in screens' answers for an email change, and never sends it to sign in", () => {
    expect(profileErrorOf(new ApiError("x", 409, "email_taken", { code: "email_taken" }))).toEqual({
      title: "Another account uses that email",
      body: "Use a different address for this account.",
      action: "start_over",
    });
    expect(profileErrorOf(new ApiError("x", 400, "code_invalid", { attempts_left: 0 })).body).toBe(
      "That was the last try for this email change.",
    );
    expect(profileErrorOf(new ApiError("x", 429, "too_many_codes", {})).title).toBe("No more codes for this email change");
    expect(profileErrorOf(new ApiError("x", 400, "constructor", { code: "constructor" })).title).toBe("Something went wrong");
    expect(profileErrorOf(new TypeError("Failed to fetch")).title).toBe("Can't reach your instance");
  });
});
