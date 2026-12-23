import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import ConnectionsDialog from "@/components/ConnectionsDialog";
import { alertsAdded } from "@/lib/alertsAdded.testing";
import * as byo from "@/lib/byoConnect";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnections: vi.fn(),
  listManagedApps: vi.fn(),
  getConnectionCapabilities: vi.fn(),
  listIntegrationProviders: vi.fn(),
  getNodeIconsBatch: vi.fn(),
}));
vi.mock("@/lib/byoConnect", async (importOriginal) => ({
  ...(await importOriginal<typeof byo>()),
  loadByoApps: vi.fn(),
}));

const listManagedApps = vi.mocked(api.listManagedApps);
const loadByoApps = vi.mocked(byo.loadByoApps);
const DOWN = "Can't reach the Sarati server.";
const GITHUB: byo.ByoApp = { slug: "github", name: "GitHub", scheme: { type: "custom" } };

beforeEach(() => {
  vi.mocked(api.listConnections).mockResolvedValue({ connections: [] } as never);
  vi.mocked(api.listIntegrationProviders).mockResolvedValue({ providers: [] } as never);
  vi.mocked(api.getNodeIconsBatch).mockResolvedValue({} as never);
});

async function retryByKeyboard(failAgain: () => void) {
  const user = userEvent.setup();
  render(<ConnectionsDialog open onClose={vi.fn()} />);
  const retry = await screen.findByRole("button", { name: "Retry" });
  act(() => retry.focus());
  const added = alertsAdded();

  await user.keyboard("{Enter}");
  expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
  await user.keyboard("{Enter}");
  await act(async () => failAgain());
  expect(added).toEqual([DOWN]);
  expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();

  await user.keyboard("{Enter}");
  return user;
}

describe("ConnectionsDialog: apps that failed to load", () => {
  it("holds the managed apps' Retry, reading Retrying…, says so afresh when that fails, and hands focus to the apps once they load", async () => {
    vi.mocked(api.getConnectionCapabilities).mockResolvedValue({ managed_available: true } as never);
    loadByoApps.mockResolvedValue([]);
    const again = Promise.withResolvers<{ apps: api.ManagedApp[] }>();
    const last = Promise.withResolvers<{ apps: api.ManagedApp[] }>();
    listManagedApps.mockRejectedValueOnce(new Error(DOWN)).mockReturnValueOnce(again.promise).mockReturnValueOnce(last.promise);

    const user = await retryByKeyboard(() => again.reject(new Error(DOWN)));
    expect(listManagedApps).toHaveBeenCalledTimes(3);
    await act(async () => last.resolve({ apps: [{ slug: "slack", name: "Slack" }] }));

    const slack = screen.getByRole("button", { name: /Slack/ });
    expect(document.activeElement).toContainElement(slack);
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    await user.tab();
    expect(slack).toHaveFocus();
  });

  it("holds the own-credentials Retry, reading Retrying…, says so afresh when that fails, and leaves focus where the form puts it once it loads", async () => {
    vi.mocked(api.getConnectionCapabilities).mockResolvedValue({ managed_available: false } as never);
    listManagedApps.mockResolvedValue({ apps: [] });
    const again = Promise.withResolvers<byo.ByoApp[]>();
    const last = Promise.withResolvers<byo.ByoApp[]>();
    loadByoApps.mockRejectedValueOnce(new Error(DOWN)).mockReturnValueOnce(again.promise).mockReturnValueOnce(last.promise);

    await retryByKeyboard(() => again.reject(new Error(DOWN)));
    expect(loadByoApps).toHaveBeenCalledTimes(3);
    await act(async () => last.resolve([GITHUB]));

    expect(screen.getByLabelText("Search BYO apps")).toHaveFocus();
  });
});

describe("ConnectionsDialog: a connected account that has expired", () => {
  it("wraps where it has no room, a long name too, with what belongs together on one line", async () => {
    vi.mocked(api.getConnectionCapabilities).mockResolvedValue({ managed_available: true } as never);
    loadByoApps.mockResolvedValue([]);
    listManagedApps.mockResolvedValue({ apps: [] });
    const expired = { id: "c1", provider: "google_sheets", display_name: "Sheets for operations", auth_type: "oauth2", status: "expired", created_at: "2026-12-01T00:00:00Z" };
    vi.mocked(api.listConnections).mockResolvedValue({ connections: [expired] } as never);
    render(<ConnectionsDialog open onClose={vi.fn()} />);

    const name = await screen.findByText("Sheets for operations");
    expect(name).toHaveClass("min-w-0", "wrap-anywhere");
    const [test, reconnect] = ["Test", "Reconnect"].map((does) => screen.getByRole("button", { name: `${does} Sheets for operations` }));
    expect(name.closest(".flex-wrap")).toHaveClass("max-w-full", "min-h-7");
    expect(name.closest(".flex-wrap")).toContainElement(test!);
    expect(test!.parentElement!.children).toHaveLength(3);
    expect(test!.parentElement).toContainElement(screen.getByRole("button", { name: "Remove Sheets for operations" }));
    expect(reconnect!.parentElement).toHaveTextContent("ExpiredReconnect");
  });
});
