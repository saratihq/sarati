import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import ConnectionsDialog from "@/components/ConnectionsDialog";
import { alertsAdded } from "@/lib/alertsAdded.testing";
import * as byo from "@/lib/byoConnect";
import { useToasts } from "@/lib/toast";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnections: vi.fn(),
  listManagedApps: vi.fn(),
  getConnectionCapabilities: vi.fn(),
  listIntegrationProviders: vi.fn(),
  getNodeIconsBatch: vi.fn(),
  createTokenConnection: vi.fn(),
  testConnection: vi.fn(),
  deleteConnection: vi.fn(async () => undefined),
  connectionAccount: vi.fn(async () => ({ account: null })),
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

describe("ConnectionsDialog: a pasted key", () => {
  const HUBSPOT: byo.ByoApp = { slug: "hubspot", name: "HubSpot", scheme: { type: "custom" } };
  const REFUSED = "The app refuses this key — connect again with a new one.";
  const OPEN = "This key couldn't be checked, because the app gave no clear answer — test it again later.";
  const row = (more: Partial<api.Connection>): api.Connection => ({
    id: "c1",
    provider: "hubspot",
    display_name: "Sales",
    auth_type: "token",
    status: "active",
    ...more,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    useToasts.setState({ toasts: [] });
    vi.mocked(api.getConnectionCapabilities).mockResolvedValue({ managed_available: true } as never);
    listManagedApps.mockResolvedValue({ apps: [] });
    loadByoApps.mockResolvedValue([GITHUB, HUBSPOT]);
  });

  async function open(connection: api.Connection) {
    vi.mocked(api.listConnections).mockResolvedValue({ connections: [connection] } as never);
    render(<ConnectionsDialog open onClose={vi.fn()} />);
    // The dialog fades in from nothing.
    await waitFor(() => expect(screen.getByText("Sales")).toBeVisible());
    return userEvent.setup();
  }

  const chip = () => screen.getByRole("button", { name: "Test Sales" }).closest(".flex-wrap")!;
  const dot = () => chip().querySelector<HTMLElement>("[aria-hidden][title]")!.style.background;

  it("says on the connection what its last check left open, and offers no Reconnect for it", async () => {
    await open(row({ status_reason: OPEN }));
    expect(screen.getByText(OPEN)).toBeVisible();
    expect(dot()).toBe("var(--orchestr-warning)");
    expect(screen.queryByRole("button", { name: "Reconnect Sales" })).not.toBeInTheDocument();
  });

  it("says nothing more on one whose check found nothing", async () => {
    await open(row({ status_reason: null }));
    expect(chip()).toHaveTextContent(/SalesTest$/);
    expect(dot()).toBe("var(--orchestr-success)");
  });

  it("is still called connected when a Test settles nothing", async () => {
    const user = await open(row({}));
    vi.mocked(api.testConnection).mockResolvedValue({ ok: false, status: "active", detail: OPEN });
    await user.click(screen.getByRole("button", { name: "Test Sales" }));
    expect(useToasts.getState().toasts).toMatchObject([
      { kind: "warning", title: "Sales is still connected", description: OPEN },
    ]);
  });

  it("is entered anew by Reconnect, under its name, and the old connection goes", async () => {
    const user = await open(row({ status: "failed", status_reason: REFUSED }));
    expect(screen.getByText(REFUSED)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Reconnect Sales" }));
    expect(screen.getByText("Connect HubSpot")).toBeVisible();
    expect(screen.getByTestId("byo-token")).toHaveFocus();

    vi.mocked(api.createTokenConnection).mockResolvedValue({ id: "c2" } as never);
    vi.mocked(api.testConnection).mockResolvedValue({ ok: true, status: "active" });
    await user.type(screen.getByTestId("byo-token"), "made-up-key");
    await user.click(screen.getByRole("button", { name: "Connect" }));
    expect(api.createTokenConnection).toHaveBeenCalledWith(expect.objectContaining({ provider: "hubspot", display_name: "Sales" }));
    expect(vi.mocked(api.deleteConnection).mock.calls).toEqual([["c1"]]);
    expect(api.testConnection).toHaveBeenCalledWith("c2");
  });

  it("stays when another app is picked instead, and Reconnect opens its form again", async () => {
    const user = await open(row({ status: "failed", status_reason: REFUSED }));
    await user.click(screen.getByRole("button", { name: "Reconnect Sales" }));
    await user.click(screen.getByRole("button", { name: "All apps" }));
    await user.click(screen.getByTestId("byo-app-github"));
    vi.mocked(api.createTokenConnection).mockResolvedValue({ id: "c3" } as never);
    vi.mocked(api.testConnection).mockResolvedValue({ ok: true, status: "active" });
    await user.type(screen.getByTestId("byo-token"), "made-up-key");
    await user.click(screen.getByRole("button", { name: "Connect" }));
    expect(api.createTokenConnection).toHaveBeenCalledWith(expect.objectContaining({ provider: "github", display_name: undefined }));
    expect(api.deleteConnection).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Reconnect Sales" }));
    expect(screen.getByText("Connect HubSpot")).toBeVisible();
  });

  it("stays when its app takes no pasted key here and a key is saved for another", async () => {
    const user = await open(row({ provider: "no-longer-listed", status: "failed", status_reason: REFUSED }));
    await user.click(screen.getByRole("button", { name: "Reconnect Sales" }));
    await user.click(screen.getByTestId("byo-app-github"));
    vi.mocked(api.createTokenConnection).mockResolvedValue({ id: "c5" } as never);
    vi.mocked(api.testConnection).mockResolvedValue({ ok: true, status: "active" });
    await user.type(screen.getByTestId("byo-token"), "made-up-key");
    await user.click(screen.getByRole("button", { name: "Connect" }));
    expect(api.createTokenConnection).toHaveBeenCalledWith(expect.objectContaining({ provider: "github", display_name: undefined }));
    expect(api.deleteConnection).not.toHaveBeenCalled();
  });

  it("stays when Reconnect is left for one-click connect and a key is saved for the same app later", async () => {
    const user = await open(row({ status: "failed", status_reason: REFUSED }));
    await user.click(screen.getByRole("button", { name: "Reconnect Sales" }));
    await user.click(screen.getByRole("button", { name: "All apps" }));
    await user.click(screen.getByRole("button", { name: "Back to one-click connect" }));
    await user.click(screen.getByRole("button", { name: "Use your own credentials →" }));
    await user.click(screen.getByTestId("byo-app-hubspot"));
    vi.mocked(api.createTokenConnection).mockResolvedValue({ id: "c4" } as never);
    vi.mocked(api.testConnection).mockResolvedValue({ ok: true, status: "active" });
    await user.type(screen.getByTestId("byo-token"), "made-up-key");
    await user.click(screen.getByRole("button", { name: "Connect" }));
    expect(api.createTokenConnection).toHaveBeenCalledWith(expect.objectContaining({ provider: "hubspot", display_name: undefined }));
    expect(api.deleteConnection).not.toHaveBeenCalled();
  });
});
