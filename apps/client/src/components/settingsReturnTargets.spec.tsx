import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as flow from "@/lib/providerFlow";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import ApiKeysSettings from "./ApiKeysSettings";
import DeleteAccountSettings from "./DeleteAccountSettings";
import PasswordSettings from "./PasswordSettings";
import ProfileSettingsPage from "./ProfileSettingsPage";
import SessionsSettings from "./SessionsSettings";
import SignInSettings from "./SignInSettings";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getLocalAuthStatus: vi.fn(),
  authMe: vi.fn(),
  changePassword: vi.fn(),
  listSessions: vi.fn(),
  endOtherSessions: vi.fn(),
  listApiKeys: vi.fn(),
  createApiKey: vi.fn(),
  previewAccountDeletion: vi.fn(),
  requestEmailChange: vi.fn(),
}));
vi.mock("@/lib/providerFlow", async (importOriginal) => ({
  ...(await importOriginal<typeof flow>()),
  beginProviderFlow: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const beginFlow = vi.mocked(flow.beginProviderFlow);
const reauth = () => new api.ApiError("Confirm it's you to continue.", 403, "reauth_required");

/** An account with no password, so confirming it's you is a round trip that comes back to `returnTo`. */
function signsInWithoutPassword() {
  vi.mocked(api.getLocalAuthStatus).mockResolvedValue({
    enabled: true,
    awaiting_bootstrap: false,
    providers: ["oidc", "github"],
    email_delivery: false,
    password_reset: true,
  });
  vi.mocked(api.authMe).mockResolvedValue({
    user: { id: "u1", email: "me@example.com", name: "Me" },
    email_verified: true,
    email_vouched: false,
    sign_in: { password: false, providers: { oidc: { connected: true, email: "me@idp.example" }, github: { connected: false, email: null } }, two_step: { on: false, backup_codes_left: 0 } },
  });
}

async function confirmThroughProvider(user: ReturnType<typeof userEvent.setup>, via = "single sign-on") {
  const confirm = await screen.findByRole("dialog", { name: "Confirm it's you" });
  await user.click(await within(confirm).findByRole("button", { name: `Continue with ${via}` }));
}

beforeEach(() => {
  writeLocalSession("a-sarati-session", new Date(Date.now() + 86_400_000).toISOString());
  signsInWithoutPassword();
  beginFlow.mockResolvedValue();
});

afterEach(() => {
  clearLocalSession();
  vi.clearAllMocks();
});

describe("Settings: every round trip comes back to the page its section now lives on", () => {
  it("a first password comes back to Security", async () => {
    vi.mocked(api.authMe).mockResolvedValue({
      user: { id: "u1", email: "me@example.com", name: "Me" },
      email_verified: true,
      email_vouched: false,
      sign_in: { password: false, providers: { github: { connected: true, email: "me@users.example" } }, two_step: { on: false, backup_codes_left: 0 } },
    });
    vi.mocked(api.changePassword).mockRejectedValue(reauth());
    const user = userEvent.setup();
    render(<PasswordSettings />);

    await user.click(await screen.findByRole("button", { name: "Set a password" }));
    await user.type(screen.getByLabelText("New password"), "a-new-passphrase-nobody-guessed{Enter}");
    await confirmThroughProvider(user, "GitHub");

    expect(beginFlow).toHaveBeenCalledWith("github", { purpose: "reverify", returnTo: "/settings/security" });
  });

  it("connecting a sign-in method comes back to Security", async () => {
    const user = userEvent.setup();
    render(<SignInSettings />);

    await user.click(await screen.findByRole("button", { name: "Connect GitHub" }));

    expect(beginFlow).toHaveBeenCalledWith("github", { purpose: "link", returnTo: "/settings/security" });
  });

  it("signing every other device out comes back to Security", async () => {
    vi.mocked(api.listSessions).mockResolvedValue([
      { id: "a", current: true, method: "oidc", idp: null, created_at: "2026-12-01T00:00:00Z", last_seen_at: "2026-12-01T00:00:00Z", expires_at: "2026-12-30T00:00:00Z", user_agent: "", device: null, ip: null },
      { id: "b", current: false, method: "oidc", idp: null, created_at: "2026-12-01T00:00:00Z", last_seen_at: "2026-12-01T00:00:00Z", expires_at: "2026-12-30T00:00:00Z", user_agent: "", device: null, ip: null },
    ]);
    vi.mocked(api.endOtherSessions).mockRejectedValue(reauth());
    const user = userEvent.setup();
    render(<SessionsSettings />);

    await user.click(await screen.findByRole("button", { name: "Sign out of all other devices" }));
    await confirmThroughProvider(user);

    expect(beginFlow).toHaveBeenCalledWith("oidc", { purpose: "reverify", returnTo: "/settings/security" });
  });

  it("deleting the account comes back to Security, resuming the deletion", async () => {
    vi.mocked(api.previewAccountDeletion).mockResolvedValue({
      email: "me@example.com",
      own_workspaces: [],
      leaves: [],
      blockers: [],
      reauth_required: true,
    });
    const user = userEvent.setup();
    render(<DeleteAccountSettings />);

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    await confirmThroughProvider(user);

    expect(beginFlow).toHaveBeenCalledWith("oidc", { purpose: "reverify", returnTo: "/settings/security?delete=1" });
  });

  it("changing your email comes back to Profile, opening the change again", async () => {
    vi.mocked(api.getLocalAuthStatus).mockResolvedValue({
      enabled: true,
      awaiting_bootstrap: false,
      providers: ["github"],
      email_delivery: true,
      password_reset: true,
    });
    vi.mocked(api.authMe).mockResolvedValue({
      user: { id: "u1", email: "me@example.com", name: "Me" },
      email_verified: true,
      email_vouched: false,
      sign_in: { password: false, providers: { github: { connected: true, email: "me@users.example" } }, two_step: { on: false, backup_codes_left: 0 } },
    });
    vi.mocked(api.requestEmailChange).mockRejectedValue(reauth());
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    await user.click(await screen.findByRole("button", { name: "Change email" }));
    await user.type(screen.getByLabelText("New email"), "me@new.example{Enter}");
    await confirmThroughProvider(user, "GitHub");

    expect(beginFlow).toHaveBeenCalledWith("github", { purpose: "reverify", returnTo: "/settings?change_email=1" });
  });

  it("creating an API key comes back to Keys", async () => {
    vi.mocked(api.listApiKeys).mockResolvedValue({ api_keys: [], grantable_scopes: ["workflow:read"] });
    vi.mocked(api.createApiKey).mockRejectedValue(reauth());
    const user = userEvent.setup();
    render(<ApiKeysSettings />);

    await user.click(await screen.findByRole("button", { name: "Create key" }));
    await user.type(screen.getByLabelText("Name"), "CI deploy");
    await user.click(screen.getByRole("checkbox", { name: "Read workflows" }));
    await user.click(screen.getByRole("button", { name: "Create key" }));
    await confirmThroughProvider(user);

    expect(beginFlow).toHaveBeenCalledWith("oidc", { purpose: "reverify", returnTo: "/settings/keys" });
  });
});
