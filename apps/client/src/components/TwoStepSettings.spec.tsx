import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import TwoStepSettings from "@/components/TwoStepSettings";
import { BACKUP_CODES_FILE } from "@/components/BackupCodes";
import { keepInView } from "@/lib/keepInView";
import { toast } from "@/lib/toast";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  authMe: vi.fn(),
  getLocalAuthStatus: vi.fn(),
  reverifyPassword: vi.fn(),
  startTwoStep: vi.fn(),
  confirmTwoStep: vi.fn(),
  regenerateBackupCodes: vi.fn(),
  turnOffTwoStep: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/keepInView", () => ({ keepInView: vi.fn(() => vi.fn()) }));

const authMe = vi.mocked(api.authMe);
const start = vi.mocked(api.startTwoStep);
const confirm = vi.mocked(api.confirmTwoStep);
const regenerate = vi.mocked(api.regenerateBackupCodes);
const turnOff = vi.mocked(api.turnOffTwoStep);

const SET_UP: api.TwoStepSetUp = {
  otpauth_uri: "otpauth://totp/Sarati%20(localhost):me%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Sarati%20(localhost)&algorithm=SHA1&digits=6&period=30",
  secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
};
const CODES = Array.from({ length: 10 }, (_, i) => `AAAA-BBBB-CCCC-DD${String.fromCharCode(65 + i)}${i % 8 + 2}`);

let user: ReturnType<typeof userEvent.setup>;
let clipboard: ReturnType<typeof vi.fn>;

const meWith = (twoStep: api.TwoStepState, signIn: Partial<api.SignInMethods> = {}) => ({
  user: { id: "u1", email: "me@example.com", name: "Me" },
  email_verified: true,
  email_vouched: false,
  sign_in: { password: true, providers: {}, ...signIn, two_step: twoStep },
});

function account(twoStep: api.TwoStepState, signIn: Partial<api.SignInMethods> = {}) {
  authMe.mockResolvedValue(meWith(twoStep, signIn));
}

const OFF = { on: false, backup_codes_left: 0 };
const ON = (left = 10) => ({ on: true, backup_codes_left: left });
const refusal = (code: string, status: number, details: Record<string, unknown> = {}) =>
  new api.ApiError(code, status, code, { code, ...details });

beforeEach(() => {
  user = userEvent.setup();
  clipboard = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: clipboard } });
  vi.mocked(api.getLocalAuthStatus).mockResolvedValue({
    enabled: true,
    awaiting_bootstrap: false,
    providers: [],
    email_delivery: false,
    password_reset: false,
  });
  turnOff.mockResolvedValue(undefined);
});

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

async function setUpDialog() {
  await user.click(await screen.findByRole("button", { name: "Set up" }));
  return screen.findByRole("dialog", { name: "Set up two-step verification" });
}

describe("TwoStepSettings: turning it on", () => {
  it("sits in its own section, offers Set up while it's off, and loads before it does", async () => {
    account(OFF);
    render(<TwoStepSettings />);
    expect(screen.getByLabelText("Loading two-step verification")).toBeInTheDocument();

    const section = document.getElementById("two-step")!;
    expect(within(section).getByRole("heading", { name: "Two-step verification" })).toBeInTheDocument();
    expect(await within(section).findByText(/^Off — turn it on/)).toBeInTheDocument();
    expect(within(section).getByRole("button", { name: "Set up" })).toBeInTheDocument();
  });

  it("shows the QR code and its key, takes the app's first code, then shows the backup codes once, until Done", async () => {
    account(OFF);
    start.mockResolvedValue(SET_UP);
    confirm.mockResolvedValue({ backup_codes: CODES });
    const onChanged = vi.fn();
    render(<TwoStepSettings onChanged={onChanged} />);
    const dialog = await setUpDialog();

    expect(await within(dialog).findByRole("img", { name: "QR code for your authenticator app" })).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Setup key")).toHaveTextContent("JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP");
    await user.click(within(dialog).getByRole("button", { name: "Copy the key" }));
    expect(clipboard).toHaveBeenCalledWith(SET_UP.secret);
    const code = within(dialog).getByLabelText("Code from the app");
    expect(code).toHaveAttribute("autocomplete", "one-time-code");
    expect(within(dialog).getByRole("button", { name: "Turn on" })).toBeDisabled();

    account(ON());
    await user.click(code);
    await user.paste("123 456");
    expect(confirm).toHaveBeenCalledWith("123456");

    const codes = await screen.findByRole("dialog", { name: "Save your backup codes" });
    expect(within(codes).getAllByRole("listitem").map((li) => li.textContent)).toEqual(CODES);
    expect(within(codes).getByText(/they're shown only now/)).toBeInTheDocument();
    expect(within(codes).getByRole("button", { name: "Copy all" })).toHaveFocus();
    expect(onChanged).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Save your backup codes" })).toBeInTheDocument();

    await user.click(within(codes).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(toast.success).toHaveBeenCalledWith("Two-step verification is on", expect.stringContaining("Every other device was signed out"));
    expect(turnOff).not.toHaveBeenCalled();
    expect(await screen.findByText("On — 10 backup codes left")).toBeInTheDocument();
  });

  it("says turning it on may have gone through when this browser signed out before the answer, never that Sarati can't be reached", async () => {
    account(OFF);
    start.mockResolvedValue(SET_UP);
    confirm.mockRejectedValue(new api.LeftMeanwhile("This browser signed out before Sarati answered", "Sign in to check."));
    render(<TwoStepSettings />);
    const dialog = await setUpDialog();
    await user.click(within(dialog).getByLabelText("Code from the app"));
    await user.keyboard("654321");
    const said = await within(dialog).findByRole("alert");
    expect(said).toHaveTextContent("This browser signed out before Sarati answered");
    expect(said).toHaveTextContent("This may have gone through. Sign in to check.");
  });

  it("says a wrong first code is wrong without counting tries, clears it and keeps focus there", async () => {
    account(OFF);
    start.mockResolvedValue(SET_UP);
    confirm.mockRejectedValue(refusal("code_invalid", 400));
    render(<TwoStepSettings />);
    const dialog = await setUpDialog();
    const code = within(dialog).getByLabelText("Code from the app");
    await user.click(code);
    await user.keyboard("654321");

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("That code isn't rightCheck it, or use the newest code, and try again.");
    expect(code).toHaveValue("");
    expect(code).toHaveFocus();
  });

  it("takes Enter in the code field as its own, never pressing Copy, so the key is never copied or reported failed behind the code", async () => {
    account(OFF);
    start.mockResolvedValue(SET_UP);
    render(<TwoStepSettings />);
    const dialog = await setUpDialog();
    clipboard.mockRejectedValue(new Error("denied"));

    await user.type(within(dialog).getByLabelText("Code from the app"), "12345{Enter}");

    expect(clipboard).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(within(dialog).getByLabelText("Code from the app")).toHaveFocus();
  });

  it("keeps focus on Turn on while it turns on, busy rather than disabled, holding Cancel without dropping it", async () => {
    account(OFF);
    start.mockResolvedValue(SET_UP);
    const turning = Promise.withResolvers<{ backup_codes: string[] }>();
    confirm.mockRejectedValueOnce(refusal("unavailable", 503)).mockReturnValueOnce(turning.promise);
    render(<TwoStepSettings />);
    const dialog = await setUpDialog();
    const code = within(dialog).getByLabelText("Code from the app");
    await user.click(code);
    await user.keyboard("654321");
    await within(dialog).findByRole("alert");
    expect(code).toHaveValue("654321");
    expect(code).toHaveFocus();

    await user.tab();
    await user.tab();
    expect(within(dialog).getByRole("button", { name: "Turn on" })).toHaveFocus();
    await user.keyboard("{Enter}");

    const busy = within(dialog).getByRole("button", { name: "Turning on..." });
    expect(busy).toHaveFocus();
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(busy).not.toBeDisabled();
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveAttribute("aria-disabled", "true");
    expect(cancel).not.toBeDisabled();
    await user.keyboard("{Enter}{Escape}");
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("dialog", { name: "Set up two-step verification" })).toBe(dialog);

    await act(async () => turning.resolve({ backup_codes: CODES }));
    expect(await screen.findByRole("dialog", { name: "Save your backup codes" })).toBeInTheDocument();
  });

  it("starts again for a set-up that lapsed, with a new QR code", async () => {
    account(OFF);
    start.mockResolvedValueOnce(SET_UP).mockResolvedValueOnce({ ...SET_UP, secret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" });
    confirm.mockRejectedValue(refusal("two_step_off", 409));
    render(<TwoStepSettings />);
    const dialog = await setUpDialog();
    await user.click(within(dialog).getByLabelText("Code from the app"));
    await user.keyboard("654321");

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("This set-up has expired");
    await user.click(within(dialog).getByRole("button", { name: "Start again" }));
    expect(await screen.findByLabelText("Setup key")).toHaveTextContent("GEZD GNBV");
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("discards a set-up left unconfirmed on Cancel, and says nothing turned on", async () => {
    account(OFF);
    start.mockResolvedValue(SET_UP);
    render(<TwoStepSettings />);
    const dialog = await setUpDialog();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(turnOff).toHaveBeenCalledWith(null);
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Set up" })).toHaveFocus();
  });

  it("asks to confirm it's you first when the last sign-in is too old, then begins the set-up", async () => {
    account(OFF);
    start.mockRejectedValueOnce(refusal("reauth_required", 403)).mockResolvedValueOnce(SET_UP);
    vi.mocked(api.reverifyPassword).mockResolvedValue(undefined);
    render(<TwoStepSettings />);
    await user.click(await screen.findByRole("button", { name: "Set up" }));

    const reverify = await screen.findByRole("dialog", { name: "Confirm it's you" });
    expect(reverify).toHaveTextContent("Turning on two-step verification needs you to confirm it's you.");
    await user.type(await within(reverify).findByLabelText("Password"), "my-password");
    await user.click(within(reverify).getByRole("button", { name: "Confirm" }));

    expect(api.reverifyPassword).toHaveBeenCalledWith("my-password");
    expect(await screen.findByRole("dialog", { name: "Set up two-step verification" })).toBeInTheDocument();
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("takes up the set-up again on coming back from confirming it's you elsewhere", async () => {
    window.history.replaceState(null, "", "/settings/security?two_step=1");
    account(OFF);
    start.mockResolvedValue(SET_UP);
    render(<TwoStepSettings />);

    expect(await screen.findByRole("dialog", { name: "Set up two-step verification" })).toBeInTheDocument();
    expect(window.location.search).toBe("");
    expect(keepInView).toHaveBeenCalledWith("two-step");
  });

  it("says an instance without an encryption key can't keep an authenticator", async () => {
    account(OFF);
    start.mockRejectedValue(refusal("two_step_unavailable", 503));
    render(<TwoStepSettings />);
    await user.click(await screen.findByRole("button", { name: "Set up" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Ask an owner of this Sarati to set FERNET_KEY.");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps focus on Set up while it starts, and there when the start is refused", async () => {
    account(OFF);
    const starting = Promise.withResolvers<api.TwoStepSetUp>();
    start.mockReturnValue(starting.promise);
    render(<TwoStepSettings />);
    const setUp = await screen.findByRole("button", { name: "Set up" });

    act(() => setUp.focus());
    await user.keyboard("{Enter}");
    const pending = screen.getByRole("button", { name: "Starting..." });
    expect(pending).toHaveAttribute("aria-busy", "true");
    expect(pending).toHaveFocus();
    await act(async () => starting.reject(refusal("two_step_unavailable", 503)));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set up" })).toHaveFocus();
  });

  it("notes that an identity provider usually asks for its own second step", async () => {
    account(OFF, { password: false, providers: { oidc: { connected: true, email: "me@example.com" } } });
    render(<TwoStepSettings />);
    expect(
      await screen.findByText(
        "You sign in through your organization's identity provider, which usually asks for its own second step. Turning this on adds a code from your app after it.",
      ),
    ).toBeInTheDocument();
  });

  it("offers Retry when it can't load", async () => {
    account(OFF);
    authMe.mockRejectedValueOnce(new Error("down"));
    render(<TwoStepSettings />);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Set up" })).toBeInTheDocument();
  });

  it("holds its Retry, reading Retrying…, while it loads again, says so afresh when that fails, and hands focus to the row once it loads", async () => {
    authMe.mockRejectedValueOnce(new Error("down"));
    render(<TwoStepSettings />);
    const failed = await screen.findByRole("alert");
    expect(failed).toHaveTextContent("Couldn't load two-step verification");

    const failing = Promise.withResolvers<Awaited<ReturnType<typeof api.authMe>>>();
    authMe.mockReturnValueOnce(failing.promise);
    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(authMe).toHaveBeenCalledTimes(2);

    await act(async () => failing.reject(new Error("still down")));
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
    expect(screen.getByRole("alert")).not.toBe(failed);

    account(OFF);
    await user.keyboard("{Enter}");
    const setUp = await screen.findByRole("button", { name: "Set up" });
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toContainElement(setUp);
  });
});

describe("TwoStepSettings: once it's on", () => {
  it.each([
    [10, "On — 10 backup codes left"],
    [2, "On — only 2 backup codes left. Make new ones before you run out."],
    [1, "On — only 1 backup code left. Make new ones before you run out."],
    [0, "On — no backup codes left. Make new ones so you can still sign in without your app."],
  ])("counts %i backup codes left", async (left, detail) => {
    account(ON(left));
    render(<TwoStepSettings />);
    expect(await screen.findByText(detail)).toBeInTheDocument();
  });

  it("makes new backup codes with a code from the app, shows them once, and copies and downloads them", async () => {
    account(ON(1));
    regenerate.mockResolvedValue({ backup_codes: CODES });
    const createUrl = vi.fn(() => "blob:codes");
    const revoke = vi.fn();
    // jsdom has no object URLs; this file's environment is its own.
    Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: revoke });
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const onChanged = vi.fn();
    render(<TwoStepSettings onChanged={onChanged} />);
    await user.click(await screen.findByRole("button", { name: "New backup codes" }));

    const ask = screen.getByRole("dialog", { name: "Make new backup codes?" });
    expect(within(ask).getByLabelText("Authenticator code")).toHaveFocus();
    await user.keyboard("123456");
    expect(regenerate).toHaveBeenCalledWith({ totp: "123456" });

    const shown = await screen.findByRole("dialog", { name: "Your new backup codes" });
    await user.click(within(shown).getByRole("button", { name: "Copy all" }));
    expect(clipboard).toHaveBeenCalledWith(CODES.join("\n"));
    await user.click(within(shown).getByRole("button", { name: "Download" }));
    const anchor = clicked.mock.contexts[0] as HTMLAnchorElement;
    expect(anchor.download).toBe(BACKUP_CODES_FILE);
    expect(anchor.href).toBe("blob:codes");
    const blob = (createUrl.mock.calls[0] as unknown as [Blob])[0];
    const text = await blob.text();
    expect(text).toContain(`Sarati backup codes for ${window.location.host}`);
    expect(text).toContain(CODES.join("\n"));
    expect(revoke).toHaveBeenCalledWith("blob:codes");

    account(ON(10));
    await user.click(within(shown).getByRole("button", { name: "Done" }));
    expect(toast.success).toHaveBeenCalledWith("New backup codes made", "Your old backup codes no longer work.");
    expect(onChanged).toHaveBeenCalled();
    expect(await screen.findByText("On — 10 backup codes left")).toBeInTheDocument();
  });

  it("keeps focus on its confirm while it makes the codes, holding every button, and hands it to the codes once they're made", async () => {
    account(ON());
    const making = Promise.withResolvers<{ backup_codes: string[] }>();
    regenerate.mockReturnValueOnce(making.promise);
    render(<TwoStepSettings />);
    await user.click(await screen.findByRole("button", { name: "New backup codes" }));
    const ask = screen.getByRole("dialog", { name: "Make new backup codes?" });
    await user.click(within(ask).getByRole("button", { name: "Use a backup code instead" }));
    await user.keyboard("abcd-efgh-ijkl-mnop");

    act(() => within(ask).getByRole("button", { name: "Make new codes" }).focus());
    await user.keyboard("{Enter}");
    const busy = within(ask).getByRole("button", { name: "Making codes..." });
    expect(busy).toHaveFocus();
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(within(ask).getByRole("button", { name: "Cancel" })).toHaveAttribute("aria-disabled", "true");
    expect(within(ask).getByRole("button", { name: "Cancel" })).not.toHaveAttribute("aria-busy");
    await user.keyboard("{Enter}");
    await user.keyboard("{Escape}");
    expect(regenerate).toHaveBeenCalledTimes(1);
    expect(busy).toHaveFocus();

    await act(async () => making.resolve({ backup_codes: CODES }));
    const shown = await screen.findByRole("dialog", { name: "Your new backup codes" });
    expect(shown).toContainElement(document.activeElement as HTMLElement);
  });

  it("turns off with a backup code, says so, and hands focus to Set up before its settings are read again", async () => {
    account(ON());
    const onChanged = vi.fn();
    render(<TwoStepSettings onChanged={onChanged} />);
    await user.click(await screen.findByRole("button", { name: "Turn off" }));
    const ask = screen.getByRole("dialog", { name: "Turn off two-step verification?" });
    await user.click(within(ask).getByRole("button", { name: "Use a backup code instead" }));
    await user.keyboard("abcd-efgh-ijkl-mnop");
    const reread = Promise.withResolvers<ReturnType<typeof meWith>>();
    authMe.mockReturnValueOnce(reread.promise);
    await user.click(within(ask).getByRole("button", { name: "Turn off" }));

    expect(turnOff).toHaveBeenCalledWith({ backup_code: "ABCDEFGHIJKLMNOP" });
    expect(toast.success).toHaveBeenCalledWith("Two-step verification is off", expect.any(String));
    expect(onChanged).toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Set up" })).toHaveFocus());
    expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();

    await act(async () => reread.resolve(meWith(OFF)));
    expect(screen.getByRole("button", { name: "Set up" })).toHaveFocus();
  });

  it("gives focus back to Turn off when it is cancelled", async () => {
    account(ON());
    render(<TwoStepSettings />);
    await user.click(await screen.findByRole("button", { name: "Turn off" }));
    expect(screen.getByLabelText("Authenticator code")).toHaveFocus();
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Turn off" })).toHaveFocus();
    expect(turnOff).not.toHaveBeenCalled();
  });

  it("hands focus to Set up when it finds two-step already off, once the dialog closes", async () => {
    account(ON());
    turnOff.mockRejectedValue(refusal("two_step_off", 409));
    render(<TwoStepSettings />);
    await user.click(await screen.findByRole("button", { name: "Turn off" }));
    account(OFF);
    await user.keyboard("999999");

    const ask = screen.getByRole("dialog", { name: "Turn off two-step verification?" });
    expect(await within(ask).findByRole("alert")).toHaveTextContent("Two-step verification is off");
    await screen.findByRole("button", { name: "Set up" });
    await user.click(within(ask).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Set up" })).toHaveFocus();
  });

  it("says a wrong code is wrong and how many tries are left, keeping the dialog open", async () => {
    account(ON());
    turnOff.mockRejectedValue(refusal("code_invalid", 400, { attempts_left: 2 }));
    render(<TwoStepSettings />);
    await user.click(await screen.findByRole("button", { name: "Turn off" }));
    await user.keyboard("999999");

    const ask = screen.getByRole("dialog", { name: "Turn off two-step verification?" });
    expect(await within(ask).findByRole("alert")).toHaveTextContent("That code isn't right2 tries left.");
    expect(within(ask).getByLabelText("Authenticator code")).toHaveValue("");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("names the pause after too many wrong codes", async () => {
    account(ON());
    regenerate.mockRejectedValue(refusal("confirm_paused", 429, { retry_after_s: 600 }));
    render(<TwoStepSettings />);
    await user.click(await screen.findByRole("button", { name: "New backup codes" }));
    await user.keyboard("999999");
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("this device can't confirm it's you for 10 minutes."));
  });
});
