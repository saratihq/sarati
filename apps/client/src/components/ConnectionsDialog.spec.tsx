import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import ConnectionsDialog from "@/components/ConnectionsDialog";
import { alertsAdded } from "@/lib/alertsAdded.testing";
import * as byo from "@/lib/byoConnect";
import * as managed from "@/lib/managedConnect";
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
    expect(screen.getByText("Reconnect HubSpot")).toBeVisible();
    expect(screen.getByTestId("byo-token")).toHaveFocus();

    vi.mocked(api.createTokenConnection).mockResolvedValue({ id: "c2" } as never);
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

describe("ConnectionsDialog: Reconnect", () => {
  const HUBSPOT: byo.ByoApp = { slug: "hubspot", name: "HubSpot", scheme: { type: "custom" } };
  const ASANA: byo.ByoApp = { slug: "asana", name: "Asana", scheme: { type: "oauth2", scopes: [] } };
  const REFUSED = "The app refuses this key — connect again with a new one.";
  const OPEN = "This key couldn't be checked, because the app gave no clear answer — test it again later.";
  const BOTH = "It works again, so it wasn't removed. You now have both: remove the one you don't need.";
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
    vi.mocked(envApi.deleteConnection).mockImplementation(async (id) => {
      list = list.filter((c) => c.id !== id);
    });
  });

  async function reconnect(old: Partial<api.Connection>) {
    list = [{ id: "old", provider: "hubspot", display_name: "Sales", auth_type: "token", status: "failed", ...old }];
    const user = userEvent.setup();
    const view = render(<ConnectionsDialog open onClose={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: /^Reconnect/ }));
    return { user, ...view };
  }

  /** The old one works by now: its Test was slow, or it was made in another tab. */
  const oldWorks = () => (list = list.map((c) => (c.id === "old" ? { ...c, status: "active" } : c)));

  const save = async (user: ReturnType<typeof userEvent.setup>, key = "made-up-key") => {
    await user.type(screen.getByTestId("byo-token"), key);
    await user.click(screen.getByRole("button", { name: "Connect" }));
  };
  const ids = () => list.map(({ id }) => id);
  const said = () => useToasts.getState().toasts.map(({ kind, title, description }) => [kind, title, description]);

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
    expect(said()).toEqual([
      ["success", "Connected HubSpot", "Sales"],
      ["warning", "The old HubSpot connection is still there", BOTH],
    ]);
  });

  it("takes a refused key back, leaves the list as it was and the form open, and then takes one that works", async () => {
    const { user } = await reconnect({});
    vi.mocked(api.testConnection).mockResolvedValueOnce({ ok: false, status: "failed", detail: REFUSED });
    await save(user, "a-typo");
    expect(screen.getByRole("alert")).toHaveTextContent(`${REFUSED} Nothing changed: “Sales” is still there.`);
    expect(ids()).toEqual(["old"]);
    expect(said()).toEqual([]);
    expect(screen.getByText("Reconnect HubSpot")).toBeVisible();

    await user.clear(screen.getByTestId("byo-token"));
    await save(user);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(ids()).toEqual(["new"]);
    expect(said()).toEqual([["success", "Connected HubSpot", "Sales"]]);
    // What is saved next stands for itself.
    expect(screen.getByText("Connect HubSpot")).toBeVisible();
  });

  it("says so where a refused key can't be taken back, and still keeps the old one", async () => {
    const { user } = await reconnect({});
    vi.mocked(api.testConnection).mockResolvedValue({ ok: false, status: "failed", detail: REFUSED });
    vi.mocked(envApi.deleteConnection).mockRejectedValue(new Error("offline"));
    await save(user);
    expect(ids()).toEqual(["old", "new"]);
    expect(said()).toEqual([["error", "HubSpot is saved, but doesn't work", REFUSED]]);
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
      expect(said()).toEqual([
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
    expect(said()).toEqual([
      ["warning", "HubSpot is saved", `${why} The old connection stays until you remove it.`],
    ]);
  });

  const inUse = (...environments: string[]) =>
    new envApi.ConnectionInUseError(
      "In use",
      environments.map((environment) => ({ environment_id: environment, environment, workflows_affected: 1 })),
    );
  const ASSIGN = "Steps there fail until an owner assigns the new one under Integrations → Environments.";

  it.each([
    { refuses: inUse("Production"), why: `Production still uses it. ${ASSIGN}` },
    { refuses: inUse("Staging", "Production"), why: `Staging and Production still use it. ${ASSIGN}` },
    { refuses: new Error("offline"), why: "It couldn't be removed just now. Remove it under Connected." },
  ])("says why the old one stays: $why", async ({ refuses, why }) => {
    const { user } = await reconnect({});
    vi.mocked(envApi.deleteConnection).mockRejectedValue(refuses);
    await save(user);
    expect(ids()).toEqual(["old", "new"]);
    expect(said()).toEqual([
      ["success", "Connected HubSpot", "Sales"],
      ["warning", "The old HubSpot connection is still there", why],
    ]);
    // What is saved next stands for itself.
    expect(screen.getByText("Connect HubSpot")).toBeVisible();
  });

  it("says nothing more of an old one that is gone by then", async () => {
    const { user } = await reconnect({});
    vi.mocked(api.testConnection).mockImplementation(async () => {
      list = list.filter((c) => c.id !== "old");
      return { ok: true, status: "active" };
    });
    await save(user);
    expect(envApi.deleteConnection).not.toHaveBeenCalled();
    expect(said()).toEqual([["success", "Connected HubSpot", "Sales"]]);
  });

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
      vi.mocked(byo.connectByoOAuth).mockResolvedValue({ ok: true });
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
      await waitFor(() => expect(ids()).toEqual([]));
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

    beforeEach(() => {
      vi.mocked(api.listIntegrationProviders).mockResolvedValue({ providers: [{ provider: "asana" }] } as never);
      signedIn = () => undefined;
      const connected = (provider: string) => {
        list = [...list, { id: "new", provider, display_name: null, auth_type: "oauth2", status: "active" }];
        signedIn();
      };
      vi.mocked(managed.connectAppWithFeedback).mockImplementation(async (app) => {
        connected(app);
        return "new";
      });
      vi.mocked(byo.connectByoOAuth).mockImplementation(async (app) => {
        connected(app);
        return { ok: true };
      });
    });

    it.each(signIns)("$by, removes the old one that still doesn't work", async ({ old, sign }) => {
      const { user } = await reconnect(old);
      await sign(user);
      await waitFor(() => expect(ids()).toEqual(["new"]));
      expect(said().filter(([kind]) => kind !== "success")).toEqual([]);
    });

    it.each(signIns)("$by, keeps the old one that works by then, and says there are both", async ({ old, app, sign }) => {
      signedIn = oldWorks;
      const { user } = await reconnect(old);
      await sign(user);
      await waitFor(() => expect(said()).toContainEqual(["warning", `The old ${app} connection is still there`, BOTH]));
      expect(ids()).toEqual(["old", "new"]);
    });

    it.each(signIns)("$by, names the environment that still uses the old one", async ({ old, app, sign }) => {
      vi.mocked(envApi.deleteConnection).mockRejectedValue(inUse("Production"));
      const { user } = await reconnect(old);
      await sign(user);
      await waitFor(() =>
        expect(said()).toContainEqual([
          "warning",
          `The old ${app} connection is still there`,
          `Production still uses it. ${ASSIGN}`,
        ]),
      );
    });
  });
});
