import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import { retireReplaced } from "@/lib/replaceConnection";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnections: vi.fn(),
  renameConnection: vi.fn(),
}));
vi.mock("@/api/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof envApi>()),
  deleteConnection: vi.fn(),
}));

describe("retireReplaced", () => {
  const OLD: api.Connection = { id: "old", provider: "asana", display_name: "Sales", auth_type: "oauth2", status: "expired" };
  const NEW: api.Connection = { id: "new", provider: "asana", display_name: null, auth_type: "oauth2", status: "active" };

  beforeEach(() => void vi.mocked(api.listConnections).mockResolvedValue({ connections: [OLD, NEW] }));

  it("removes the old one, and gives the new one its name", async () => {
    await expect(retireReplaced(OLD, "new", true)).resolves.toBeNull();
    expect(envApi.deleteConnection).toHaveBeenCalledExactlyOnceWith("old");
    expect(api.renameConnection).toHaveBeenCalledExactlyOnceWith("new", "Sales");
  });

  it.each([
    { what: "is of another app", connections: [OLD, { ...NEW, provider: "hubspot" }] },
    { what: "is gone again", connections: [OLD] },
    { what: "is of another app, and the old one is gone already", connections: [{ ...NEW, provider: "hubspot" }] },
  ])("removes and names nothing where the new one $what", async ({ connections }) => {
    vi.mocked(api.listConnections).mockResolvedValue({ connections });
    await expect(retireReplaced(OLD, "new", true)).resolves.toBe("No new connection of the same app was found, so it wasn't removed.");
    expect(envApi.deleteConnection).not.toHaveBeenCalled();
    expect(api.renameConnection).not.toHaveBeenCalled();
  });
});
