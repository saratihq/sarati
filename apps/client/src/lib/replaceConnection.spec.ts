import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import { retireReplaced } from "@/lib/replaceConnection";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnections: vi.fn(),
  renameConnection: vi.fn(),
  testConnection: vi.fn(async () => ({ ok: false, status: "expired" })),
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

  it("keeps an old one that couldn't be tested, as it may work by now", async () => {
    vi.mocked(api.testConnection).mockRejectedValueOnce(new api.ApiError("Too many tests", 429));
    await expect(retireReplaced(OLD, "new", true)).resolves.toContain("It couldn't be tested just now");
    expect(envApi.deleteConnection).not.toHaveBeenCalled();
    expect(api.renameConnection).not.toHaveBeenCalled();
  });

  it("gives its name on where it is gone already, which no test of it can say", async () => {
    vi.mocked(api.testConnection).mockRejectedValueOnce(new api.ApiError("Connection not found", 404));
    vi.mocked(api.listConnections).mockResolvedValue({ connections: [NEW] });
    await expect(retireReplaced(OLD, "new", true)).resolves.toBeNull();
    expect(api.renameConnection).toHaveBeenCalledExactlyOnceWith("new", "Sales");
  });
});
