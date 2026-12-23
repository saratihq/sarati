import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import ApiKeysSettings from "@/components/ApiKeysSettings";
import { PrimaryActionScope } from "@/components/ui/primary-action";
import { signedOutKey } from "@/lib/drafts";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { keepToOneAccount } from "@/lib/ownPage";
import { pageLoads } from "@/lib/pageAccount";
import { signOut } from "@/lib/signOut";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listApiKeys: vi.fn(),
  createApiKey: vi.fn(),
  revokeApiKey: vi.fn(),
  getLocalAuthStatus: vi.fn(),
  authMe: vi.fn(),
  reverifyPassword: vi.fn(),
  signOut: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const listApiKeys = vi.mocked(api.listApiKeys);
const createApiKey = vi.mocked(api.createApiKey);
const revokeApiKey = vi.mocked(api.revokeApiKey);
const reverifyPassword = vi.mocked(api.reverifyPassword);

const GRANTABLE = ["workflow:read", "workflow:deploy", "org:manage"];

const key = (over: Partial<api.ApiKeySummary> = {}): api.ApiKeySummary => ({
  id: "k1",
  name: "CI deploy",
  prefix: "ork_abc123",
  scopes: ["workflow:read"],
  last_used_at: null,
  expires_at: null,
  revoked_at: null,
  created_at: "2026-08-01T00:00:00.000Z",
  ...over,
});

const createButton = () => screen.getByRole("button", { name: /Create key|Creating/ });
const ISSUED: api.IssuedApiKey = { id: "k9", name: "CI deploy", key: "ork_secret", prefix: "ork_secret", created_at: null };
const DROPPED = new Error("Can't reach the Sarati server. Check your connection, or try again in a moment.");

/** Fills the form for a read-only key named CI deploy and sends it. */
async function sendForm() {
  await openForm();
  await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "CI deploy");
  await userEvent.click(screen.getByRole("checkbox", { name: "Read workflows" }));
  await userEvent.click(createButton());
}

/** Opens the create form from the section's Create key, once the keys are in. */
async function openForm() {
  await userEvent.click(await screen.findByRole("button", { name: "Create key" }));
  await screen.findByRole("textbox", { name: "Name" });
}

beforeEach(() => {
  writeLocalSession("a-sarati-session", new Date(Date.now() + 86_400_000).toISOString());
  listApiKeys.mockResolvedValue({ api_keys: [], grantable_scopes: GRANTABLE });
  createApiKey.mockResolvedValue({ id: "k9", name: "n", key: "ork_secret", prefix: "ork_secret", created_at: null });
});


afterEach(() => {
  clearLocalSession();
  sessionStorage.clear();
});
describe("ApiKeysSettings", () => {
  it("offers the scopes the server grants, not a list of its own", async () => {
    listApiKeys.mockResolvedValue({ api_keys: [], grantable_scopes: ["workflow:read", "some:future:scope"] });
    render(<ApiKeysSettings />);
    await openForm();

    expect(await screen.findByRole("checkbox", { name: "Read workflows" })).toBeInTheDocument();
    // An unlabelled scope still renders, so a server addition is never silently unofferable.
    expect(screen.getByRole("checkbox", { name: "some:future:scope" })).toBeInTheDocument();
    expect(
      screen.queryByRole("checkbox", { name: "Manage your provider keys (Composio, Anthropic)" }),
    ).not.toBeInTheDocument();
  });

  it("names what org:manage reaches on a pinned key, its holder's provider keys, never an organization", async () => {
    render(<ApiKeysSettings />);
    await openForm();

    expect(
      await screen.findByRole("checkbox", { name: "Manage your provider keys (Composio, Anthropic)" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/organization/i)).not.toBeInTheDocument();
  });

  it("says a dry-run key's reads are real, never that it changes nothing", async () => {
    listApiKeys.mockResolvedValue({ api_keys: [], grantable_scopes: ["run:dry", "run:execute"] });
    render(<ApiKeysSettings />);
    await openForm();

    expect(await screen.findByRole("checkbox", { name: "Dry runs — reads run for real" })).toBeInTheDocument();
    expect(screen.queryByText(/nothing outside/)).not.toBeInTheDocument();
  });

  it("refuses to create until the key is named and given at least one power", async () => {
    render(<ApiKeysSettings />);
    await openForm();

    expect(createButton()).toBeDisabled();
    expect(screen.getByText("Name the key")).toBeInTheDocument();

    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "CI deploy");
    expect(createButton()).toBeDisabled();
    expect(screen.getByText("Pick at least one thing it may do")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("checkbox", { name: "Read workflows" }));
    expect(createButton()).toBeEnabled();
  });

  it("sends exactly the scopes that were ticked", async () => {
    render(<ApiKeysSettings />);
    await openForm();

    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "CI deploy");
    await userEvent.click(screen.getByRole("checkbox", { name: "Read workflows" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Publish, promote and merge" }));
    await userEvent.click(createButton());

    expect(createApiKey).toHaveBeenCalledWith("CI deploy", ["workflow:read", "workflow:deploy"], expect.stringMatching(/^[0-9a-f]{32}$/));
    expect(await screen.findByText("ork_secret")).toBeInTheDocument();
  });

  it("shows each key's powers, and flags a legacy full-access key for replacement", async () => {
    listApiKeys.mockResolvedValue({
      api_keys: [key({ id: "a", scopes: ["workflow:read"] }), key({ id: "b", name: "old", scopes: null })],
      grantable_scopes: GRANTABLE,
    });
    render(<ApiKeysSettings />);

    const list = await screen.findByRole("list");
    expect(within(list).getByText("Read workflows")).toBeInTheDocument();
    expect(screen.getByText(/Full access — issued before keys carried scopes/)).toBeInTheDocument();
  });

  it("clears the picker after a key is issued, so the next key starts from nothing", async () => {
    render(<ApiKeysSettings />);
    await openForm();

    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "CI deploy");
    await userEvent.click(screen.getByRole("checkbox", { name: "Read workflows" }));
    await userEvent.click(createButton());

    expect(await screen.findByText("ork_secret")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy" })).toHaveFocus();
    expect(screen.queryByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
    await openForm();
    expect(screen.getByRole("checkbox", { name: "Read workflows" })).not.toBeChecked();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("");
    expect(createButton()).toBeDisabled();
  });

  it("holds its Retry, reading Retrying…, while the keys load, then hands focus to the list they load into", async () => {
    listApiKeys.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    const answer = Promise.withResolvers<Awaited<ReturnType<typeof api.listApiKeys>>>();
    const user = userEvent.setup();
    render(<ApiKeysSettings />);

    listApiKeys.mockReturnValueOnce(answer.promise);
    (await screen.findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(listApiKeys).toHaveBeenCalledTimes(2);

    await act(async () => answer.resolve({ api_keys: [key()], grantable_scopes: GRANTABLE }));
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toContainElement(screen.getByRole("button", { name: "Revoke CI deploy" }));
  });

  it("hands focus to the empty list when a Retry finds no keys", async () => {
    listApiKeys.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    const user = userEvent.setup();
    render(<ApiKeysSettings />);

    (await screen.findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");

    const none = await screen.findByText("No API keys yet. Create one to call Sarati from CI or a script.");
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toContainElement(none);
  });

  it("says there are none yet, and how to start", async () => {
    render(<ApiKeysSettings />);

    expect(await screen.findByText("No API keys yet. Create one to call Sarati from CI or a script.")).toBeInTheDocument();
  });

  it("closes the form on Escape, handing focus back to Create key, and keeps nothing typed", async () => {
    render(<ApiKeysSettings />);
    await openForm();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveFocus();
    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "half-typed");
    await userEvent.keyboard("{Escape}");

    expect(screen.queryByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create key" })).toHaveFocus();
    await openForm();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("");
  });

  it("revokes a key only once it is confirmed", async () => {
    listApiKeys.mockResolvedValue({ api_keys: [key()], grantable_scopes: GRANTABLE });
    vi.mocked(api.revokeApiKey).mockResolvedValue();
    render(<ApiKeysSettings />);

    await userEvent.click(await screen.findByRole("button", { name: "Revoke CI deploy" }));
    const dialog = await screen.findByRole("dialog", { name: "Revoke API key?" });
    expect(api.revokeApiKey).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(api.revokeApiKey).toHaveBeenCalledWith("k1"));
  });

  it("hands focus to the next key's Revoke once one is revoked from the keyboard, and to API keys once none is left", async () => {
    const NIGHTLY = key({ id: "k2", name: "Nightly export" });
    listApiKeys
      .mockResolvedValueOnce({ api_keys: [key(), NIGHTLY], grantable_scopes: GRANTABLE })
      .mockResolvedValueOnce({ api_keys: [NIGHTLY], grantable_scopes: GRANTABLE })
      .mockResolvedValueOnce({ api_keys: [], grantable_scopes: GRANTABLE });
    vi.mocked(api.revokeApiKey).mockResolvedValue();
    const user = userEvent.setup();
    render(<ApiKeysSettings />);

    (await screen.findByRole("button", { name: "Revoke CI deploy" })).focus();
    await user.keyboard("{Enter}");
    await user.tab();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByText("CI deploy")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Revoke Nightly export" })).toHaveFocus());

    await user.keyboard("{Enter}");
    await user.tab();
    await user.keyboard("{Enter}");
    expect(await screen.findByText("No API keys yet. Create one to call Sarati from CI or a script.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("region", { name: "API keys" })).toHaveFocus());
  });

  it("gives focus back to Create key when Confirm it's you is cancelled", async () => {
    vi.mocked(api.getLocalAuthStatus).mockResolvedValue({ enabled: true, awaiting_bootstrap: false, providers: [], email_delivery: false, password_reset: false });
    vi.mocked(api.authMe).mockResolvedValue({
      user: { id: "u1", email: "me@example.com", name: "Me" },
      email_verified: true,
      email_vouched: false,
      sign_in: { password: true, providers: {}, two_step: { on: false, backup_codes_left: 0 } },
    });
    createApiKey.mockRejectedValueOnce(new api.ApiError("Confirm it's you to continue.", 403, "reauth_required"));
    const user = userEvent.setup();
    render(<ApiKeysSettings />);
    await openForm();
    await user.type(screen.getByRole("textbox", { name: "Name" }), "CI deploy");
    await user.click(screen.getByRole("checkbox", { name: "Read workflows" }));

    createButton().focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("dialog", { name: "Confirm it's you" });
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(createButton()).toHaveFocus();
    expect(createButton()).toHaveAccessibleName("Create key");
  });

  it("shows a new key once, framed in success with its headline in ink", async () => {
    render(<ApiKeysSettings />);
    await openForm();
    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "CI deploy");
    await userEvent.click(screen.getByRole("checkbox", { name: "Read workflows" }));
    await userEvent.click(createButton());

    const headline = await screen.findByText("Copy your new key now — you won’t be able to see it again.");
    const frame = headline.closest("div")!;
    expect(headline.parentElement!.getAttribute("style")).toContain("color: var(--orchestr-ink)");
    expect(frame.getAttribute("style")).toContain("border: 1px solid var(--orchestr-success)");
    expect(frame).toContainElement(screen.getByText("ork_secret"));
  });

  it("takes no second press while a key is being created, keeping focus on it", async () => {
    const issuing = Promise.withResolvers<api.IssuedApiKey>();
    createApiKey.mockReturnValueOnce(issuing.promise);
    const user = userEvent.setup();
    render(<ApiKeysSettings />);
    await openForm();
    await user.type(screen.getByRole("textbox", { name: "Name" }), "CI deploy");
    await user.click(screen.getByRole("checkbox", { name: "Read workflows" }));

    createButton().focus();
    await user.keyboard("{Enter}");
    expect(createButton()).toHaveAccessibleName("Creating…");
    expect(createButton()).toHaveAttribute("aria-disabled", "true");
    expect(createButton()).toHaveAttribute("aria-busy", "true");
    expect(createButton()).toHaveFocus();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Cancel" })).not.toHaveAttribute("aria-busy");
    await user.keyboard("{Enter}");
    expect(createApiKey).toHaveBeenCalledTimes(1);

    await act(async () => issuing.resolve({ id: "k9", name: "n", key: "ork_secret", prefix: "ork_secret", created_at: null }));
    expect(await screen.findByText("ork_secret")).toBeInTheDocument();
  });

  it("confirms it's you in place when the last sign-in is stale, then creates the key it was asked for", async () => {
    vi.mocked(api.getLocalAuthStatus).mockResolvedValue({ enabled: true, awaiting_bootstrap: false, providers: [], email_delivery: false, password_reset: false });
    vi.mocked(api.authMe).mockResolvedValue({
      user: { id: "u1", email: "me@example.com", name: "Me" },
      email_verified: true,
      email_vouched: false,
      sign_in: { password: true, providers: {}, two_step: { on: false, backup_codes_left: 0 } },
    });
    createApiKey.mockRejectedValueOnce(new api.ApiError("Confirm it's you to continue.", 403, "reauth_required"));
    reverifyPassword.mockResolvedValue();
    render(<ApiKeysSettings />);
    await openForm();

    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "CI deploy");
    await userEvent.click(screen.getByRole("checkbox", { name: "Read workflows" }));
    await userEvent.click(createButton());
    const confirm = await screen.findByRole("dialog", { name: "Confirm it's you" });
    await userEvent.type(await within(confirm).findByLabelText("Password"), "pw{Enter}");

    expect(await screen.findByText("ork_secret")).toBeInTheDocument();
    expect(reverifyPassword).toHaveBeenCalledWith("pw");
    expect(createApiKey.mock.calls).toEqual([
      ["CI deploy", ["workflow:read"], expect.any(String)],
      ["CI deploy", ["workflow:read"], expect.any(String)],
    ]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("gives the blue back to Create key once a key issued after confirming it's you closes its form", async () => {
    vi.mocked(api.getLocalAuthStatus).mockResolvedValue({ enabled: true, awaiting_bootstrap: false, providers: [], email_delivery: false, password_reset: false });
    vi.mocked(api.authMe).mockResolvedValue({
      user: { id: "u1", email: "me@example.com", name: "Me" },
      email_verified: true,
      email_vouched: false,
      sign_in: { password: true, providers: {}, two_step: { on: false, backup_codes_left: 0 } },
    });
    createApiKey.mockRejectedValueOnce(new api.ApiError("Confirm it's you to continue.", 403, "reauth_required"));
    reverifyPassword.mockResolvedValue();
    render(
      <PrimaryActionScope>
        <ApiKeysSettings />
      </PrimaryActionScope>,
    );
    await openForm();
    await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "CI deploy");
    await userEvent.click(screen.getByRole("checkbox", { name: "Read workflows" }));
    await userEvent.click(createButton());
    const confirm = await screen.findByRole("dialog", { name: "Confirm it's you" });
    await userEvent.type(await within(confirm).findByLabelText("Password"), "pw{Enter}");

    expect(await screen.findByText("ork_secret")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Create key" })).toHaveAttribute("data-variant", "ai"));
  });

  it("keeps the same Idempotency-Key for Try again after the connection drops, holding what it asked for", async () => {
    createApiKey.mockRejectedValueOnce(DROPPED).mockResolvedValueOnce(ISSUED);
    render(<ApiKeysSettings />);
    await sendForm();

    expect(await screen.findByRole("alert")).toHaveTextContent("The connection dropped, so the key didn’t reach you.");
    expect(screen.getByRole("textbox", { name: "Name" })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: "Read workflows" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("ork_secret")).toBeInTheDocument();
    expect(createApiKey.mock.calls[1]).toEqual(createApiKey.mock.calls[0]);
  });

  it("revokes, on Cancel, a key the dropped send made anyway", async () => {
    createApiKey.mockRejectedValueOnce(DROPPED).mockResolvedValueOnce(ISSUED);
    revokeApiKey.mockResolvedValue(undefined);
    render(<ApiKeysSettings />);
    await sendForm();
    await screen.findByRole("alert");

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Name" })).not.toBeInTheDocument());
    expect(createApiKey.mock.calls[1]).toEqual(createApiKey.mock.calls[0]);
    expect(revokeApiKey).toHaveBeenCalledWith("k9");
    expect(screen.queryByText("ork_secret")).not.toBeInTheDocument();
  });

  it("revokes the key a dropped send made when the page is left", async () => {
    createApiKey.mockRejectedValueOnce(DROPPED).mockResolvedValueOnce(ISSUED);
    revokeApiKey.mockResolvedValue(undefined);
    const page = render(<ApiKeysSettings />);
    await sendForm();
    await screen.findByRole("alert");

    page.unmount();
    await waitFor(() => expect(revokeApiKey).toHaveBeenCalledWith("k9"));
    expect(createApiKey.mock.calls[1]).toEqual(createApiKey.mock.calls[0]);
  });

  it("revokes the key a send still running made when the page is left mid-send, never showing it", async () => {
    const answer = Promise.withResolvers<api.IssuedApiKey>();
    createApiKey.mockReturnValueOnce(answer.promise);
    revokeApiKey.mockResolvedValue(undefined);
    const page = render(<ApiKeysSettings />);
    await sendForm();
    expect(createButton()).toHaveAccessibleName("Creating…");

    page.unmount();
    await act(async () => answer.resolve(ISSUED));
    await waitFor(() => expect(revokeApiKey).toHaveBeenCalledWith("k9"));
    expect(createApiKey).toHaveBeenCalledTimes(1);
  });

  it("revokes, before a sign-out ends the session, the key a dropped send made, then lets the tab go without asking", async () => {
    const tabHeld = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    createApiKey.mockRejectedValueOnce(DROPPED).mockResolvedValueOnce(ISSUED);
    revokeApiKey.mockResolvedValue(undefined);
    vi.mocked(api.signOut).mockResolvedValue(undefined);
    render(<ApiKeysSettings />);
    await sendForm();
    await screen.findByRole("alert");
    expect(tabHeld()).toBe(true);

    await act(() => signOut());
    expect(createApiKey.mock.calls[1]).toEqual(createApiKey.mock.calls[0]);
    expect(revokeApiKey).toHaveBeenCalledWith("k9");
    expect(revokeApiKey.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api.signOut).mock.invocationCallOrder[0]);
    expect(tabHeld()).toBe(false);
  });

  it.each([
    ["is still running", "has signed out", null],
    ["is still running", "is replaced", "yann"],
    ["went unanswered", "has signed out", null],
    ["went unanswered", "is replaced", "yann"],
  ])("holds the tab while a send %s, and lets it go without asking once its person %s", async (state, _, next) => {
    const signIn = (sub: string) => writeLocalSession(`h.${btoa(JSON.stringify({ sub }))}.s`, new Date(Date.now() + 3_600_000).toISOString());
    const tabHeld = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    const answer = Promise.withResolvers<api.IssuedApiKey>();
    createApiKey.mockReturnValueOnce(answer.promise);
    signIn("xenia");
    render(<ApiKeysSettings />);
    await sendForm();
    if (state === "went unanswered") {
      await act(async () => answer.reject(DROPPED));
      await screen.findByRole("alert");
    }
    expect(tabHeld()).toBe(true);

    clearLocalSession();
    if (next) signIn(next);
    expect(tabHeld()).toBe(false);
    await act(async () => answer.resolve(ISSUED));
  });

  it("lets the tab go without asking when its person signs out in another, though the cookie here is still the old one", async () => {
    const realLocation = window.location;
    let held: boolean | null = null;
    const reload = () => void (held = !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
    writeLocalSession(`h.${btoa(JSON.stringify({ sub: "xenia" }))}.s`, new Date(Date.now() + 3_600_000).toISOString());
    Object.defineProperty(globalThis, "location", { configurable: true, value: { protocol: "http:", reload } });
    pageLoads();
    const stop = keepToOneAccount();
    try {
      createApiKey.mockRejectedValueOnce(DROPPED);
      render(<ApiKeysSettings />);
      await sendForm();
      await screen.findByRole("alert");
      window.dispatchEvent(new StorageEvent("storage", { key: signedOutKey("xenia") }));
      expect(held).toBe(false);
    } finally {
      stop();
      Object.defineProperty(globalThis, "location", { configurable: true, value: realLocation });
    }
  });

  it("keeps Try again on the same attempt when Sarati is too busy to say whether it made the key", async () => {
    createApiKey
      .mockRejectedValueOnce(DROPPED)
      .mockRejectedValueOnce(new api.ApiError("Rate limit exceeded. Please try again later.", 429))
      .mockResolvedValueOnce(ISSUED);
    render(<ApiKeysSettings />);
    await sendForm();
    await screen.findByRole("alert");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Rate limit exceeded. Please try again later. The key didn’t reach you"));
    expect(screen.getByRole("checkbox", { name: "Read workflows" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("ork_secret")).toBeInTheDocument();
    expect(new Set(createApiKey.mock.calls.map((call) => call[2])).size).toBe(1);
  });

  it("lists the keys only once an attempt a reloaded page left is settled, so the key it revoked never shows", async () => {
    createApiKey.mockResolvedValueOnce({ ...ISSUED, id: "k-left" });
    revokeApiKey.mockResolvedValue(undefined);
    sessionStorage.setItem("sarati:key-attempt:idem-left", JSON.stringify({ name: "CI deploy", scopes: ["workflow:read"], user: null }));
    render(<ApiKeysSettings />);

    await screen.findByText(/No API keys yet/);
    expect(createApiKey).toHaveBeenCalledWith("CI deploy", ["workflow:read"], "idem-left");
    expect(revokeApiKey).toHaveBeenCalledWith("k-left");
    expect(revokeApiKey.mock.invocationCallOrder[0]).toBeLessThan(listApiKeys.mock.invocationCallOrder[0]);
  });

  it("lists the keys only once a send this tab left mid-send has revoked the key it made, so it never shows", async () => {
    const answer = Promise.withResolvers<api.IssuedApiKey>();
    createApiKey.mockReturnValueOnce(answer.promise);
    revokeApiKey.mockResolvedValue(undefined);
    const page = render(<ApiKeysSettings />);
    await sendForm();
    expect(createButton()).toHaveAccessibleName("Creating…");

    page.unmount();
    const listedBefore = listApiKeys.mock.calls.length;
    render(<ApiKeysSettings />);
    await act(async () => {});
    expect(listApiKeys).toHaveBeenCalledTimes(listedBefore);

    listApiKeys.mockResolvedValue({ api_keys: [key({ id: "k9", revoked_at: "2026-12-21T00:00:00Z" })], grantable_scopes: GRANTABLE });
    await act(async () => answer.resolve(ISSUED));
    await screen.findByText(/No API keys yet/);
    expect(revokeApiKey).toHaveBeenCalledWith("k9");
    expect(revokeApiKey.mock.invocationCallOrder[0]).toBeLessThan(listApiKeys.mock.invocationCallOrder[listedBefore]);
  });

  it("says in the form why a key wasn't made, and forgets it once the form closes", async () => {
    createApiKey.mockRejectedValueOnce(new api.ApiError("Name is too long.", 400));
    render(<ApiKeysSettings />);
    await sendForm();

    expect(await screen.findByRole("alert")).toHaveTextContent("Name is too long.");
    expect(createButton()).toHaveAccessibleName("Create key");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await openForm();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
