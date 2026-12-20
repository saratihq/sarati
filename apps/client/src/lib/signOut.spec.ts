import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { keepAttempt } from "@/lib/keptAttempts";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { signOut } from "@/lib/signOut";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  createApiKey: vi.fn(),
  revokeApiKey: vi.fn(),
  signOut: vi.fn(),
}));

const order: string[] = [];

beforeEach(() => {
  order.length = 0;
  writeLocalSession("a-sarati-session", new Date(Date.now() + 3_600_000).toISOString());
  vi.mocked(api.createApiKey).mockResolvedValue({ id: "made", name: "Build agent", key: "ork_x", prefix: "ork_x", created_at: null });
  vi.mocked(api.revokeApiKey).mockImplementation(async (id) => void order.push(`revoked ${id}`));
  vi.mocked(api.signOut).mockImplementation(async () => void order.push("signed out"));
});

afterEach(() => {
  clearLocalSession();
  sessionStorage.clear();
});

describe("signOut", () => {
  it("revokes the key an attempt this tab holds made before the session ends", async () => {
    await keepAttempt({ name: "Build agent", scopes: ["workflow:read"], idempotencyKey: "idem-held", user: null });
    await signOut();
    expect(order).toEqual(["revoked made", "signed out"]);
  });

  it("rejects, as the service's sign-out does, when the session didn't end", async () => {
    vi.mocked(api.signOut).mockRejectedValue(new Error("Sarati didn't confirm it, so this device is still signed in."));
    await expect(signOut()).rejects.toThrow("still signed in");
  });
});
