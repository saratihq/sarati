import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import SessionsSettings from "@/components/SessionsSettings";
import { draftKeyOf, saveDraft } from "@/lib/drafts";
import { announceSessionsChanged } from "@/lib/sessionsChanged";
import { toast } from "@/lib/toast";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listSessions: vi.fn(),
  endSession: vi.fn(),
  endOtherSessions: vi.fn(),
  signOut: vi.fn(),
  getLocalAuthStatus: vi.fn(),
  authMe: vi.fn(),
  reverifyPassword: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const listSessions = vi.mocked(api.listSessions);
const endSession = vi.mocked(api.endSession);
const endOtherSessions = vi.mocked(api.endOtherSessions);
const reverifyPassword = vi.mocked(api.reverifyPassword);

const MAC_CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

const session = (over: Partial<api.DeviceSession>): api.DeviceSession => ({
  id: "s-here",
  current: false,
  method: "password",
  idp: null,
  created_at: "2026-12-10T12:00:00.000Z",
  last_seen_at: new Date(Date.now() - 3 * 60_000).toISOString(),
  expires_at: "2026-12-17T09:00:00.000Z",
  user_agent: MAC_CHROME,
  device: "Chrome on macOS",
  ip: "203.0.113.7",
  ...over,
});

const HERE = session({ id: "s-here", current: true });
const PHONE = session({ id: "s-phone", user_agent: IPHONE_SAFARI, device: "Safari on iPhone", method: "oidc", idp: "https://idp.example/", ip: "198.51.100.4" });

beforeEach(() => {
  writeLocalSession("a-sarati-session", new Date(Date.now() + 86_400_000).toISOString());
  vi.clearAllMocks();
  listSessions.mockResolvedValue([HERE, PHONE]);
  endSession.mockResolvedValue();
  endOtherSessions.mockResolvedValue({ revoked: 1 });
  vi.mocked(api.getLocalAuthStatus).mockResolvedValue({ enabled: true, awaiting_bootstrap: false, providers: [], email_delivery: false, password_reset: false });
  vi.mocked(api.authMe).mockResolvedValue({
    user: { id: "u1", email: "me@example.com", name: "Me" },
    email_verified: true,
    email_vouched: false,
    sign_in: { password: true, providers: {}, two_step: { on: false, backup_codes_left: 0 } },
  });
  reverifyPassword.mockResolvedValue();
});


afterEach(() => {
  clearLocalSession();
});
describe("SessionsSettings", () => {
  it("lists each device by browser and system, marks this one, and says how and when each signed in", async () => {
    render(<SessionsSettings />);

    expect(screen.getByRole("status", { name: "Loading where you're signed in" })).toBeInTheDocument();
    const rows = await screen.findAllByRole("listitem");
    expect(within(rows[0]).getByText("Chrome on macOS")).toBeInTheDocument();
    expect(within(rows[0]).getByText("This device")).toBeInTheDocument();
    expect(within(rows[0]).getByText(/Password · 203\.0\.113\.7 · Signed in Dec 10, 2026 · Active now/)).toBeInTheDocument();
    expect(within(rows[1]).getByText("Safari on iPhone")).toBeInTheDocument();
    expect(within(rows[1]).getByText(/Single sign-on · 198\.51\.100\.4 · Signed in Dec 10, 2026 · Active 3m ago/)).toBeInTheDocument();
  });

  it("names Google and GitHub sessions by the provider they signed in with", async () => {
    listSessions.mockResolvedValue([
      HERE,
      session({ id: "s-g", method: "oidc", idp: "https://accounts.google.com" }),
      session({ id: "s-gh", method: "oidc", idp: "https://github.com" }),
    ]);
    render(<SessionsSettings />);

    const rows = await screen.findAllByRole("listitem");
    expect(within(rows[1]).getByText(/^Google · /)).toBeInTheDocument();
    expect(within(rows[2]).getByText(/^GitHub · /)).toBeInTheDocument();
  });

  it("lists the devices again when another part of the page ends some of them", async () => {
    render(<SessionsSettings />);
    expect(await screen.findAllByRole("listitem")).toHaveLength(2);

    listSessions.mockResolvedValue([HERE]);
    act(() => announceSessionsChanged());
    expect(await screen.findByText("You're signed in only on this device.")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  it("signs another device out, then shows the list without it", async () => {
    listSessions.mockResolvedValueOnce([HERE, PHONE]).mockResolvedValueOnce([HERE]);
    const user = userEvent.setup();
    render(<SessionsSettings />);

    await user.click(await screen.findByRole("button", { name: "Sign out Safari on iPhone" }));

    expect(endSession).toHaveBeenCalledWith("s-phone");
    expect(toast.success).toHaveBeenCalledWith("Signed out Safari on iPhone");
    expect(await screen.findByText("You're signed in only on this device.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign out of all other devices" })).not.toBeInTheDocument();
  });

  it("keeps focus on Sign out while it signs another device out, then hands it to the next device's", async () => {
    const LINUX = session({ id: "s-linux", user_agent: "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0", device: "Firefox on Linux" });
    const signing = Promise.withResolvers<void>();
    endSession.mockReturnValueOnce(signing.promise);
    listSessions.mockResolvedValueOnce([HERE, PHONE, LINUX]).mockResolvedValueOnce([HERE, LINUX]);
    const user = userEvent.setup();
    render(<SessionsSettings />);

    const phone = await screen.findByRole("button", { name: "Sign out Safari on iPhone" });
    phone.focus();
    await user.keyboard("{Enter}");
    expect(phone).toHaveTextContent("Signing out...");
    expect(phone).toHaveAttribute("aria-disabled", "true");
    expect(phone).toHaveAttribute("aria-busy", "true");
    expect(phone).toHaveFocus();
    const idle = ["Sign out Firefox on Linux", "Sign out of this device", "Sign out of all other devices"].map((name) => screen.getByRole("button", { name }));
    for (const held of idle) {
      expect(held).toHaveAttribute("aria-disabled", "true");
      expect(held).not.toHaveAttribute("aria-busy");
    }
    await user.keyboard("{Enter}");
    act(() => idle.forEach((held) => held.click()));
    expect(endSession).toHaveBeenCalledTimes(1);
    expect(endOtherSessions).not.toHaveBeenCalled();
    expect(api.signOut).not.toHaveBeenCalled();

    await act(async () => signing.resolve());
    await waitFor(() => expect(screen.queryByText("Safari on iPhone")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Sign out Firefox on Linux" })).toHaveFocus());
  });

  it("shows Sign out of all other devices as busy, holding each device's Sign out, while it signs the others out", async () => {
    const signing = Promise.withResolvers<{ revoked: number }>();
    endOtherSessions.mockReturnValueOnce(signing.promise);
    listSessions.mockResolvedValueOnce([HERE, PHONE]).mockResolvedValueOnce([HERE]);
    const user = userEvent.setup();
    render(<SessionsSettings />);

    const others = await screen.findByRole("button", { name: "Sign out of all other devices" });
    await user.tab();
    await user.tab();
    await user.tab();
    expect(others).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(others).toHaveTextContent("Signing out...");
    expect(others).toHaveAttribute("aria-disabled", "true");
    expect(others).toHaveAttribute("aria-busy", "true");
    expect(others).toHaveFocus();
    const held = ["Sign out of this device", "Sign out Safari on iPhone"].map((name) => screen.getByRole("button", { name }));
    for (const row of held) {
      expect(row).toHaveAttribute("aria-disabled", "true");
      expect(row).not.toHaveAttribute("aria-busy");
    }
    await user.keyboard("{Enter}");
    act(() => held.forEach((row) => row.click()));
    expect(endOtherSessions).toHaveBeenCalledTimes(1);
    expect(endSession).not.toHaveBeenCalled();
    expect(api.signOut).not.toHaveBeenCalled();

    await act(async () => signing.resolve({ revoked: 1 }));
    expect(await screen.findByText("You're signed in only on this device.")).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith("Signed out 1 other device");
    await waitFor(() => expect(screen.getByRole("region", { name: "Where you're signed in" })).toHaveFocus());
  });

  it("signs this browser out entirely from its own row", async () => {
    vi.mocked(api.signOut).mockReturnValueOnce(new Promise(() => {}));
    const user = userEvent.setup();
    render(<SessionsSettings />);

    const button = await screen.findByRole("button", { name: "Sign out of this device" });
    await user.click(button);
    expect(api.signOut).toHaveBeenCalledTimes(1);
    expect(endSession).not.toHaveBeenCalled();
    expect(button).toHaveTextContent("Signing out...");
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent("Signing out…");
  });

  it("asks before signing this browser out deletes unsaved edits, and hands focus back to that row", async () => {
    writeLocalSession(`h.${btoa(JSON.stringify({ sub: "u1" })).replace(/=+$/, "")}.s`, new Date(Date.now() + 86_400_000).toISOString());
    saveDraft("u1", draftKeyOf("u1", "wf_1", "a"), { ir: { nodes: [] }, name: "Orders", savedAt: "2026-12-22T09:00:00.000Z" });
    const user = userEvent.setup();
    render(<SessionsSettings />);

    const button = await screen.findByRole("button", { name: "Sign out of this device" });
    await user.click(button);
    expect(screen.getByRole("dialog", { name: "Sign out?" })).toHaveTextContent("Your unsaved edits to “Orders” will be deleted");
    expect(api.signOut).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(button).toHaveFocus();
    localStorage.clear();
  });

  it("says so, and lets you try again, when signing this browser out did not finish", async () => {
    vi.mocked(api.signOut).mockRejectedValueOnce(new Error("Sarati didn't confirm it, so this device is still signed in."));
    const user = userEvent.setup();
    render(<SessionsSettings />);

    const button = await screen.findByRole("button", { name: "Sign out of this device" });
    await user.click(button);
    expect(toast.error).toHaveBeenCalledWith("Couldn't sign out", "Sarati didn't confirm it, so this device is still signed in.");
    await waitFor(() => expect(button).not.toHaveAttribute("aria-disabled"));
    expect(button).toHaveTextContent("Sign out");
  });

  it("confirms it's you in place before signing every other device out, then does it", async () => {
    endOtherSessions
      .mockRejectedValueOnce(new api.ApiError("Confirm it's you to continue.", 403, "reauth_required"))
      .mockResolvedValueOnce({ revoked: 1 });
    const user = userEvent.setup();
    render(<SessionsSettings />);

    await user.click(await screen.findByRole("button", { name: "Sign out of all other devices" }));
    const confirm = await screen.findByRole("dialog", { name: "Confirm it's you" });
    expect(within(confirm).getByText(/Signing every other device out needs you to confirm it's you\./)).toBeInTheDocument();
    await user.type(await within(confirm).findByLabelText("Password"), "pw{Enter}");

    await waitFor(() => expect(endOtherSessions).toHaveBeenCalledTimes(2));
    expect(reverifyPassword).toHaveBeenCalledWith("pw");
    expect(toast.success).toHaveBeenCalledWith("Signed out 1 other device");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("signs nothing out when confirming is cancelled", async () => {
    endSession.mockRejectedValueOnce(new api.ApiError("Confirm it's you to continue.", 403, "reauth_required"));
    const user = userEvent.setup();
    render(<SessionsSettings />);

    await user.click(await screen.findByRole("button", { name: "Sign out Safari on iPhone" }));
    await screen.findByRole("dialog", { name: "Confirm it's you" });
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(endSession).toHaveBeenCalledTimes(1);
    expect(reverifyPassword).not.toHaveBeenCalled();
  });

  it("shows a failed load with a retry, never an empty list", async () => {
    listSessions.mockRejectedValueOnce(new Error("Can't reach the Sarati server.")).mockResolvedValueOnce([HERE]);
    const user = userEvent.setup();
    render(<SessionsSettings />);

    expect(await screen.findByText("Can't reach the Sarati server.")).toBeInTheDocument();
    expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("You're signed in only on this device.")).toBeInTheDocument();
  });

  it("holds its Retry, reading Retrying…, while the devices load, then hands focus to the list, so a second Enter signs nothing out", async () => {
    listSessions.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    const answer = Promise.withResolvers<api.DeviceSession[]>();
    const user = userEvent.setup();
    render(<SessionsSettings />);

    listSessions.mockReturnValueOnce(answer.promise);
    (await screen.findByRole("button", { name: "Retry" })).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(listSessions).toHaveBeenCalledTimes(2);

    await act(async () => answer.resolve([HERE, PHONE]));
    const signOutHere = screen.getByRole("button", { name: "Sign out of this device" });
    const region = document.activeElement;
    expect(region).toHaveAttribute("tabindex", "-1");
    expect(region).toContainElement(signOutHere);
    expect(screen.getByRole("region", { name: "Where you're signed in" })).not.toHaveFocus();
    await user.keyboard("{Enter}");
    expect(api.signOut).not.toHaveBeenCalled();
    expect(endSession).not.toHaveBeenCalled();
    await user.tab();
    expect(signOutHere).toHaveFocus();
    expect(region).not.toHaveAttribute("tabindex");
    await user.click(screen.getByText(/198\.51\.100\.4/));
    expect(document.body).toHaveFocus();
  });

  it("leaves focus on the page when a Retry fails after you click away", async () => {
    listSessions.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    const answer = Promise.withResolvers<api.DeviceSession[]>();
    const user = userEvent.setup();
    render(<SessionsSettings />);

    listSessions.mockReturnValueOnce(answer.promise);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    await user.click(document.body);
    await act(async () => answer.reject(new Error("Still can't reach the Sarati server.")));

    expect(await screen.findByText("Still can't reach the Sarati server.")).toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });

  it("stays hidden for a session this instance did not issue", async () => {
    listSessions.mockRejectedValue(new api.ApiError("This needs a signed-in session.", 403, "session_required"));
    const { container } = render(<SessionsSettings />);

    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});

it("says signing out the others may have gone through when this browser left the account before the answer", async () => {
  endOtherSessions.mockRejectedValueOnce(new api.LeftMeanwhile("This browser signed in to another account before Sarati answered", "Reload the page."));
  render(<SessionsSettings />);
  await userEvent.click(await screen.findByRole("button", { name: "Sign out of all other devices" }));
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith(
      "This browser signed in to another account before Sarati answered",
      "This may have gone through. Reload the page.",
    ),
  );
});
