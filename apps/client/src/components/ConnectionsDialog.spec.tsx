import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import ConnectionsDialog from "@/components/ConnectionsDialog";
import { alertsAdded } from "@/lib/alertsAdded.testing";
import * as byo from "@/lib/byoConnect";
import * as managed from "@/lib/managedConnect";
import { useToasts } from "@/lib/toast";
import { useNodeIcons } from "@/store/useNodeIcons";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnections: vi.fn(),
  listManagedApps: vi.fn(),
  getConnectionCapabilities: vi.fn(),
  listIntegrationProviders: vi.fn(),
  getNodeIconsBatch: vi.fn(),
  createTokenConnection: vi.fn(),
  testConnection: vi.fn(),
  renameConnection: vi.fn(),
  connectionAccount: vi.fn(async () => ({ account: null })),
}));
vi.mock("@/api/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof envApi>()),
  deleteConnection: vi.fn(),
}));
vi.mock("@/lib/byoConnect", async (importOriginal) => ({
  ...(await importOriginal<typeof byo>()),
  loadByoApps: vi.fn(),
  connectByoOAuth: vi.fn(),
}));
vi.mock("@/lib/managedConnect", async (importOriginal) => ({
  ...(await importOriginal<typeof managed>()),
  connectAppWithFeedback: vi.fn(),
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

describe("ConnectionsDialog: the search", () => {
  const BUFFER: byo.ByoApp = {
    slug: "buffer",
    name: "Buffer",
    scheme: { type: "apiKey", in: "header", name: "Authorization", prefix: "Bearer " },
  };
  const LINKEDIN = { slug: "linkedin", name: "LinkedIn" };

  async function search(
    text: string,
    apps: api.ManagedApp[] = [{ slug: "slack", name: "Slack" }, LINKEDIN],
    own: Promise<byo.ByoApp[]> = Promise.resolve([BUFFER, GITHUB]),
  ) {
    vi.mocked(api.getConnectionCapabilities).mockResolvedValue({ managed_available: true } as never);
    loadByoApps.mockReturnValue(own);
    listManagedApps.mockResolvedValue({ apps });
    const user = userEvent.setup();
    render(<ConnectionsDialog open onClose={vi.fn()} />);
    await screen.findByRole("button", { name: /Slack/ });
    await user.type(screen.getByLabelText("Search apps"), text);
    return user;
  }

  it("finds an app that has no one-click sign-in, and opens the form for its key", async () => {
    const user = await search("buffer");
    expect(screen.getByText("With your own credentials")).toBeInTheDocument();
    expect(screen.queryByText(/No apps match/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Buffer" }));
    expect(screen.getByText("Connect Buffer")).toBeInTheDocument();
    expect(screen.getByLabelText("API key")).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "All apps" }));
    await user.click(screen.getByRole("button", { name: "Back to one-click connect" }));
    await user.click(screen.getByTestId("use-own-credentials"));
    expect(screen.queryByText("Connect Buffer")).not.toBeInTheDocument();
    expect(screen.getByTestId("byo-app-github")).toBeInTheDocument();
  });

  it.each(["linkedin page", "LinkedIn company", "social"])("finds Buffer by what it posts to: %s", async (text) => {
    await search(text);
    expect(screen.getByTestId("byo-app-buffer")).toBeInTheDocument();
    expect(screen.queryByTestId("byo-app-github")).not.toBeInTheDocument();
  });

  it("finds an app only when every word fits", async () => {
    await search("linkedin invoices");
    expect(screen.getByText(/No apps match/)).toBeInTheDocument();
  });

  it("shows the logo of an app that has no one-click sign-in", async () => {
    useNodeIcons.setState({ icons: {}, pending: new Set() });
    vi.mocked(api.getNodeIconsBatch).mockImplementation(async (types) =>
      Object.fromEntries(types.map((type) => [type, type === "buffer.connection" ? "data:image/svg+xml,<svg/>" : null])),
    );
    await search("buffer");
    expect(screen.getByTestId("byo-app-buffer").querySelector("img")).toHaveAttribute("src", "data:image/svg+xml,<svg/>");
  });

  it("puts one-click apps first", async () => {
    await search("linkedin");
    const linkedin = screen.getByRole("button", { name: /LinkedIn/ });
    expect(linkedin.compareDocumentPosition(screen.getByTestId("byo-app-buffer"))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("offers an app that also signs in with one click only once", async () => {
    await search("buffer", [{ slug: "slack", name: "Slack" }, { slug: "buffer", name: "Buffer" }]);
    expect(screen.getAllByRole("button", { name: /Buffer/ })).toHaveLength(1);
    expect(screen.queryByTestId("byo-app-buffer")).not.toBeInTheDocument();
  });

  it("says so when nothing fits", async () => {
    await search("zzz");
    expect(screen.getByText("No apps match “zzz”.")).toBeInTheDocument();
  });

  it("says nothing about a match while the apps for own credentials still load", async () => {
    const own = Promise.withResolvers<byo.ByoApp[]>();
    await search("buffer", undefined, own.promise);
    expect(screen.getByRole("status", { name: /loading/i })).toBeInTheDocument();
    expect(screen.queryByText(/No apps match/)).not.toBeInTheDocument();

    await act(async () => own.resolve([BUFFER]));
    expect(screen.getByTestId("byo-app-buffer")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: /loading/i })).not.toBeInTheDocument();
  });

  it("offers a Retry when the apps for own credentials didn't load, and finds the app after it", async () => {
    const user = await search("buffer", undefined, Promise.reject(new Error(DOWN)));
    expect(screen.getByRole("alert")).toHaveTextContent(`Apps for your own credentials didn't load: ${DOWN}`);
    expect(screen.queryByText(/No apps match/)).not.toBeInTheDocument();

    loadByoApps.mockResolvedValue([BUFFER]);
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByTestId("byo-app-buffer")).toBeInTheDocument();
    expect(screen.getByTestId("use-own-credentials")).toBeInTheDocument();
  });

  it("asks for both again with one Retry when nothing loaded", async () => {
    vi.mocked(api.getConnectionCapabilities).mockResolvedValue({ managed_available: true } as never);
    loadByoApps.mockRejectedValueOnce(new Error(DOWN)).mockResolvedValue([BUFFER]);
    listManagedApps.mockRejectedValueOnce(new Error(DOWN)).mockResolvedValue({ apps: [{ slug: "slack", name: "Slack" }] });
    render(<ConnectionsDialog open onClose={vi.fn()} />);

    await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: /Slack/ })).toBeInTheDocument();
    expect(await screen.findByTestId("use-own-credentials")).toBeInTheDocument();
  });
});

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

    expect(screen.getByLabelText("Search apps")).toHaveFocus();
  });
});

describe("ConnectionsDialog: a one-click app", () => {
  it("keeps the focus on its tile while the sign-in is open, and opens no second one", async () => {
    vi.mocked(api.getConnectionCapabilities).mockResolvedValue({ managed_available: true } as never);
    listManagedApps.mockResolvedValue({ apps: [{ slug: "slack", name: "Slack" }] } as never);
    loadByoApps.mockResolvedValue([]);
    const answer = Promise.withResolvers<string | null>();
    vi.mocked(managed.connectAppWithFeedback).mockReturnValue(answer.promise);
    render(<ConnectionsDialog open onClose={vi.fn()} />);
    const tile = await screen.findByRole("button", { name: "Connect Slack" });
    act(() => tile.focus());

    await userEvent.keyboard("{Enter}{Enter}");
    expect(managed.connectAppWithFeedback).toHaveBeenCalledTimes(1);
    expect(tile).toHaveFocus();
    expect(tile).toHaveAttribute("aria-disabled", "true");
    await act(async () => answer.resolve(null));
    expect(tile).toHaveFocus();
    expect(tile).toHaveAttribute("aria-disabled", "false");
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

describe("ConnectionsDialog: accounts of one app", () => {
  it("carry the day they were connected only where they would read the same, in their buttons and in the question too", async () => {
    vi.mocked(api.getConnectionCapabilities).mockResolvedValue({ managed_available: true } as never);
    loadByoApps.mockResolvedValue([]);
    listManagedApps.mockResolvedValue({ apps: [] });
    const row = (id: string, day: string, over: Partial<api.Connection> = {}) =>
      ({ id, provider: "airtable", display_name: null, auth_type: "token", status: "active", account: null, created_at: `2026-12-${day}T12:00:00Z`, ...over }) as api.Connection;
    const connections = [row("c1", "20"), row("c2", "21"), row("c3", "22", { display_name: "Orders" }), row("c4", "22", { provider: "slack" })];
    vi.mocked(api.listConnections).mockResolvedValue({ connections } as never);
    render(<ConnectionsDialog open onClose={vi.fn()} />);

    const tests = (await screen.findAllByRole("button", { name: /^Test / })).map((button) => button.getAttribute("aria-label"));
    expect(tests).toEqual(["Test Airtable, connected Dec 20, 2026", "Test Airtable, connected Dec 21, 2026", "Test Orders", "Test Slack"]);
    expect(screen.getAllByText(/^connected /).map((day) => day.textContent)).toEqual(["connected Dec 20, 2026", "connected Dec 21, 2026"]);

    await userEvent.click(screen.getByRole("button", { name: "Disconnect Airtable, connected Dec 21, 2026" }));
    expect(screen.getByRole("dialog", { name: "Disconnect Airtable, connected Dec 21, 2026?" })).toBeInTheDocument();
  });

  it("are told apart by their address, in their buttons and in the question", async () => {
    vi.mocked(api.getConnectionCapabilities).mockResolvedValue({ managed_available: true } as never);
    loadByoApps.mockResolvedValue([]);
    listManagedApps.mockResolvedValue({ apps: [] });
    const row = (id: string, email: string, display_name: string | null = null) =>
      ({ id, provider: "airtable", display_name, auth_type: "token", status: "active", account: { id, email, handle: null, name: null }, created_at: "2026-12-20T12:00:00Z" }) as api.Connection;
    const connections = [row("c1", "stock@vale.example"), row("c2", "sales@vale.example"), row("c3", "till@vale.example", "Orders"), row("c4", "ana@vale.example", "ana@vale.example")];
    vi.mocked(api.listConnections).mockResolvedValue({ connections } as never);
    render(<ConnectionsDialog open onClose={vi.fn()} />);

    const tests = (await screen.findAllByRole("button", { name: /^Test / })).map((button) => button.getAttribute("aria-label"));
    expect(tests).toEqual(["Test Airtable, stock@vale.example", "Test Airtable, sales@vale.example", "Test Orders, till@vale.example", "Test ana@vale.example"]);

    await userEvent.click(screen.getByRole("button", { name: "Disconnect Airtable, sales@vale.example" }));
    expect(screen.getByRole("dialog", { name: "Disconnect Airtable, sales@vale.example?" })).toBeInTheDocument();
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

  it("offers no Test where its app can't be asked, unless it stopped working", async () => {
    await open(row({ checkable: false, last_checked_at: "2026-12-20T12:00:00Z" }));
    expect(screen.queryByRole("button", { name: "Test Sales" })).not.toBeInTheDocument();
    expect(screen.getByTitle("Saved — its key can't be checked")).toBeInTheDocument();
    cleanup();
    await open(row({ checkable: false, status: "failed", status_reason: "It can no longer be read.", last_checked_at: "2026-12-20T12:00:00Z" }));
    expect(screen.getByRole("button", { name: "Test Sales" })).toBeVisible();
    expect(screen.getAllByTitle("It can no longer be read.")).toHaveLength(2);
    cleanup();
    await open(row({ last_checked_at: new Date(Date.now() - 3_600_000).toISOString() }));
    expect(screen.getByTitle(/^Connected and active — checked .+ ago$/)).toBeInTheDocument();
  });

  it("calls a key saved, not connected, until a test has asked about it", async () => {
    const user = await open(row({ checkable: true, never_checked: true }));
    expect(screen.getByTitle("Saved — not checked yet")).toBeInTheDocument();
    vi.mocked(api.testConnection).mockResolvedValue({ ok: true, status: "active", detail: "The app accepts this key." });
    vi.mocked(api.listConnections).mockResolvedValue({ connections: [row({ checkable: true, never_checked: false, last_checked_at: new Date().toISOString() })] } as never);
    await user.click(screen.getByRole("button", { name: "Test Sales" }));
    expect(await screen.findByTitle(/^Connected and active — checked /)).toBeInTheDocument();
    expect(screen.queryByTitle("Saved — not checked yet")).not.toBeInTheDocument();
  });

  it("is only called working once somebody was asked: about its sign-in, or whose account it is", async () => {
    const NOT_ASKED = "We can't check this sign-in, because the app gave no way to renew it.";
    const user = await open(row({ auth_type: "oauth2", checkable: true }));
    vi.mocked(api.testConnection).mockResolvedValue({ ok: false, unchecked: true, status: "active", detail: NOT_ASKED });
    await user.click(screen.getByRole("button", { name: "Test Sales" }));
    expect(useToasts.getState().toasts).toMatchObject([{ kind: "info", title: "Sales wasn't checked", description: NOT_ASKED }]);

    vi.mocked(api.connectionAccount).mockResolvedValueOnce({
      account: { subject: "user", email: "nina@example.com", handle: null, name: null, id: "7" },
      detail: "Authorized against nina@example.com.",
    });
    await user.click(screen.getByRole("button", { name: "Test Sales" }));
    expect(api.connectionAccount).toHaveBeenLastCalledWith("c1", true);
    expect(useToasts.getState().toasts).toMatchObject([
      { kind: "success", title: "Sales is working", description: "Authorized against nina@example.com." },
    ]);
  });

  it("is asked for its account again by Test, though it works, since that may be the wrong one", async () => {
    const user = await open(row({}));
    vi.mocked(api.testConnection).mockResolvedValue({ ok: true, status: "active", detail: "The app accepts this key." });
    vi.mocked(api.connectionAccount).mockResolvedValueOnce({ account: null, detail: "Authorized against another workspace." });
    await user.click(screen.getByRole("button", { name: "Test Sales" }));
    expect(api.connectionAccount).toHaveBeenLastCalledWith("c1", true);
    expect(useToasts.getState().toasts).toMatchObject([
      { kind: "success", title: "Sales is working", description: "Authorized against another workspace." },
    ]);
  });

  it("is entered anew by Reconnect, under its name, and the old connection goes", async () => {
    const user = await open(row({ status: "failed", status_reason: REFUSED }));
    expect(screen.getByText(REFUSED)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Reconnect Sales" }));
    expect(screen.getByText("Reconnect HubSpot")).toBeVisible();
    expect(screen.getByTestId("byo-token")).toHaveFocus();

    vi.mocked(api.createTokenConnection).mockImplementation(async () => {
      const { connections } = await api.listConnections();
      vi.mocked(api.listConnections).mockResolvedValue({ connections: [...connections, { ...row({}), id: "c2" }] });
      return { id: "c2" } as never;
    });
    vi.mocked(api.testConnection).mockResolvedValue({ ok: true, status: "active" });
    await user.type(screen.getByTestId("byo-token"), "made-up-key");
    await user.click(screen.getByRole("button", { name: "Connect" }));
    expect(api.createTokenConnection).toHaveBeenCalledWith(expect.objectContaining({ provider: "hubspot", display_name: "Sales" }));
    expect(api.testConnection).toHaveBeenCalledWith("c2");
    expect(vi.mocked(envApi.deleteConnection).mock.calls).toEqual([["c1"]]);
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
    expect(envApi.deleteConnection).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Reconnect Sales" }));
    expect(screen.getByText("Reconnect HubSpot")).toBeVisible();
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
    expect(envApi.deleteConnection).not.toHaveBeenCalled();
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
    expect(envApi.deleteConnection).not.toHaveBeenCalled();
  });
});

describe("ConnectionsDialog: several tries in one form", () => {
  const AIRTABLE: byo.ByoApp = { slug: "airtable", name: "Airtable", scheme: { type: "custom" } };
  const ASANA: byo.ByoApp = { slug: "asana", name: "Asana", scheme: { type: "oauth2", scopes: [] } };
  const REFUSED = "The app refuses this key — connect again with a new one.";
  const OPEN = "This key couldn't be checked, because the app gave no clear answer — test it again later.";
  const NOT_ASKED = "We can't check this key. The first run will show whether it works.";
  const DOESNT_WORK = ["Airtable is saved, but doesn't work", `${REFUSED} It takes this one's place.`];
  /** What the app says to a key, by the key. */
  let verdicts: Record<string, api.ConnectionTestResult>;
  let list: (api.Connection & { key: string })[];
  let made: number;

  const verdictOf = (key: string): api.ConnectionTestResult =>
    verdicts[key] ??
    ({
      good: { ok: true, status: "active" },
      wrong: { ok: false, status: "failed", detail: REFUSED },
      busy: { ok: false, status: "active", detail: OPEN },
      unasked: { ok: false, unchecked: true, status: "active", detail: NOT_ASKED },
    }[key] as api.ConnectionTestResult);

  beforeEach(() => {
    vi.clearAllMocks();
    useToasts.setState({ toasts: [] });
    verdicts = {};
    list = [];
    made = 0;
    vi.mocked(api.getConnectionCapabilities).mockResolvedValue({ managed_available: false } as never);
    vi.mocked(api.listIntegrationProviders).mockResolvedValue({ providers: [{ provider: "asana" }] } as never);
    listManagedApps.mockResolvedValue({ apps: [] });
    loadByoApps.mockResolvedValue([AIRTABLE, ASANA]);
    vi.mocked(api.listConnections).mockImplementation(async () => ({ connections: list }) as never);
    vi.mocked(api.createTokenConnection).mockImplementation(async ({ provider, credential, display_name }) => {
      made += 1;
      const row = { id: `c${made}`, provider, display_name: display_name ?? null, auth_type: "token", status: "active" } as const;
      list = [...list, { ...row, key: (credential as { value: string }).value }];
      return row;
    });
    vi.mocked(api.testConnection).mockImplementation(async (id) => {
      const verdict = verdictOf(list.find((c) => c.id === id)!.key);
      const says = { status: verdict.status as "active", status_reason: verdict.ok ? null : verdict.detail };
      list = list.map((c) => (c.id === id ? { ...c, ...says } : c));
      return verdict;
    });
    vi.mocked(api.renameConnection).mockImplementation(async (id, display_name) => {
      list = list.map((c) => (c.id === id ? { ...c, display_name } : c));
      return list.find((c) => c.id === id)!;
    });
    vi.mocked(envApi.deleteConnection).mockImplementation(async (id) => {
      list = list.filter((c) => c.id !== id);
    });
  });

  const keys = () => list.map(({ key }) => key);
  const said = () => [...(screen.queryByTestId("byo-outcome")?.children ?? [])].map((line) => line.textContent);
  const toasts = () => useToasts.getState().toasts.map(({ title }) => title);
  const field = () => screen.getByTestId("byo-token");

  async function open(app = "airtable") {
    const user = userEvent.setup();
    const view = render(<ConnectionsDialog open onClose={vi.fn()} />);
    await user.click(await screen.findByTestId(`byo-app-${app}`));
    if (app === "asana") await user.click(screen.getByRole("button", { name: "Paste a token instead" }));
    const enter = async (key: string) => {
      await user.clear(field());
      await user.type(field(), key);
    };
    return {
      user,
      enter,
      connect: async (key: string) => {
        await enter(key);
        await user.click(screen.getByRole("button", { name: "Connect" }));
      },
      ...view,
    };
  }

  it("puts a working key in the place of the refused one it saved, says so in the form, and empties the field", async () => {
    const { connect } = await open();
    await connect("wrong");
    expect(said()).toEqual(DOESNT_WORK);
    expect(keys()).toEqual(["wrong"]);
    expect(field()).toHaveValue("wrong");

    await connect("good");
    expect(said()).toEqual(["Connected Airtable"]);
    expect(keys()).toEqual(["good"]);
    expect(field()).toHaveValue("");
    expect(screen.getByRole("button", { name: "Connect" })).toHaveAttribute("aria-disabled", "true");
    expect(toasts()).toEqual([]);
  });

  it("connects a second account beside the first that works", async () => {
    const { user, connect } = await open();
    await user.type(screen.getByLabelText("Name (optional)"), "Work");
    await connect("good");
    expect(said()).toEqual(["Connected Airtable as Work"]);
    expect(screen.getByLabelText("Name (optional)")).toHaveValue("");
    await connect("good");
    expect(keys()).toEqual(["good", "good"]);
    expect(said()).toEqual(["Connected Airtable"]);
  });

  it("never says a key works that nobody could ask about, and takes the next one for another account", async () => {
    const { connect } = await open();
    await connect("unasked");
    expect(said()).toEqual(["Airtable is saved", NOT_ASKED]);
    expect(field()).toHaveValue("");
    await connect("unasked");
    expect(keys()).toEqual(["unasked", "unasked"]);
    expect(envApi.deleteConnection).not.toHaveBeenCalled();
    expect(toasts()).toEqual([]);
  });

  it("says a key works that nobody could ask about once its app has said whose it is", async () => {
    vi.mocked(api.connectionAccount).mockResolvedValue({ account: { subject: "user", email: "nina@example.com", handle: null, name: null, id: "7" }, detail: "" });
    const { connect } = await open();
    await connect("unasked");
    await waitFor(() => expect(said()).toEqual(["Connected Airtable as nina@example.com"]));
    vi.mocked(api.connectionAccount).mockResolvedValue({ account: null } as never);
  });

  it("names the account a key belongs to once the app has said it", async () => {
    vi.mocked(api.connectionAccount).mockResolvedValue({
      account: { subject: "user", email: "nina@example.com", handle: null, name: null, id: "7" },
      detail: "",
    });
    const { connect } = await open();
    await connect("good");
    await waitFor(() => expect(said()).toEqual(["Connected Airtable as nina@example.com"]));
    vi.mocked(api.connectionAccount).mockResolvedValue({ account: null } as never);
  });

  it("asks once whose account each connection is, and again only where no answer came or its state changed", async () => {
    const asks = (id: string) => vi.mocked(api.connectionAccount).mock.calls.filter(([asked]) => asked === id).length;
    vi.mocked(api.connectionAccount).mockClear();
    const { connect } = await open();
    await connect("good");
    await connect("wrong");
    await connect("good");
    expect(asks("c1")).toBe(1);
    list = list.map((c) => (c.id === "c1" ? { ...c, status: "failed" } : c));
    vi.mocked(api.connectionAccount).mockRejectedValue(new api.ApiError("Too many requests. Try again in 40 seconds.", 429));
    await connect("good");
    const unanswered = asks("c1");
    expect(unanswered).toBeGreaterThan(1);
    vi.mocked(api.connectionAccount).mockResolvedValue({ account: null } as never);
    await connect("good");
    await connect("good");
    expect(asks("c1")).toBe(unanswered + 1);
  });

  it("doesn't keep a second refused key beside the first", async () => {
    const { connect } = await open();
    await connect("wrong");
    verdicts.typo = verdictOf("wrong");
    await connect("typo");
    expect(keys()).toEqual(["wrong"]);
    expect(said()).toEqual([
      "Airtable isn't connected",
      `${REFUSED} Nothing changed: the old connection is still there.`,
    ]);
    await connect("good");
    expect(keys()).toEqual(["good"]);
  });

  it.each(["wrong", "busy"])("checks the saved one again when the same %s key is sent again, and adds none", async (key) => {
    const { user, connect } = await open();
    await connect(key);
    verdicts[key] = verdictOf("good");
    await user.type(screen.getByLabelText("Name (optional)"), "Work");
    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(said()).toEqual(["Connected Airtable as Work"]);
    expect(list).toMatchObject([{ id: "c1", key, display_name: "Work" }]);
    expect(field()).toHaveValue("");
  });

  describe("where the saved one was removed in another tab", () => {
    beforeEach(() => {
      const gone = () => new api.ApiError("Connection not found", 404);
      const test = vi.mocked(api.testConnection).getMockImplementation()!;
      vi.mocked(api.testConnection).mockImplementation(async (id) => {
        if (!list.some((c) => c.id === id)) throw gone();
        return test(id);
      });
      const rename = vi.mocked(api.renameConnection).getMockImplementation()!;
      vi.mocked(api.renameConnection).mockImplementation(async (id, name) => {
        if (!list.some((c) => c.id === id)) throw gone();
        return rename(id, name);
      });
    });

    it.each([
      { by: "good", name: "", left: ["wrong"], says: ["Connected Airtable"] },
      { by: "good", name: "Work", left: ["wrong"], says: ["Connected Airtable as Work"] },
      { by: "wrong", name: "", left: ["wrong"], says: DOESNT_WORK },
      { by: "busy", name: "", left: ["wrong"], says: ["Airtable is saved", OPEN] },
    ])("saves its key as new on Check again and keeps the focus there, now $by, named “$name”", async ({ by, name, left, says }) => {
      const { user, connect } = await open();
      await connect("wrong");
      list = [];
      verdicts.wrong = verdictOf(by);
      if (name) await user.type(screen.getByLabelText("Name (optional)"), name);
      await user.click(screen.getByRole("button", { name: "Check again" }));
      expect(said()).toEqual(says);
      expect(keys()).toEqual(left);
      expect(list).toMatchObject([{ id: "c2", display_name: name || null }]);
      const button = screen.getByRole("button", { name: by === "good" ? "Connect" : "Check again" });
      expect(button).toHaveFocus();
      // jsdom keeps the focus on a natively disabled button, a browser does not.
      expect(button).toBeEnabled();
    });
  });

  it("keeps a refused one that works by the time the next is saved, and says there are both", async () => {
    const { connect } = await open();
    verdicts.early = verdictOf("wrong");
    await connect("early");
    verdicts.early = verdictOf("good");
    await connect("good");
    expect(keys()).toEqual(["early", "good"]);
    expect(said()).toEqual([
      "Connected Airtable",
      "The old connection is still there. It works again, so it wasn't removed. You now have both: remove the one you don't need.",
    ]);
  });

  it("removes a refused one once the next is saved, though that one couldn't be checked", async () => {
    const { connect } = await open();
    await connect("wrong");
    await connect("busy");
    expect(keys()).toEqual(["busy"]);
    expect(said()).toEqual(["Airtable is saved", OPEN]);
  });

  it.each([
    { then: "refused", becomes: "wrong", left: ["good"], text: undefined },
    {
      then: "still not checked",
      becomes: "busy",
      left: ["unsure", "good"],
      text: "The old connection is still there. It still counts as connected, so it wasn't removed. You now have both: remove the one you don't need.",
    },
  ])("asks about one that couldn't be checked again before a working one takes its place: $then", async ({ becomes, left, text }) => {
    const { connect } = await open();
    verdicts.unsure = verdictOf("busy");
    await connect("unsure");
    verdicts.unsure = verdictOf(becomes);
    await connect("good");
    expect(keys()).toEqual(left);
    expect(said()).toEqual(["Connected Airtable", ...(text ? [text] : [])]);
  });

  it("says no more of an old one that stayed once it is removed", async () => {
    const { user, connect } = await open();
    await connect("busy");
    await connect("good");
    expect(said()).toHaveLength(2);
    await user.click(screen.getAllByRole("button", { name: "Disconnect Airtable" })[0]!);
    await user.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(said()).toEqual(["Connected Airtable"]));
  });

  it("forgets one that is removed under Connected, and leaves a new key in the field", async () => {
    const { user, enter, connect } = await open();
    await connect("wrong");
    await enter("good");
    await user.click(screen.getByRole("button", { name: "Remove Airtable" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(said()).toEqual([]));
    expect(field()).toHaveValue("good");
    await user.click(screen.getByRole("button", { name: "Connect" }));
    expect(keys()).toEqual(["good"]);
    expect(said()).toEqual(["Connected Airtable"]);
  });

  it("empties the field and says no more of one that a Test under Connected finds working", async () => {
    const { user, connect } = await open();
    await connect("busy");
    verdicts.busy = verdictOf("good");
    await user.click(screen.getByRole("button", { name: "Test Airtable" }));
    await waitFor(() => expect(said()).toEqual([]));
    expect(field()).toHaveValue("");
    await connect("good");
    expect(keys()).toEqual(["busy", "good"]);
    expect(said()).toEqual(["Connected Airtable"]);
  });

  it("lets a sign-in take the place of a refused token too", async () => {
    const { user, connect } = await open("asana");
    vi.mocked(byo.connectByoOAuth).mockImplementation(async (provider) => {
      const connection = { id: "signed-in", provider, display_name: null, auth_type: "oauth2", status: "active" } as const;
      list = [...list, { ...connection, key: "a sign-in" }];
      return { ok: true, connection };
    });
    await user.type(screen.getByLabelText("Name (optional)"), "Work");
    await connect("wrong");
    await user.click(screen.getByRole("button", { name: "Sign in with Asana instead" }));
    await user.click(screen.getByRole("button", { name: "Connect with Asana" }));
    await waitFor(() => expect(said()).toEqual(["Connected Asana as Work"]));
    expect(keys()).toEqual(["a sign-in"]);

    // The refused one is gone, so the next token stands for itself.
    await user.click(screen.getByRole("button", { name: "Paste a token instead" }));
    await connect("wrong");
    expect(keys()).toEqual(["a sign-in", "wrong"]);
    expect(said()[0]).toBe("Asana is saved, but doesn't work");
  });

  it("says it in a notice when the dialog is closed by then", async () => {
    const { connect, unmount } = await open();
    const answer = Promise.withResolvers<api.ConnectionTestResult>();
    vi.mocked(api.testConnection).mockReturnValueOnce(answer.promise);
    await connect("wrong");
    unmount();
    await act(async () => answer.resolve(verdictOf("wrong")));
    await waitFor(() => expect(toasts()).toEqual(["Airtable is saved, but doesn't work"]));
  });

  describe("a notice about a connection", () => {
    const failing = async () => {
      list = [{ id: "old", provider: "airtable", display_name: null, auth_type: "token", status: "failed", key: "wrong" }];
      const { user } = await open();
      const test = () => user.click(screen.getByRole("button", { name: "Test Airtable" }));
      await test();
      expect(toasts()).toEqual(["Airtable needs attention"]);
      return { user, test };
    };

    it("is said once, however often it is tested", async () => {
      const { test } = await failing();
      await test();
      expect(toasts()).toEqual(["Airtable needs attention"]);
    });

    it("goes when it works", async () => {
      const { test } = await failing();
      verdicts.wrong = verdictOf("good");
      await test();
      expect(toasts()).toEqual(["Airtable is working"]);
    });

    it("goes when it is removed", async () => {
      const { user } = await failing();
      await user.click(screen.getByRole("button", { name: "Remove Airtable" }));
      await user.click(screen.getByRole("button", { name: "Remove" }));
      await waitFor(() => expect(toasts()).toEqual(["Disconnected Airtable"]));
    });

    it("goes when its Reconnect opens, so that it covers nothing there", async () => {
      const { user } = await failing();
      await user.click(screen.getByRole("button", { name: "Reconnect Airtable" }));
      expect(toasts()).toEqual([]);
    });
  });
});

describe("ConnectionsDialog: Reconnect", () => {
  const HUBSPOT: byo.ByoApp = { slug: "hubspot", name: "HubSpot", scheme: { type: "custom" } };
  const ASANA: byo.ByoApp = { slug: "asana", name: "Asana", scheme: { type: "oauth2", scopes: [] } };
  const REFUSED = "The app refuses this key — connect again with a new one.";
  const OPEN = "This key couldn't be checked, because the app gave no clear answer — test it again later.";
  const BOTH = "It works again, so it wasn't removed. You now have both: remove the one you don't need.";
  const STAYS = "The old connection is still there. ";
  let list: api.Connection[];

  beforeEach(() => {
    vi.clearAllMocks();
    useToasts.setState({ toasts: [] });
    vi.mocked(api.getConnectionCapabilities).mockResolvedValue({ managed_available: true } as never);
    listManagedApps.mockResolvedValue({ apps: [] });
    loadByoApps.mockResolvedValue([ASANA, HUBSPOT]);
    vi.mocked(api.listConnections).mockImplementation(async () => ({ connections: list }) as never);
    vi.mocked(api.createTokenConnection).mockImplementation(async ({ provider, display_name }) => {
      list = [...list, { id: "new", provider, display_name: display_name ?? null, auth_type: "token", status: "active" }];
      return { id: "new" } as never;
    });
    vi.mocked(api.testConnection).mockResolvedValue({ ok: true, status: "active" });
    vi.mocked(api.renameConnection).mockImplementation(async (id, display_name) => {
      list = list.map((c) => (c.id === id ? { ...c, display_name } : c));
      return list.find((c) => c.id === id)!;
    });
    vi.mocked(envApi.deleteConnection).mockImplementation(async (id) => {
      list = list.filter((c) => c.id !== id);
    });
  });

  async function reconnect(old: Partial<api.Connection>) {
    list = [{ id: "old", provider: "hubspot", display_name: "Sales", auth_type: "token", status: "failed", ...old }];
    const user = userEvent.setup();
    const view = render(<ConnectionsDialog open onClose={vi.fn()} />);
    // The dialog fades in, and nothing in it is visible until its first frame.
    await waitFor(() => expect(screen.getByRole("dialog")).toBeVisible());
    await user.click(await screen.findByRole("button", { name: /^Reconnect/ }));
    return { user, ...view };
  }

  it("says of a key nobody can ask about that it is saved, and why the old one stays", async () => {
    vi.mocked(api.testConnection).mockResolvedValue({ ok: false, unchecked: true, status: "active", detail: "We can't check this key." });
    vi.mocked(envApi.deleteConnection).mockRejectedValueOnce(new envApi.ConnectionInUseError("in use", [{ environment: "production" }] as never));
    const { user } = await reconnect({ checkable: false });
    expect(screen.getByText("Once the new one is saved, it takes the place of “Sales”.")).toBeVisible();
    await save(user);
    expect(said()).toEqual([
      "HubSpot is saved as Sales",
      `We can't check this key. ${STAYS}production still uses it. Steps there fail until you assign the new one under Integrations → Environments.`,
    ]);
  });

  /** The old one works by now: its Test was slow, or it was made in another tab. */
  const oldWorks = () => (list = list.map((c) => (c.id === "old" ? { ...c, status: "active" } : c)));

  const save = async (user: ReturnType<typeof userEvent.setup>, key = "made-up-key") => {
    await user.type(screen.getByTestId("byo-token"), key);
    await user.click(screen.getByRole("button", { name: "Connect" }));
  };
  const ids = () => list.map(({ id }) => id);
  const toasts = () => useToasts.getState().toasts.map(({ kind, title, description }) => [kind, title, description]);
  /** What the form says of the last try: its title, then its text. */
  const said = () => [...(screen.queryByTestId("byo-outcome")?.children ?? [])].map((line) => line.textContent);

  it.each([
    { what: "its name", old: {}, called: "“Sales”" },
    {
      what: "its account",
      old: { display_name: null, account: { subject: "user" as const, email: "sales@example.com", handle: null, name: null, id: "7" } },
      called: "“sales@example.com”",
    },
    {
      what: "its age",
      old: { display_name: null, created_at: new Date(Date.now() - 3 * 3_600_000).toISOString() },
      called: "the connection added 3h ago",
    },
  ])("names the connection a new key takes the place of by $what", async ({ old, called }) => {
    await reconnect(old);
    expect(screen.getByText(`Once the new one works, it takes the place of ${called}.`)).toBeVisible();
  });

  it("says a new key is added beside one that a Test finds working while the form is open, and keeps both", async () => {
    const { user } = await reconnect({});
    oldWorks();
    await user.click(screen.getByRole("button", { name: "Test Sales" }));
    expect(await screen.findByText("The new one is added beside “Sales”, which works again.")).toBeVisible();
    useToasts.setState({ toasts: [] });

    await save(user);
    expect(ids()).toEqual(["old", "new"]);
    expect(said()).toEqual(["Connected HubSpot as Sales", STAYS + BOTH]);
    expect(toasts()).toEqual([]);
  });

  it("takes a refused key back, leaves the list as it was and the form open, and then takes one that works", async () => {
    const { user } = await reconnect({});
    vi.mocked(api.testConnection).mockResolvedValueOnce({ ok: false, status: "failed", detail: REFUSED });
    await save(user, "a-typo");
    expect(screen.getByRole("alert")).toHaveTextContent(`${REFUSED} Nothing changed: “Sales” is still there.`);
    expect(ids()).toEqual(["old"]);
    expect(said()[0]).toBe("HubSpot isn't reconnected");
    expect(screen.getByText("Reconnect HubSpot")).toBeVisible();

    await user.clear(screen.getByTestId("byo-token"));
    await save(user);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(ids()).toEqual(["new"]);
    expect(said()).toEqual(["Connected HubSpot as Sales"]);
    expect(toasts()).toEqual([]);
    // What is saved next stands for itself.
    expect(screen.getByText("Connect HubSpot")).toBeVisible();
  });

  it("says so where a refused key can't be taken back, and still keeps the old one", async () => {
    const { user } = await reconnect({});
    vi.mocked(api.testConnection).mockResolvedValue({ ok: false, status: "failed", detail: REFUSED });
    vi.mocked(envApi.deleteConnection).mockRejectedValue(new Error("offline"));
    await save(user);
    expect(ids()).toEqual(["old", "new"]);
    expect(said()).toEqual(["HubSpot is saved, but doesn't work", REFUSED]);
  });

  it("says a key was refused though the dialog is closed by then", async () => {
    const { user, unmount } = await reconnect({});
    const answer = Promise.withResolvers<api.ConnectionTestResult>();
    vi.mocked(api.testConnection).mockReturnValueOnce(answer.promise);
    await save(user);
    expect(screen.getAllByRole("button", { name: "Test Sales" })).toHaveLength(1);
    unmount();
    await act(async () => answer.resolve({ ok: false, status: "failed", detail: REFUSED }));
    await waitFor(() =>
      expect(toasts()).toEqual([
        ["error", "HubSpot isn't reconnected", `${REFUSED} Nothing changed: “Sales” is still there.`],
      ]),
    );
    expect(ids()).toEqual(["old"]);
  });

  it.each([
    { what: "its app gives no clear answer", check: async () => ({ ok: false, status: "active", detail: OPEN }), why: OPEN },
    {
      what: "the check itself fails",
      check: () => Promise.reject(new Error("offline")),
      why: "It couldn't be checked just now. Test it under Connected.",
    },
  ])("keeps the old one beside the new when $what", async ({ check, why }) => {
    const { user } = await reconnect({});
    vi.mocked(api.testConnection).mockImplementation(check);
    await save(user);
    expect(ids()).toEqual(["old", "new"]);
    expect(said()).toEqual(["HubSpot is saved", `${why} The old connection stays until you remove it.`]);
  });

  const inUse = (...slots: string[]) =>
    new envApi.ConnectionInUseError(
      "In use",
      slots.map((slot) => {
        const [environment, workspace = "Acme"] = slot.split(" of ") as [string, string?];
        return { environment_id: slot, environment, workspace, workflows_affected: 1 };
      }),
    );
  const ASSIGN = "Steps there fail until you assign the new one under Integrations → Environments.";

  it.each([
    { refuses: inUse("Production"), why: `Production still uses it. ${ASSIGN}` },
    { refuses: inUse("Staging", "Production"), why: `Staging and Production still use it. ${ASSIGN}` },
    {
      refuses: inUse("Production", "Production of Personal", "Staging"),
      why: `Production in Acme, Production in Personal, and Staging still use it. ${ASSIGN}`,
    },
    { refuses: new Error("offline"), why: "It couldn't be removed just now. Remove it under Connected." },
  ])("says why the old one stays: $why", async ({ refuses, why }) => {
    const { user } = await reconnect({});
    vi.mocked(envApi.deleteConnection).mockRejectedValue(refuses);
    await save(user);
    expect(ids()).toEqual(["old", "new"]);
    expect(said()).toEqual(["Connected HubSpot as Sales", STAYS + why]);
    // What is saved next stands for itself.
    expect(screen.getByText("Connect HubSpot")).toBeVisible();
  });

  it("names the workspace of environments of one name before it removes a connection they use", async () => {
    const { user } = await reconnect({});
    vi.mocked(envApi.deleteConnection).mockRejectedValue(inUse("Production", "Production of Personal", "Staging"));
    await user.click(screen.getByRole("button", { name: "Remove Sales" }));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    const asked = await screen.findByText(/^This account is assigned to/);
    expect(asked).toHaveTextContent("Production in Acme (1 workflow), Production in Personal (1 workflow), Staging (1 workflow)");
  });

  describe("asks about the old one again before it goes, whatever was last said of it", () => {
    const COUNTS = "It still counts as connected, so it wasn't removed. You now have both: remove the one you don't need.";
    const UNTESTED = "It couldn't be tested just now, so it wasn't removed. Remove it under Connected if it no longer works.";
    /** A Test of the old one finds `then`, or fails. */
    const oldBecomes = (then: Partial<api.Connection> | null) =>
      vi.mocked(api.testConnection).mockImplementation(async (id) => {
        if (id !== "old") return { ok: true, status: "active" };
        if (!then) throw new api.ApiError("Too many requests. Try again in 40 seconds.", 429);
        list = list.map((c) => (c.id === "old" ? { ...c, ...then } : c));
        return { ok: then.status === "active" && !then.status_reason, status: then.status as "active" };
      });

    it.each([
      { was: "failed", then: { status: "active", status_reason: null }, left: ["old", "new"], text: BOTH },
      { was: "expired", then: { status: "active", status_reason: null }, left: ["old", "new"], text: BOTH },
      { was: "failed", then: { status: "failed" }, left: ["new"] },
      { was: "failed", then: null, left: ["old", "new"], text: UNTESTED },
      { was: "active", then: { status: "active", status_reason: OPEN }, left: ["old", "new"], text: COUNTS },
      { was: "active", then: { status: "failed" }, left: ["new"] },
      { was: "active", then: null, left: ["old", "new"], text: COUNTS },
    ])("$was, then $then.status $then.status_reason: $left stay", async ({ was, then, left, text }) => {
      const { user } = await reconnect({ status: "failed" });
      list = list.map((c) => ({ ...c, status: was as "active" }));
      oldBecomes(then as Partial<api.Connection> | null);
      await save(user);
      expect(ids()).toEqual(left);
      expect(said()).toEqual(["Connected HubSpot as Sales", ...(text ? [STAYS + text] : [])]);
      expect(vi.mocked(api.testConnection).mock.calls.filter(([id]) => id === "old")).toHaveLength(1);
    });
  });

  it("says nothing more of an old one that is gone by then", async () => {
    const { user } = await reconnect({});
    vi.mocked(api.testConnection).mockImplementation(async () => {
      list = list.filter((c) => c.id !== "old");
      return { ok: true, status: "active" };
    });
    await save(user);
    expect(envApi.deleteConnection).not.toHaveBeenCalled();
    expect(said()).toEqual(["Connected HubSpot as Sales"]);
  });

  it("leaves the new one the name entered for it, or none", async () => {
    const { user } = await reconnect({});
    await user.clear(screen.getByLabelText("Name (optional)"));
    await save(user);
    expect(list.map(({ id, display_name }) => [id, display_name])).toEqual([["new", null]]);
  });

  const NEW = { id: "new", provider: "asana", display_name: null, auth_type: "oauth2", status: "active" } as const;
  const OWN = {
    client_id: "my-own-app",
    auth_url: "https://asana.example.com/authorize",
    token_url: "https://asana.example.com/token",
    scopes: ["tasks:read", "tasks:write"],
    use_pkce: false,
  };

  describe("of a sign-in, through the app it was made with", () => {
    const own = { provider: "asana", auth_type: "oauth2", oauth_client: OWN } as const;

    beforeEach(() => {
      vi.mocked(api.listIntegrationProviders).mockResolvedValue({ providers: [{ provider: "asana" }] } as never);
      vi.mocked(byo.connectByoOAuth).mockImplementation(async (provider) => {
        list = [...list, { ...NEW, provider }];
        return { ok: true, connection: NEW };
      });
    });

    it("asks nothing again for the person's own app, and says which one that is", async () => {
      const { user } = await reconnect(own);
      expect(screen.getByText(/my-own-app/)).toBeVisible();
      expect(screen.queryByTestId("byo-client-id")).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Sign in again" }));
      expect(byo.connectByoOAuth).toHaveBeenCalledExactlyOnceWith("asana", { same_app_as: "old" });
      expect(managed.connectAppWithFeedback).not.toHaveBeenCalled();
    });

    it("goes to the operator's app for a connection made through that", async () => {
      const { user } = await reconnect({ ...own, oauth_client: undefined });
      await user.click(screen.getByRole("button", { name: "Connect with Asana" }));
      expect(byo.connectByoOAuth).toHaveBeenCalledExactlyOnceWith("asana", undefined);
      expect(managed.connectAppWithFeedback).not.toHaveBeenCalled();
    });

    it("says why it was refused, and takes a new secret beside the details it has", async () => {
      vi.mocked(byo.connectByoOAuth).mockResolvedValueOnce({ ok: false, reason: "cancelled", message: "The app is unknown" });
      const { user } = await reconnect(own);
      await user.click(screen.getByRole("button", { name: "Sign in again" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("The app is unknown. Nothing changed: “Sales” is still there.");
      expect(ids()).toEqual(["old"]);

      await user.click(screen.getByRole("button", { name: "Change your OAuth app’s details →" }));
      expect(screen.getByLabelText("Client ID")).toHaveValue("my-own-app");
      expect(screen.getByLabelText("Client secret")).toHaveValue("");
      expect(screen.getByLabelText("Authorization URL")).toHaveValue(OWN.auth_url);
      expect(screen.getByLabelText("Token URL")).toHaveValue(OWN.token_url);
      expect(screen.getByLabelText("Scopes")).toHaveValue("tasks:read tasks:write");
      expect(screen.getByText(/enter it again/)).toBeVisible();

      await user.type(screen.getByLabelText("Client secret"), "made-up-secret");
      await user.click(screen.getByRole("button", { name: "Connect" }));
      expect(byo.connectByoOAuth).toHaveBeenLastCalledWith("asana", { ...OWN, client_secret: "made-up-secret" });
      await waitFor(() => expect(ids()).toEqual(["new"]));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("asks for the details of an own app that can no longer be read", async () => {
      await reconnect({ ...own, oauth_client: {} });
      expect(screen.getByLabelText("Client ID")).toHaveValue("");
      expect(screen.queryByRole("button", { name: /again/ })).not.toBeInTheDocument();
    });

    it("works for an app that has no form of its own here", async () => {
      const { user } = await reconnect({ ...own, provider: "hubspot" });
      expect(screen.queryByTestId("byo-token")).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Sign in again" }));
      expect(byo.connectByoOAuth).toHaveBeenCalledExactlyOnceWith("hubspot", { same_app_as: "old" });
      expect(managed.connectAppWithFeedback).not.toHaveBeenCalled();
    });

    it("opens the form while it isn't known yet whether the operator has an app, and then leads with that", async () => {
      let known!: (answer: never) => void;
      vi.mocked(api.listIntegrationProviders).mockReturnValue(new Promise((resolve) => (known = resolve)));
      await reconnect({ ...own, oauth_client: undefined });
      expect(screen.getByTestId("byo-token")).toBeVisible();
      await act(async () => known({ providers: [{ provider: "asana" }] } as never));
      expect(screen.getByRole("button", { name: "Connect with Asana" })).toBeVisible();
      expect(managed.connectAppWithFeedback).not.toHaveBeenCalled();
    });

    it("opens the form where the operator's app is gone and there is no one-click", async () => {
      vi.mocked(api.listIntegrationProviders).mockResolvedValue({ providers: [] } as never);
      vi.mocked(api.getConnectionCapabilities).mockResolvedValue({ managed_available: false } as never);
      await reconnect({ ...own, oauth_client: undefined });
      expect(screen.getByTestId("byo-token")).toBeVisible();
    });

    it("asks for a new token where one was pasted, though the operator has an app", async () => {
      await reconnect({ provider: "asana" });
      expect(screen.getByTestId("byo-token")).toBeVisible();
    });
  });

  it("goes to one-click where the operator's app is gone", async () => {
    vi.mocked(api.listIntegrationProviders).mockResolvedValue({ providers: [] } as never);
    await reconnect({ provider: "asana", auth_type: "oauth2" });
    expect(managed.connectAppWithFeedback).toHaveBeenCalledExactlyOnceWith("asana", "Asana");
  });

  describe("by a sign-in", () => {
    const signIns: {
      by: string;
      old: Partial<api.Connection>;
      app: string;
      sign: (user: ReturnType<typeof userEvent.setup>) => Promise<void>;
    }[] = [
      {
        by: "one-click",
        old: { provider: "slack", auth_type: "managed", status: "expired" },
        app: "Slack",
        sign: async () => undefined,
      },
      {
        by: "through the operator's app",
        old: { provider: "asana", auth_type: "oauth2" },
        app: "Asana",
        sign: (user) => user.click(screen.getByRole("button", { name: "Connect with Asana" })),
      },
      {
        by: "through the person's own app",
        old: { provider: "asana", auth_type: "oauth2", oauth_client: OWN },
        app: "Asana",
        sign: (user) => user.click(screen.getByRole("button", { name: "Sign in again" })),
      },
    ];
    let signedIn: () => void;
    /** Why the old one stays: said in the form, or in a notice where one-click has none. */
    const stays = (app: string) =>
      app === "Slack"
        ? toasts().find(([, title]) => title === `The old ${app} connection is still there`)?.[2]
        : said()[1]?.replace(STAYS, "");

    beforeEach(() => {
      vi.mocked(api.listIntegrationProviders).mockResolvedValue({ providers: [{ provider: "asana" }] } as never);
      signedIn = () => undefined;
      const connected = (provider: string) => {
        list = [...list, { ...NEW, provider }];
        signedIn();
      };
      vi.mocked(managed.connectAppWithFeedback).mockImplementation(async (app) => {
        connected(app);
        return "new";
      });
      vi.mocked(byo.connectByoOAuth).mockImplementation(async (app) => {
        connected(app);
        return { ok: true, connection: NEW };
      });
    });

    it.each(signIns)("$by, removes the old one that still doesn't work", async ({ old, sign }) => {
      const { user } = await reconnect(old);
      await sign(user);
      await waitFor(() => expect(ids()).toEqual(["new"]));
      expect(toasts()).toEqual([]);
      expect(screen.queryByText(new RegExp(STAYS))).not.toBeInTheDocument();
    });

    const names = () => list.map(({ id, display_name }) => [id, display_name]);

    it.each(signIns)("$by, gives the new one the name of the old one it removed", async ({ old, app, sign }) => {
      // Renamed while the sign-in was open: the name it has now counts.
      signedIn = () => (list = list.map((c) => (c.id === "old" ? { ...c, display_name: "Sales EU" } : c)));
      const { user } = await reconnect(old);
      await sign(user);
      await waitFor(() => expect(names()).toEqual([["new", "Sales EU"]]));
      expect(await screen.findByText("Sales EU", { selector: "[title], span" })).toBeVisible();
      if (app === "Asana") expect(said()).toEqual(["Connected Asana as Sales EU"]);
    });

    it.each(signIns)("$by, gives the new one the name of an old one removed meanwhile", async ({ old, sign }) => {
      signedIn = () => (list = list.filter(({ id }) => id !== "old"));
      const { user } = await reconnect(old);
      await sign(user);
      await waitFor(() => expect(names()).toEqual([["new", "Sales"]]));
    });

    it.each(signIns)("$by, names nothing after an old one without a name", async ({ old, sign }) => {
      const { user } = await reconnect({ ...old, display_name: null });
      await sign(user);
      await waitFor(() => expect(names()).toEqual([["new", null]]));
      expect(api.renameConnection).not.toHaveBeenCalled();
    });

    it.each(signIns)("$by, says so where the name can't be passed on", async ({ old, sign }) => {
      vi.mocked(api.renameConnection).mockRejectedValue(new Error("offline"));
      const { user } = await reconnect(old);
      await sign(user);
      await waitFor(() =>
        expect(toasts()).toEqual([
          ["warning", "The new connection isn't named “Sales” yet", "The old one is gone. Give the new one its name under Connected."],
        ]),
      );
      expect(names()).toEqual([["new", null]]);
    });

    it.each(signIns)("$by, keeps the old one that works by then, and says there are both", async ({ old, app, sign }) => {
      signedIn = oldWorks;
      const { user } = await reconnect(old);
      await sign(user);
      await waitFor(() => expect(stays(app)).toBe(BOTH));
      // Two of one name couldn't be told apart.
      expect(names()).toEqual([["old", "Sales"], ["new", null]]);
    });

    it.each(signIns)("$by, names the environment that still uses the old one", async ({ old, app, sign }) => {
      vi.mocked(envApi.deleteConnection).mockRejectedValue(inUse("Production"));
      const { user } = await reconnect(old);
      await sign(user);
      await waitFor(() => expect(stays(app)).toBe(`Production still uses it. ${ASSIGN}`));
    });
  });
});
