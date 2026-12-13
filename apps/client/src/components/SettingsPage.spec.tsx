import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import SettingsPage from "@/components/SettingsPage";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listOrgs: vi.fn(),
  getLocalAuthStatus: vi.fn(),
  authMe: vi.fn(),
  changePassword: vi.fn(),
  listSessions: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("./ApiKeysSettings", () => ({ default: () => null }));
vi.mock("./DeleteAccountSettings", () => ({ default: () => null }));
vi.mock("./PlatformKeysSettings", () => ({ default: () => null }));
vi.mock("./SignInSettings", () => ({
  default: ({ version, onChanged }: { version?: number; onChanged?: () => void }) => (
    <button type="button" onClick={onChanged}>
      Provider rows read at {version}
    </button>
  ),
}));
vi.mock("./ThemePicker", () => ({ ThemePicker: () => null }));

const listSessions = vi.mocked(api.listSessions);

const device = (id: string, current: boolean): api.DeviceSession => ({
  id,
  current,
  method: "password",
  idp: null,
  created_at: "2026-12-10T12:00:00.000Z",
  last_seen_at: new Date().toISOString(),
  expires_at: "2026-12-17T09:00:00.000Z",
  user_agent: current
    ? "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    : "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
  ip: "203.0.113.7",
});

beforeEach(() => {
  writeLocalSession("token", new Date(Date.now() + 3_600_000).toISOString());
  vi.clearAllMocks();
  vi.mocked(api.listOrgs).mockResolvedValue({ orgs: [] } as unknown as Awaited<ReturnType<typeof api.listOrgs>>);
  vi.mocked(api.getLocalAuthStatus).mockResolvedValue({
    enabled: true,
    awaiting_bootstrap: false,
    providers: [],
    email_delivery: true,
    password_reset: true,
  });
  vi.mocked(api.authMe).mockResolvedValue({
    user: { id: "u1", email: "me@example.com", name: "Me" },
    sign_in: { password: true, providers: {} },
  });
  vi.mocked(api.changePassword).mockResolvedValue(undefined);
});

afterEach(() => {
  clearLocalSession();
});

describe("SettingsPage: a password change and where you're signed in", () => {
  it("drops the devices a password change signed out from the list, without a reload", async () => {
    listSessions.mockResolvedValueOnce([device("s-here", true), device("s-other", false)]).mockResolvedValue([device("s-here", true)]);
    const user = userEvent.setup();
    render(<SettingsPage />);
    const sessions = await screen.findByRole("region", { name: "Where you're signed in" });
    expect(await within(sessions).findByText("Firefox on Linux")).toBeInTheDocument();

    await user.click(await screen.findByRole("button", { name: "Change password" }));
    await user.type(screen.getByLabelText("Current password"), "the-old-passphrase");
    await user.type(screen.getByLabelText("New password"), "a-new-passphrase-nobody-guessed");
    await user.keyboard("{Enter}");

    await waitFor(() => expect(within(sessions).queryByText("Firefox on Linux")).not.toBeInTheDocument());
    expect(within(sessions).getByText("You're signed in only on this device.")).toBeInTheDocument();
    expect(listSessions).toHaveBeenCalledTimes(2);
  });
});

describe("SettingsPage: the password row and the provider rows agree on the ways in", () => {
  const signsIn = (password: boolean, providers: api.SignInMethods["providers"]) =>
    vi.mocked(api.authMe).mockResolvedValue({ user: { id: "u1", email: "me@example.com", name: "Me" }, sign_in: { password, providers } });

  it("reads the provider rows again once a first password is set, and the password row again once a provider changes", async () => {
    listSessions.mockResolvedValue([device("s-here", true)]);
    signsIn(false, { oidc: { connected: true, email: null }, github: { connected: true, email: null } });
    const user = userEvent.setup();
    render(<SettingsPage />);
    expect(await screen.findByText(/organization's identity provider, so there's no password to set here/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Provider rows read at 0" })).toBeInTheDocument();

    signsIn(false, { oidc: { connected: false, email: null }, github: { connected: true, email: null } });
    await user.click(screen.getByRole("button", { name: "Provider rows read at 0" }));
    await user.click(await screen.findByRole("button", { name: "Set a password" }));
    await user.type(screen.getByLabelText("New password"), "a-new-passphrase-nobody-guessed");
    await user.keyboard("{Enter}");

    expect(vi.mocked(api.changePassword)).toHaveBeenLastCalledWith({ new_password: "a-new-passphrase-nobody-guessed" });
    expect(await screen.findByRole("button", { name: "Provider rows read at 2" })).toBeInTheDocument();
  });
});
