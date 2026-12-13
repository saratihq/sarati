import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import ApiKeysSettings from "@/components/ApiKeysSettings";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listApiKeys: vi.fn(),
  createApiKey: vi.fn(),
  revokeApiKey: vi.fn(),
  getLocalAuthStatus: vi.fn(),
  authMe: vi.fn(),
  reverifyPassword: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const listApiKeys = vi.mocked(api.listApiKeys);
const createApiKey = vi.mocked(api.createApiKey);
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

const createButton = () => screen.getByRole("button", { name: /Create key/ });

beforeEach(() => {
  writeLocalSession("a-sarati-session", new Date(Date.now() + 86_400_000).toISOString());
  listApiKeys.mockResolvedValue({ api_keys: [], grantable_scopes: GRANTABLE });
  createApiKey.mockResolvedValue({ id: "k9", name: "n", key: "ork_secret", prefix: "ork_secret", created_at: null });
});


afterEach(() => {
  clearLocalSession();
});
describe("ApiKeysSettings", () => {
  it("offers the scopes the server grants, not a list of its own", async () => {
    listApiKeys.mockResolvedValue({ api_keys: [], grantable_scopes: ["workflow:read", "some:future:scope"] });
    render(<ApiKeysSettings />);

    expect(await screen.findByRole("checkbox", { name: "Read workflows" })).toBeInTheDocument();
    // An unlabelled scope still renders, so a server addition is never silently unofferable.
    expect(screen.getByRole("checkbox", { name: "some:future:scope" })).toBeInTheDocument();
    expect(
      screen.queryByRole("checkbox", { name: "Manage your platform keys (Composio, Anthropic)" }),
    ).not.toBeInTheDocument();
  });

  it("names what org:manage reaches on a pinned key, its holder's platform keys, never an organization", async () => {
    render(<ApiKeysSettings />);

    expect(
      await screen.findByRole("checkbox", { name: "Manage your platform keys (Composio, Anthropic)" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/organization/i)).not.toBeInTheDocument();
  });

  it("says a dry-run key's reads are real, never that it changes nothing", async () => {
    listApiKeys.mockResolvedValue({ api_keys: [], grantable_scopes: ["run:dry", "run:execute"] });
    render(<ApiKeysSettings />);

    expect(await screen.findByRole("checkbox", { name: "Dry runs — reads run for real" })).toBeInTheDocument();
    expect(screen.queryByText(/nothing outside/)).not.toBeInTheDocument();
  });

  it("refuses to create until the key is named and given at least one power", async () => {
    render(<ApiKeysSettings />);
    await screen.findByRole("checkbox", { name: "Read workflows" });

    expect(createButton()).toBeDisabled();
    expect(screen.getByText("Name the key")).toBeInTheDocument();

    await userEvent.type(screen.getByRole("textbox", { name: "Key name" }), "CI deploy");
    expect(createButton()).toBeDisabled();
    expect(screen.getByText("Pick at least one thing it may do")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("checkbox", { name: "Read workflows" }));
    expect(createButton()).toBeEnabled();
  });

  it("sends exactly the scopes that were ticked", async () => {
    render(<ApiKeysSettings />);
    await screen.findByRole("checkbox", { name: "Read workflows" });

    await userEvent.type(screen.getByRole("textbox", { name: "Key name" }), "CI deploy");
    await userEvent.click(screen.getByRole("checkbox", { name: "Read workflows" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Publish, promote and merge" }));
    await userEvent.click(createButton());

    expect(createApiKey).toHaveBeenCalledWith("CI deploy", ["workflow:read", "workflow:deploy"]);
    expect(await screen.findByText("ork_secret")).toBeInTheDocument();
  });

  it("shows each key's powers, and flags a legacy full-access key for replacement", async () => {
    listApiKeys.mockResolvedValue({
      api_keys: [key({ id: "a", scopes: ["workflow:read"] }), key({ id: "b", name: "old", scopes: null })],
      grantable_scopes: GRANTABLE,
    });
    render(<ApiKeysSettings />);

    // Scoped to the list: the picker renders the same wording in its checkbox labels.
    expect(await screen.findByText("Read workflows", { selector: "p" })).toBeInTheDocument();
    expect(screen.getByText(/Full access — issued before keys carried scopes/)).toBeInTheDocument();
  });

  it("clears the picker after a key is issued, so the next key starts from nothing", async () => {
    render(<ApiKeysSettings />);
    await screen.findByRole("checkbox", { name: "Read workflows" });

    await userEvent.type(screen.getByRole("textbox", { name: "Key name" }), "CI deploy");
    await userEvent.click(screen.getByRole("checkbox", { name: "Read workflows" }));
    await userEvent.click(createButton());

    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Read workflows" })).not.toBeChecked());
    expect(createButton()).toBeDisabled();
  });

  it("confirms it's you in place when the last sign-in is stale, then creates the key it was asked for", async () => {
    vi.mocked(api.getLocalAuthStatus).mockResolvedValue({ enabled: true, awaiting_bootstrap: false, providers: [], email_delivery: false, password_reset: false });
    vi.mocked(api.authMe).mockResolvedValue({
      user: { id: "u1", email: "me@example.com", name: "Me" },
      sign_in: { password: true, providers: {} },
    });
    createApiKey.mockRejectedValueOnce(new api.ApiError("Confirm it's you to continue.", 403, "reauth_required"));
    reverifyPassword.mockResolvedValue();
    render(<ApiKeysSettings />);
    await screen.findByRole("checkbox", { name: "Read workflows" });

    await userEvent.type(screen.getByRole("textbox", { name: "Key name" }), "CI deploy");
    await userEvent.click(screen.getByRole("checkbox", { name: "Read workflows" }));
    await userEvent.click(createButton());
    const confirm = await screen.findByRole("dialog", { name: "Confirm it's you" });
    await userEvent.type(await within(confirm).findByLabelText("Password"), "pw{Enter}");

    expect(await screen.findByText("ork_secret")).toBeInTheDocument();
    expect(reverifyPassword).toHaveBeenCalledWith("pw");
    expect(createApiKey.mock.calls).toEqual([
      ["CI deploy", ["workflow:read"]],
      ["CI deploy", ["workflow:read"]],
    ]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("tells a sign-in with no Sarati session here to sign in again, never offering a password it could not confirm with", async () => {
    clearLocalSession();
    vi.mocked(api.getLocalAuthStatus).mockResolvedValue({ enabled: true, awaiting_bootstrap: false, providers: ["oidc"], email_delivery: false, password_reset: false });
    vi.mocked(api.authMe).mockResolvedValue({
      user: { id: "u1", email: "me@example.com", name: "Me" },
      sign_in: { password: true, providers: { oidc: { connected: true, email: "me@example.com" } } },
    });
    createApiKey.mockRejectedValueOnce(new api.ApiError("Confirm it's you to continue.", 403, "reauth_required"));
    render(<ApiKeysSettings />);
    await screen.findByRole("checkbox", { name: "Read workflows" });

    await userEvent.type(screen.getByRole("textbox", { name: "Key name" }), "CI deploy");
    await userEvent.click(screen.getByRole("checkbox", { name: "Read workflows" }));
    await userEvent.click(createButton());
    const confirm = await screen.findByRole("dialog", { name: "Confirm it's you" });

    expect(
      await within(confirm).findByText(
        "This sign-in can't confirm it's you in place. Sign out, sign in again, and try within 10 minutes.",
      ),
    ).toBeInTheDocument();
    expect(within(confirm).queryByLabelText("Password")).not.toBeInTheDocument();
    expect(within(confirm).queryByRole("button", { name: "Use single sign-on" })).not.toBeInTheDocument();
    expect(reverifyPassword).not.toHaveBeenCalled();
  });
});
