import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { renderInApp } from "./AppProviders.testing";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listApiKeys: vi.fn(),
  createApiKey: vi.fn(),
  revokeApiKey: vi.fn(),
}));

afterEach(() => {
  clearLocalSession();
  sessionStorage.clear();
});

describe("AppProviders", () => {
  it("guards a held Enter from the first keystroke, before any dialog has opened: a repeat presses nothing focus moved to", () => {
    renderInApp(
      <>
        <button type="button">Dismiss</button>
        <button type="button">Delete account</button>
      </>,
    );

    fireEvent.keyDown(screen.getByRole("button", { name: "Dismiss" }), { key: "Enter", code: "Enter" });
    expect(fireEvent.keyDown(screen.getByRole("button", { name: "Delete account" }), { key: "Enter", code: "Enter", repeat: true })).toBe(false);
  });

  it("revokes, on a signed-in page, the key an attempt a reloaded or closed page never settled made", async () => {
    vi.mocked(api.createApiKey).mockResolvedValue({ id: "k-left", name: "Build agent", key: "ork_left_secret", prefix: "ork_left", created_at: null });
    vi.mocked(api.revokeApiKey).mockResolvedValue(undefined);
    sessionStorage.setItem("sarati:key-attempt:idem-left", JSON.stringify({ name: "Build agent", scopes: ["workflow:read"], before: [], user: null, startedAt: Date.now() }));
    writeLocalSession("a-sarati-session", new Date(Date.now() + 3_600_000).toISOString());

    renderInApp(<main>page</main>);

    await waitFor(() => expect(api.revokeApiKey).toHaveBeenCalledWith("k-left"));
    expect(api.createApiKey).toHaveBeenCalledWith("Build agent", ["workflow:read"], "idem-left");
    expect(sessionStorage.getItem("sarati:key-attempt:idem-left")).toBeNull();
  });
});
