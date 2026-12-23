import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import ConnectionsDialog from "@/components/ConnectionsDialog";
import type * as byo from "@/lib/byoConnect";
import { loadByoApps } from "@/lib/byoConnect";
import { openSignInWindow } from "@/lib/signInWindow";
import { useToasts } from "@/lib/toast";

vi.mock("@/components/NodeIcon", () => ({ default: () => null }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listConnections: vi.fn(),
  listManagedApps: vi.fn(),
  getConnectionCapabilities: vi.fn(),
  listIntegrationProviders: vi.fn(),
  getNodeIconsBatch: vi.fn(),
  startIntegrationOAuth: vi.fn(),
  createManagedLink: vi.fn(),
  getConnectionStatus: vi.fn(),
  renameConnection: vi.fn(),
  testConnection: vi.fn(async () => ({ ok: false, status: "expired" })),
  deleteConnection: vi.fn(),
  connectionAccount: vi.fn(async () => ({ account: null })),
}));
vi.mock("@/api/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof envApi>()),
  deleteConnection: vi.fn(),
}));
vi.mock("@/lib/byoConnect", async (importOriginal) => ({
  ...(await importOriginal<typeof byo>()),
  loadByoApps: vi.fn(),
}));

const APPS: byo.ByoApp[] = ["asana", "hubspot"].map((slug) => ({
  slug,
  name: slug === "asana" ? "Asana" : "HubSpot",
  scheme: { type: "oauth2", scopes: [] },
}));
const own = (id: string, provider: string, display_name: string): api.Connection => ({
  id,
  provider,
  display_name,
  auth_type: "oauth2",
  status: "expired",
  oauth_client: { client_id: `app-of-${id}` },
});
const SALES = own("sales", "asana", "Sales");
const SUPPORT = own("support", "hubspot", "Support");
const EMEA = own("emea", "asana", "EMEA");
const OPS: api.Connection = { id: "ops", provider: "gmail", display_name: "Ops", auth_type: "managed", status: "expired" };
const SLACK: api.Connection = { id: "slack", provider: "slack", display_name: "Team", auth_type: "managed", status: "expired" };

describe("ConnectionsDialog: several sign-ins at once", () => {
  let list: api.Connection[];
  /** One window for one name, as a browser has it. */
  const popup = { closed: true, location: { href: "" }, focus: vi.fn(), close: vi.fn() };

  beforeEach(async () => {
    vi.mocked(loadByoApps).mockResolvedValue(APPS);
    vi.mocked(api.getConnectionCapabilities).mockResolvedValue({ managed_available: true } as never);
    vi.mocked(api.listManagedApps).mockResolvedValue({ apps: [] });
    vi.mocked(api.listIntegrationProviders).mockResolvedValue({ providers: APPS.map(({ slug }) => ({ provider: slug })) } as never);
    vi.mocked(api.getNodeIconsBatch).mockResolvedValue({} as never);
    vi.mocked(api.listConnections).mockImplementation(async () => ({ connections: list }) as never);
    vi.mocked(api.renameConnection).mockImplementation(async (id, display_name) => {
      list = list.map((c) => (c.id === id ? { ...c, display_name } : c));
      return list.find((c) => c.id === id)!;
    });
    vi.mocked(envApi.deleteConnection).mockImplementation(async (id) => {
      list = list.filter((c) => c.id !== id);
    });
    let started = 0;
    vi.mocked(api.startIntegrationOAuth).mockImplementation(async (provider) => {
      started += 1;
      return { authorize_url: `https://${provider}.example.com/authorize?state=${started}`, state: String(started) };
    });
    popup.close.mockImplementation(() => void (popup.closed = true));
    vi.spyOn(window, "open").mockImplementation((_, name) => {
      expect(name).toBe("orchestr-connect");
      Object.assign(popup, { closed: false, location: { href: "about:blank" } });
      return popup as never;
    });
    // Ends the sign-in the test before left waiting.
    await act(async () => void openSignInWindow());
    vi.mocked(api.deleteConnection).mockClear();
    useToasts.setState({ toasts: [] });
  });

  async function open(...connections: api.Connection[]) {
    list = connections;
    const user = userEvent.setup();
    render(<ConnectionsDialog open onClose={vi.fn()} />);
    const signInAgain = async (name: string) => {
      await user.click(await screen.findByRole("button", { name: `Reconnect ${name}` }));
      await user.click(screen.getByRole("button", { name: "Sign in again" }));
    };
    return { user, signInAgain };
  }

  /** What the callback page posts from the window. */
  const post = (data: object) =>
    act(async () => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "orchestr-oauth", ...data }, origin: window.location.origin }));
    });
  /** The person consents at the app: the service saves a connection, and the callback page says which. */
  const consent = (provider: string, state?: string) => {
    const connection: api.Connection = { id: "new", provider, display_name: null, auth_type: "oauth2", status: "active" };
    list = [...list, connection];
    return post({ ok: true, connection, state });
  };
  const names = () => list.map(({ id, display_name }) => [id, display_name]);
  const toasts = () => useToasts.getState().toasts.map(({ kind, title, description }) => [kind, title, description]);
  const said = () => [...(screen.queryByTestId("byo-outcome")?.children ?? [])].map((line) => line.textContent);
  const stopped = (app: string, name: string) => [
    "info",
    `${app} sign-in stopped`,
    `Another sign-in took over its window; “${name}” is still there. If you had approved it already, the new connection shows under Connected.`,
  ];

  it.each([
    { what: "of two apps", first: SALES, second: SUPPORT },
    { what: "of two apps, the other way round", first: SUPPORT, second: SALES },
    { what: "of two accounts of one app", first: SALES, second: EMEA },
    { what: "of two accounts of one app, the other way round", first: EMEA, second: SALES },
  ])("$what: the one that is finished replaces its own old one only", async ({ first, second }) => {
    const { signInAgain } = await open(first, second);
    await signInAgain(first.display_name!);
    await signInAgain(second.display_name!);
    const appOf = ({ provider }: api.Connection) => APPS.find(({ slug }) => slug === provider)!.name;
    await waitFor(() => expect(toasts()).toEqual([stopped(appOf(first), first.display_name!)]));
    expect(popup.closed).toBe(false);

    await consent(second.provider, "2");
    await waitFor(() => expect(names()).toEqual([[first.id, first.display_name], ["new", second.display_name]]));
    expect(said()).toEqual([`Connected ${appOf(second)} as ${second.display_name}`]);
    expect(envApi.deleteConnection).toHaveBeenCalledExactlyOnceWith(second.id);
  });

  it("removes nothing for an answer to the earlier one that comes late", async () => {
    const { signInAgain } = await open(SALES, EMEA);
    await signInAgain("Sales");
    await signInAgain("EMEA");
    await consent("asana", "1");
    expect(names()).toEqual([["sales", "Sales"], ["emea", "EMEA"], ["new", null]]);
    expect(screen.getByRole("button", { name: "Connecting…" })).toBeVisible();
  });

  it("lists what the earlier one had connected already when it was stopped", async () => {
    const { signInAgain } = await open(SALES, SUPPORT);
    await signInAgain("Sales");
    list = [...list, { id: "approved", provider: "asana", display_name: "Approved", auth_type: "oauth2", status: "active" }];
    expect(screen.queryByText("Approved")).not.toBeInTheDocument();
    await signInAgain("Support");
    expect(await screen.findByText("Approved")).toBeVisible();
    expect(screen.getByRole("button", { name: "Reconnect Sales" })).toBeVisible();
  });

  it("keeps the old one where another app is connected after its Reconnect was opened", async () => {
    const { user, signInAgain } = await open(SALES);
    await signInAgain("Sales");
    await user.click(screen.getByRole("button", { name: "All apps" }));
    await user.click(screen.getByTestId("byo-app-hubspot"));
    await user.click(screen.getByRole("button", { name: "Connect with HubSpot" }));
    await consent("hubspot", "2");
    await waitFor(() => expect(said()).toEqual(["Connected HubSpot"]));
    expect(names()).toEqual([["sales", "Sales"], ["new", null]]);
    expect(toasts()).toEqual([stopped("Asana", "Sales")]);
  });

  it("ends as refused where an app refuses without naming the sign-in, and connects nothing by such an answer", async () => {
    const { signInAgain } = await open(SALES);
    await signInAgain("Sales");
    await consent("asana");
    expect(names()).toEqual([["sales", "Sales"], ["new", null]]);

    await post({ ok: false, error: "The provider didn't authorize the connection (access_denied)", state: null });
    await waitFor(() => expect(said()[0]).toBe("Asana isn't reconnected"));
    expect(names()).toEqual([["sales", "Sales"], ["new", null]]);
  });

  it("doesn't end by the refusal of an earlier one", async () => {
    const { signInAgain } = await open(SALES, SUPPORT);
    await signInAgain("Sales");
    await signInAgain("Support");
    await post({ ok: false, error: "The provider didn't authorize the connection (access_denied)", state: "1" });
    expect(said()).toEqual([]);
    expect(screen.getByRole("button", { name: "Connecting…" })).toBeVisible();
  });

  describe("while the earlier one waits for its address", () => {
    const start = async () => {
      const address = Promise.withResolvers<{ authorize_url: string; state: string }>();
      vi.mocked(api.startIntegrationOAuth).mockReturnValueOnce(address.promise);
      const { signInAgain } = await open(SALES, SUPPORT);
      await signInAgain("Sales");
      await signInAgain("Support");
      await waitFor(() => expect(popup.location.href).toMatch(/^https:\/\/hubspot/));
      expect(toasts()).toEqual([stopped("Asana", "Sales")]);
      return address;
    };

    it("leaves the window on the later one's page", async () => {
      const address = await start();
      await act(async () => address.resolve({ authorize_url: "https://asana.example.com/authorize", state: "late" }));
      expect(popup.location.href).toMatch(/^https:\/\/hubspot/);
      await consent("hubspot", "1");
      await waitFor(() => expect(names()).toEqual([["sales", "Sales"], ["new", "Support"]]));
    });

    it("leaves it open where the earlier one can't start", async () => {
      const address = await start();
      await act(async () => address.reject(new Error("offline")));
      expect(popup.closed).toBe(false);
      expect(toasts()).toEqual([stopped("Asana", "Sales")]);
    });
  });

  describe("with one-click", () => {
    let statuses: Record<string, api.ConnectionLinkStatus>;
    beforeEach(() => {
      statuses = {};
      vi.mocked(api.createManagedLink).mockImplementation(async (app) => {
        statuses[`new-${app}`] = "pending";
        return { connection_id: `new-${app}`, redirect_url: `https://${app}.example.com/` } as never;
      });
      vi.mocked(api.getConnectionStatus).mockImplementation(async (id) => ({ status: statuses[id] }));
    });
    const approve = (app: string) => {
      statuses[`new-${app}`] = "active";
      list = [...list, { id: `new-${app}`, provider: app, display_name: null, auth_type: "managed", status: "active" }];
    };
    const reconnectButton = (name: string) => screen.getByRole("button", { name: `Reconnect ${name}` });

    it("stops the earlier one, and the old one stays", async () => {
      const { user, signInAgain } = await open(SALES, SLACK);
      await signInAgain("Sales");
      await user.click(reconnectButton("Team"));
      await waitFor(() => expect(said()).toEqual(stopped("Asana", "Sales").slice(1)));
      expect(popup.location.href).toBe("https://slack.example.com/");
      expect(names()).toEqual([["sales", "Sales"], ["slack", "Team"]]);

      approve("slack");
      await waitFor(() => expect(names()).toEqual([["sales", "Sales"], ["new-slack", "Team"]]), { timeout: 3_000 });
      expect(popup.closed).toBe(true);
    });

    it("is stopped by the later one, takes its unfinished connection back and leaves the window alone", async () => {
      vi.mocked(api.listManagedApps).mockResolvedValue({ apps: [{ slug: "slack", name: "Slack" }] } as never);
      const { user, signInAgain } = await open(SALES);
      await user.click(await screen.findByTestId("managed-app-slack"));
      await signInAgain("Sales");
      await waitFor(() =>
        expect(toasts()).toEqual([["info", "Slack sign-in stopped", "Another sign-in took over its window. No Slack connection was added."]]),
      );
      expect(api.deleteConnection).toHaveBeenCalledExactlyOnceWith("new-slack");
      expect(popup.closed).toBe(false);
      expect(popup.location.href).toMatch(/^https:\/\/asana/);
      await consent("asana", "1");
      await waitFor(() => expect(names()).toEqual([["new", "Sales"]]));
    });

    it("gives way to another one-click Reconnect, which then replaces its own old one only", async () => {
      const { user } = await open(SLACK, OPS);
      await user.click(await screen.findByRole("button", { name: "Reconnect Team" }));
      await waitFor(() => expect(popup.location.href).toBe("https://slack.example.com/"));
      expect(reconnectButton("Team")).toBeDisabled();
      await user.click(reconnectButton("Ops"));
      await waitFor(() => expect(toasts().map(([, title]) => title)).toEqual(["Slack sign-in stopped"]));
      expect(popup.location.href).toBe("https://gmail.example.com/");
      expect(reconnectButton("Team")).toBeEnabled();
      expect(reconnectButton("Ops")).toBeDisabled();

      approve("gmail");
      await waitFor(() => expect(names()).toEqual([["slack", "Team"], ["new-gmail", "Ops"]]), { timeout: 3_000 });
    });

    it("can be tried again after one that didn't start", async () => {
      vi.mocked(api.createManagedLink).mockRejectedValueOnce(new Error("offline"));
      const { user } = await open(SLACK);
      await user.click(await screen.findByRole("button", { name: "Reconnect Team" }));
      await waitFor(() => expect(toasts()).toEqual([["error", "Couldn't start connecting Slack", "offline"]]));
      expect(reconnectButton("Team")).toBeEnabled();
      await user.click(reconnectButton("Team"));
      await waitFor(() => expect(popup.location.href).toBe("https://slack.example.com/"));
    });

    it("replaces its old one though it was stopped, where the account was connected by then", async () => {
      const { user } = await open(SLACK, OPS);
      await user.click(await screen.findByRole("button", { name: "Reconnect Team" }));
      await waitFor(() => expect(popup.location.href).toBe("https://slack.example.com/"));
      approve("slack");
      await user.click(reconnectButton("Ops"));
      await waitFor(() => expect(names()).toEqual([["ops", "Ops"], ["new-slack", "Team"]]));
      expect(popup.closed).toBe(false);
      expect(api.deleteConnection).not.toHaveBeenCalled();
    });
  });
});
