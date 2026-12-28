import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import ConnectionsDialog from "@/components/ConnectionsDialog";
import { loadByoApps, type ByoApp } from "@/lib/byoConnect";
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
  connectionAccount: vi.fn(),
  replaceKey: vi.fn(),
}));
vi.mock("@/api/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof envApi>()),
  connectionUse: vi.fn(),
  deleteConnection: vi.fn(),
}));
vi.mock("@/lib/byoConnect", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadByoApps: vi.fn(),
}));

const APPS: ByoApp[] = [
  { slug: "airtable", name: "Airtable", scheme: { type: "custom" } },
  { slug: "asana", name: "Asana", scheme: { type: "oauth2", scopes: [] } },
  { slug: "jira", name: "Jira", scheme: { type: "basic", usernameHint: "Your site and email" } },
];
const account = (id: string, email: string): api.AccountIdentity => ({ subject: "user", id, email, name: null, handle: null });
const [NINA, OMAR] = [account("1", "nina@e2e.local"), account("2", "omar@e2e.local")];
const REFUSED = "The app refuses this key — replace it with a new one.";
const KEY: api.Connection = { id: "c1", provider: "airtable", display_name: "Sales", auth_type: "token", status: "active", account: NINA };

const answered = (more: Partial<api.KeyReplaced> = {}): api.KeyReplaced => ({
  connection: KEY,
  key_revision: 1,
  detail: null,
  same_account: true,
  events: null,
  webhooks: { listening: 0, failed: [], failed_unlisted: 0, setting_up: [], setting_up_unlisted: 0 },
  ...more,
});
const asks = (more: Partial<api.KeyQuestion> = {}) => {
  const question: api.KeyQuestion = { code: "CONFIRM_ACCOUNT", confirm: "CONFIRM_ACCOUNT:2", account: OMAR, was: NINA, mode: null, ...more };
  return new api.ApiError("This key belongs to omar@e2e.local, not to nina@e2e.local", 409, question.code, question);
};

let list: api.Connection[];
beforeEach(() => {
  vi.clearAllMocks();
  useToasts.setState({ toasts: [] });
  vi.mocked(loadByoApps).mockResolvedValue(APPS);
  vi.mocked(api.getConnectionCapabilities).mockResolvedValue({ managed_available: true } as never);
  vi.mocked(api.listManagedApps).mockResolvedValue({ apps: [] });
  vi.mocked(api.listIntegrationProviders).mockResolvedValue({ providers: [{ provider: "asana" }] } as never);
  vi.mocked(api.getNodeIconsBatch).mockResolvedValue({} as never);
  vi.mocked(api.listConnections).mockImplementation(async () => ({ connections: list }));
  vi.mocked(api.connectionAccount).mockResolvedValue({ account: null } as never);
  vi.mocked(api.replaceKey).mockReset().mockResolvedValue(answered());
  vi.mocked(envApi.connectionUse).mockResolvedValue({ references: [], unlisted: 0 });
});

async function open(...connections: api.Connection[]) {
  list = connections;
  const user = userEvent.setup();
  const onClose = vi.fn();
  const view = render(<ConnectionsDialog open onClose={onClose} />);
  await waitFor(() => expect(screen.getByRole("dialog")).toBeVisible());
  await screen.findByTestId("connected-band");
  return { user, onClose, ...view };
}
/** The form for a new key of `connection`, opened from its chip. */
async function form(connection: Partial<api.Connection> = {}) {
  const opened = await open({ ...KEY, ...connection });
  await opened.user.click(screen.getByRole("button", { name: /^Replace key of/ }));
  const paste = async (key = "made-up-key") => {
    await opened.user.clear(screen.getByTestId("byo-token"));
    await opened.user.type(screen.getByTestId("byo-token"), key);
    await opened.user.click(screen.getByRole("button", { name: "Replace key" }));
  };
  return { ...opened, paste };
}
const said = () => [...(screen.queryByTestId("byo-outcome")?.children ?? [])].map((line) => line.textContent);
const toasts = () => useToasts.getState().toasts.map(({ kind, title, description }) => [kind, title, description]);
const question = () => screen.queryByRole("dialog", { name: "Use another Airtable account?" });

describe("ConnectionsDialog: a new key for a connection", () => {
  it("can be given to every pasted key, working or not, and to nothing made by signing in", async () => {
    await open(
      { ...KEY, id: "works" },
      { ...KEY, id: "broken", display_name: "Support", status: "failed", status_reason: REFUSED },
      { ...KEY, id: "signed-in", provider: "asana", display_name: "Ops", auth_type: "oauth2", status: "failed" },
      { ...KEY, id: "one-click", provider: "slack", display_name: "Team", auth_type: "managed", status: "active" },
    );
    const offered = screen.getAllByRole("button", { name: /^Re(place key of|connect) / }).map((b) => [b.getAttribute("aria-label"), b.textContent]);
    expect(offered).toEqual([
      ["Replace key of Support, nina@e2e.local", "Replace key"],
      ["Reconnect Ops, nina@e2e.local", "Reconnect"],
      ["Replace key of Sales, nina@e2e.local", ""],
    ]);
  });

  it("takes the old one's place in the same connection, in a window of its own that then says only so", async () => {
    const { user, onClose, paste } = await form();
    expect(screen.getByRole("dialog", { name: "Replace Airtable key" })).toBeVisible();
    expect(screen.queryByTestId("connected-band")).not.toBeInTheDocument();
    expect(screen.getByTestId("byo-token")).toHaveFocus();
    expect(screen.queryByLabelText("Name (optional)")).not.toBeInTheDocument();
    await paste();
    expect(api.replaceKey).toHaveBeenCalledExactlyOnceWith("c1", { credential: { value: "made-up-key" }, confirmed: undefined });
    await waitFor(() => expect(said()).toEqual(["Key of “Sales” replaced"]));
    expect(screen.queryByTestId("byo-token")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done" })).toHaveFocus();
    expect(api.createTokenConnection).not.toHaveBeenCalled();
    expect(envApi.deleteConnection).not.toHaveBeenCalled();
    expect(toasts()).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("connected-band")).toBeVisible();
    expect(screen.queryByTestId("byo-outcome")).not.toBeInTheDocument();
  });

  it("can't be given to a connection somebody removed meanwhile, and says so", async () => {
    const { user, paste } = await form();
    vi.mocked(api.replaceKey).mockRejectedValueOnce(new api.ApiError("Connection not found", 404));
    list = [];
    await paste();
    await waitFor(() =>
      expect(said()).toEqual([
        "This connection was removed",
        "So its key can’t be replaced. To go on, connect Airtable as a new one under Integrations.",
      ]),
    );
    expect(screen.queryByTestId("byo-token")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText("Sales")).not.toBeInTheDocument();
  });

  it("asks nothing about triggers where no workflow uses the connection", async () => {
    const { paste } = await form();
    vi.mocked(api.replaceKey).mockRejectedValueOnce(asks());
    await paste();
    await waitFor(() => expect(question()).toBeVisible());
    expect(question()).not.toHaveTextContent(/trigger|events/);
  });

  it("is a username and password where the app takes those, and one secret for an app with no form of its own here", async () => {
    const { user, unmount } = await form({ provider: "jira" });
    await user.type(screen.getByLabelText("Username"), "acme/nina@e2e.local");
    await user.type(screen.getByLabelText("Password"), "made-up-key");
    await user.click(screen.getByRole("button", { name: "Replace key" }));
    const credential = { username: "acme/nina@e2e.local", password: "made-up-key" };
    expect(api.replaceKey).toHaveBeenLastCalledWith("c1", { credential, confirmed: undefined });
    unmount();

    const { paste } = await form({ provider: "no-longer-listed" });
    await paste();
    expect(api.replaceKey).toHaveBeenLastCalledWith("c1", { credential: { value: "made-up-key" }, confirmed: undefined });
  });

  it("is a token where one was pasted for an app people can also sign in to", async () => {
    await form({ provider: "asana" });
    expect(screen.getByLabelText("Personal access token")).toHaveFocus();
    expect(screen.queryByRole("button", { name: /Sign in/ })).not.toBeInTheDocument();
  });

  it("changes nothing when the app refuses it, says so, and keeps what was typed", async () => {
    const { paste } = await form();
    vi.mocked(api.replaceKey).mockRejectedValueOnce(new api.ApiError("The app refuses this key, so the old one stays", 422, "KEY_REFUSED"));
    await paste("a-typo");
    expect(await screen.findByRole("alert")).toHaveTextContent("The key of “Sales” wasn’t replacedThe app refuses this key, so the old one stays.");
    expect(screen.getByTestId("byo-token")).toHaveValue("a-typo");
    await paste();
    await waitFor(() => expect(said()).toEqual(["Key of “Sales” replaced"]));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reads the list again where the key was replaced elsewhere meanwhile", async () => {
    const { paste } = await form();
    const before = vi.mocked(api.listConnections).mock.calls.length;
    vi.mocked(api.replaceKey).mockRejectedValueOnce(new api.ApiError("The key was replaced a moment ago", 409, "KEY_CHANGED"));
    await paste();
    expect(await screen.findByRole("alert")).toHaveTextContent("The key was replaced a moment ago.");
    expect(question()).not.toBeInTheDocument();
    expect(vi.mocked(api.listConnections).mock.calls.length).toBe(before + 1);
  });

  it("names the environments and workflows that use it, or says that it couldn't", async () => {
    vi.mocked(envApi.connectionUse).mockResolvedValue({
      references: [{ environment_id: "e1", environment: "prod", workspace: "Acme", workflows_affected: 1, workflows: [{ id: "w1", name: "New orders" }] }],
      unlisted: 0,
    });
    const { unmount } = await form();
    expect(envApi.connectionUse).toHaveBeenCalledWith("c1");
    expect(await screen.findByTestId("key-used-in")).toHaveTextContent("Used inprod: New orders");
    unmount();
    vi.mocked(envApi.connectionUse).mockRejectedValue(new Error("offline"));
    await form();
    expect(await screen.findByText("Couldn’t load which environments use it.")).toBeVisible();
  });

  describe("that isn't known to be the same account's", () => {
    it("is asked about first, by name, with what uses the connection, and Enter alone keeps the old one", async () => {
      vi.mocked(envApi.connectionUse).mockResolvedValue({
        references: [{ environment_id: "e1", environment: "prod", workspace: "Acme", workflows_affected: 1, workflows: [{ id: "w1", name: "New orders" }] }],
        unlisted: 0,
      });
      const { user, paste } = await form();
      vi.mocked(api.replaceKey).mockRejectedValueOnce(asks());
      await paste();
      await waitFor(() => expect(question()).toBeVisible());
      expect(question()).toHaveTextContent(
        "This key belongs to omar@e2e.local, not to nina@e2e.local. Everything that uses this connection acts as omar@e2e.local from now on. Its triggers start from now, and events still waiting for them are dropped.",
      );
      expect(within(question()!).getByTestId("key-used-in")).toHaveTextContent("prod: New orders");
      expect(screen.getByRole("button", { name: "Keep the old key" })).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(question()).not.toBeInTheDocument();
      expect(api.replaceKey).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "Replace key" })).toHaveFocus();
      expect(said()).toEqual([]);
    });

    it("is sent again with the answer to that question, and the account shown is the new one's", async () => {
      const { user, paste } = await form();
      vi.mocked(api.replaceKey).mockRejectedValueOnce(asks()).mockImplementationOnce(async () => {
        list = [{ ...KEY, account: OMAR }];
        return answered({ same_account: false, events: "from_now" });
      });
      await paste();
      await user.click(within((await screen.findByRole("dialog", { name: "Use another Airtable account?" }))).getByRole("button", { name: "Replace key" }));
      expect(api.replaceKey).toHaveBeenLastCalledWith("c1", { credential: { value: "made-up-key" }, confirmed: "CONFIRM_ACCOUNT:2" });
      await waitFor(() =>
        expect(said()).toEqual(["Key of “Sales” replaced", "Its triggers start from now, and events that were waiting are dropped."]),
      );
      await user.click(screen.getByRole("button", { name: "Done" }));
      expect(screen.getByTestId("connection-account-c1")).toHaveTextContent("omar@e2e.local");
    });

    it("keeps the form and its key when Escape closes the question", async () => {
      const { user, onClose, paste } = await form();
      vi.mocked(api.replaceKey).mockRejectedValueOnce(asks());
      await paste();
      await waitFor(() => expect(question()).toBeVisible());
      await user.keyboard("{Escape}");
      expect(question()).not.toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId("byo-token")).toHaveValue("made-up-key");
      await user.keyboard("{Escape}");
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it("shows no account until the new key's is known, whatever an answer about the old key says by then", async () => {
    const [late, fresh] = [Promise.withResolvers<api.ConnectionAccount>(), Promise.withResolvers<api.ConnectionAccount>()];
    vi.mocked(api.connectionAccount).mockReturnValueOnce(late.promise).mockReturnValueOnce(fresh.promise);
    const { user, paste } = await form({ account: null });
    await paste();
    await waitFor(() => expect(api.connectionAccount).toHaveBeenCalledTimes(2));
    await user.click(await screen.findByRole("button", { name: "Done" }));
    await act(async () => late.resolve({ account: NINA } as never));
    expect(screen.queryByTestId("connection-account-c1")).not.toBeInTheDocument();
    await act(async () => fresh.resolve({ account: OMAR } as never));
    expect(screen.getByTestId("connection-account-c1")).toHaveTextContent("omar@e2e.local");
  });

  it("isn't undone on the screen by a list that was read before it", async () => {
    const { user, paste } = await form();
    const earlier = Promise.withResolvers<{ connections: api.Connection[] }>();
    vi.mocked(api.testConnection).mockResolvedValue({ ok: true, status: "active" });
    vi.mocked(api.listConnections).mockReturnValueOnce(earlier.promise);
    await user.click(screen.getByRole("button", { name: "Back to your connections" }));
    await user.click(screen.getByRole("button", { name: /^Test Sales/ }));
    await user.click(screen.getByRole("button", { name: /^Replace key of/ }));
    list = [{ ...KEY, account: OMAR }];
    await paste();
    await user.click(await screen.findByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.getByTestId("connection-account-c1")).toHaveTextContent("omar@e2e.local"));
    await act(async () => earlier.resolve({ connections: [KEY] }));
    expect(screen.getByTestId("connection-account-c1")).toHaveTextContent("omar@e2e.local");
  });

  it.each([
    { what: "replaced", answer: async () => answered({ events: "catching_up" }), notice: ["success", "Key of “Sales” replaced", "Events since the old key stopped working come in now."] },
    {
      what: "asked about",
      answer: () => Promise.reject(asks()),
      notice: [
        "error",
        "The key of “Sales” wasn’t replaced",
        "This key belongs to omar@e2e.local, not to nina@e2e.local. Replace it again to go on.",
      ],
    },
  ])("is said to be $what in a notice when the dialog is closed by then", async ({ answer, notice }) => {
    const { paste, unmount } = await form();
    const given = Promise.withResolvers<void>();
    vi.mocked(api.replaceKey).mockImplementationOnce(() => given.promise.then(answer));
    await paste();
    unmount();
    await act(async () => given.resolve());
    await waitFor(() => expect(toasts()).toEqual([notice]));
  });

  it("stands for that connection only: what is connected after the form was left is a new one", async () => {
    const { user } = await form();
    await user.click(screen.getByRole("button", { name: "Back to your connections" }));
    await user.click(screen.getByRole("button", { name: "Use your own credentials →" }));
    await user.click(screen.getByTestId("byo-app-airtable"));
    vi.mocked(api.createTokenConnection).mockResolvedValue({ ...KEY, id: "c2" });
    vi.mocked(api.testConnection).mockResolvedValue({ ok: true, status: "active" });
    await user.type(screen.getByTestId("byo-token"), "made-up-key");
    await user.click(screen.getByRole("button", { name: "Connect" }));
    expect(api.createTokenConnection).toHaveBeenCalledWith(expect.objectContaining({ provider: "airtable", display_name: undefined }));
    expect(api.replaceKey).not.toHaveBeenCalled();
    expect(envApi.deleteConnection).not.toHaveBeenCalled();
  });
});
