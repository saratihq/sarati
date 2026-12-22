import { renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { useSessionUserId } from "@/lib/useSessionUserId";

const tokenOf = (sub: string) => `h.${btoa(JSON.stringify({ sub }))}.s`;

afterEach(clearLocalSession);

it("is whoever was signed in when the page opened, even once the session ends or another begins", () => {
  writeLocalSession(tokenOf("user-1"), "");
  const { result, rerender } = renderHook(useSessionUserId);
  clearLocalSession();
  rerender();
  expect(result.current).toBe("user-1");
  writeLocalSession(tokenOf("user-2"), "");
  rerender();
  expect(result.current).toBe("user-1");
});
