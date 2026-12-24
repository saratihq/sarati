import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import IntegrationsCallback from "@/components/IntegrationsCallback";

const { push, params } = vi.hoisted(() => ({ push: vi.fn(), params: { now: "" } }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(params.now),
}));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  completeIntegrationOAuth: vi.fn(),
}));

const connection = { id: "new", provider: "asana", display_name: null, auth_type: "oauth2", status: "active" } as const;

describe("IntegrationsCallback", () => {
  const opener = { closed: false, postMessage: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(window, "close").mockReturnValue(undefined);
    window.opener = opener;
  });
  afterEach(() => {
    window.opener = null;
  });

  it("tells the page that opened it which connection was made", async () => {
    params.now = "code=c&state=s";
    vi.mocked(api.completeIntegrationOAuth).mockResolvedValue({ status: "ok", connection });
    render(<IntegrationsCallback />);
    await waitFor(() => expect(window.close).toHaveBeenCalled());
    expect(opener.postMessage).toHaveBeenCalledExactlyOnceWith(
      { type: "orchestr-oauth", state: "s", ok: true, connection },
      window.location.origin,
    );
  });

  it.each([
    { what: "with the state it was sent", query: "error=access_denied&state=s", state: "s" },
    { what: "though the app sent no state", query: "error=access_denied", state: null },
  ])("tells it why none was made, $what", async ({ query, state }) => {
    params.now = query;
    render(<IntegrationsCallback />);
    await waitFor(() => expect(window.close).toHaveBeenCalled());
    expect(opener.postMessage).toHaveBeenCalledExactlyOnceWith(
      { type: "orchestr-oauth", state, ok: false, error: "The provider didn't authorize the connection (access_denied)" },
      window.location.origin,
    );
  });

  it("tells it which sign-in the service couldn't finish", async () => {
    params.now = "code=c&state=s";
    vi.mocked(api.completeIntegrationOAuth).mockRejectedValue(new Error("The app is unknown"));
    render(<IntegrationsCallback />);
    await waitFor(() => expect(window.close).toHaveBeenCalled());
    expect(opener.postMessage).toHaveBeenCalledExactlyOnceWith(
      { type: "orchestr-oauth", state: "s", ok: false, error: "The app is unknown" },
      window.location.origin,
    );
  });

  it("says it on the page itself where nothing opened it", async () => {
    window.opener = null;
    params.now = "code=c&state=s";
    vi.mocked(api.completeIntegrationOAuth).mockResolvedValue({ status: "ok", connection });
    render(<IntegrationsCallback />);
    expect(await screen.findByText("Connected asana")).toBeVisible();
    expect(window.close).not.toHaveBeenCalled();
  });
});
