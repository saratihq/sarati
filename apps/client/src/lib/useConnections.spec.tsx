import { StrictMode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { useActiveConnections } from "@/lib/useConnections";
import { announceNewKey } from "@/store/useNewKeys";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnections: vi.fn(),
}));

describe("useActiveConnections", () => {
  it("lands the list under StrictMode, whose dev-only remount re-runs every effect", async () => {
    vi.mocked(api.listConnections).mockResolvedValue({
      connections: [{ id: "conn-gmail", provider: "gmail", status: "active", auth_type: "managed" }],
    } as Awaited<ReturnType<typeof api.listConnections>>);

    const { result } = renderHook(() => useActiveConnections(), { wrapper: StrictMode });

    await waitFor(() => expect(result.current.connections?.map((c) => c.id)).toEqual(["conn-gmail"]));
  });

  it("offers an account again once the key it was refused with is replaced", async () => {
    const list = (status: string) => ({ connections: [{ id: "c1", provider: "github", status, auth_type: "token" }] }) as Awaited<ReturnType<typeof api.listConnections>>;
    vi.mocked(api.listConnections).mockResolvedValue(list("failed"));
    const { result } = renderHook(() => useActiveConnections());
    await waitFor(() => expect(result.current.connections).toEqual([]));

    vi.mocked(api.listConnections).mockResolvedValue(list("active"));
    act(() => announceNewKey("c1", 1));
    await waitFor(() => expect(result.current.connections?.map((c) => c.id)).toEqual(["c1"]));
  });
});
