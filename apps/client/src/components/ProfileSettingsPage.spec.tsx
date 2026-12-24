import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import type { OrgSummary } from "@/api/client";
import { focusAsShown } from "@/components/focusAsShown.testing";
import ProfileSettingsPage from "@/components/ProfileSettingsPage";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { toast } from "@/lib/toast";
import { useAuth } from "@/store/useAuth";
import { useOrgs } from "@/store/useOrgs";

const push = vi.fn();
const replace = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, replace }) }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  authMe: vi.fn(),
  getLocalAuthStatus: vi.fn(),
  getEmailPause: vi.fn(),
  renameAccount: vi.fn(),
  requestEmailChange: vi.fn(),
  resendEmailChange: vi.fn(),
  verifyEmailChange: vi.fn(),
  reverifyPassword: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const authMe = vi.mocked(api.authMe);
const status = vi.mocked(api.getLocalAuthStatus);
const emailPause = vi.mocked(api.getEmailPause);
const renameAccount = vi.mocked(api.renameAccount);
const requestEmailChange = vi.mocked(api.requestEmailChange);
const resendEmailChange = vi.mocked(api.resendEmailChange);
const verifyEmailChange = vi.mocked(api.verifyEmailChange);
const reverifyPassword = vi.mocked(api.reverifyPassword);

const PERSONAL: OrgSummary = { id: "p1", name: "Me", is_personal: true, role: "owner" };
const ACME: OrgSummary = { id: "org_acme", name: "Acme Robotics", is_personal: false, role: "member" };
const ME: api.MeResponse = {
  user: { id: "u1", email: "ada@example.com", name: "Ada Lovelace" },
  email_verified: true,
  email_vouched: false,
  sign_in: { password: true, providers: {}, two_step: { on: false, backup_codes_left: 0 } },
};
const SENDS_MAIL: api.LocalAuthStatus = {
  enabled: true,
  awaiting_bootstrap: false,
  providers: [],
  email_delivery: true,
  password_reset: true,
};
const PENDING: api.PendingSignUp = { challenge_id: "ch1", resend_after: 30, expires_in: 600, resends_left: 2 };
const NEW = "ada@new.example";
const NO_MAIL_NOTE = "Changing it needs this Sarati to send email. Ask whoever runs it to set that up.";

const refusal = (status: number, code: string, details: Record<string, unknown> = {}) =>
  new api.ApiError("service words", status, code, { code, ...details });

const realLocation = window.location;
let navigatedTo: string[];

const at = (search = "") =>
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: {
      ...realLocation,
      origin: realLocation.origin,
      href: `${realLocation.origin}/settings${search}`,
      assign: (url: string) => void navigatedTo.push(url),
    },
  });

beforeEach(() => {
  vi.clearAllMocks();
  writeLocalSession("a-sarati-session", new Date(Date.now() + 86_400_000).toISOString());
  useAuth.setState({ user: null });
  useOrgs.setState({ orgs: [PERSONAL, ACME], loaded: true, activeOrgId: null });
  navigatedTo = [];
  at();
  authMe.mockResolvedValue(ME);
  status.mockResolvedValue(SENDS_MAIL);
  emailPause.mockResolvedValue(null);
});

afterEach(() => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: realLocation });
  api.setActiveOrgId(null);
  clearLocalSession();
});

describe("ProfileSettingsPage: who you're signed in as", () => {
  it("shows your name and email once they load, and a skeleton until then", async () => {
    let answer: (me: api.MeResponse) => void = () => undefined;
    authMe.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<ProfileSettingsPage />);

    expect(screen.getByRole("status", { name: "Loading your profile" })).toBeInTheDocument();
    answer(ME);
    const section = await screen.findByRole("region", { name: "Name and email" });
    expect(await within(section).findByText("Ada Lovelace")).toBeInTheDocument();
    expect(within(section).getByText("ada@example.com")).toBeInTheDocument();
  });

  it("says when your profile couldn't load, never an empty card, and loads it again on Retry", async () => {
    authMe.mockRejectedValueOnce(new Error("down")).mockResolvedValue(ME);
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load your profile");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Ada Lovelace")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Change email" })).toBeInTheDocument();
  });

  it("keeps focus on Retry while it loads again and when that fails too", async () => {
    authMe.mockRejectedValueOnce(new Error("down"));
    const failing = Promise.withResolvers<api.MeResponse>();
    authMe.mockReturnValueOnce(failing.promise);
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load your profile");
    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    expect(screen.getByText("Couldn't load your profile")).toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(authMe).toHaveBeenCalledTimes(2);

    await act(async () => failing.reject(new Error("down")));
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
  });

  it("shows your name and email when they load from elsewhere after a failed load, saying only whether you can change it is unknown", async () => {
    authMe.mockRejectedValueOnce(new Error("down"));
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load your profile");
    act(() => useAuth.setState({ user: ME.user }));
    expect(screen.getByText("ada@example.com")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't check whether you can change it");
    expect(screen.queryByRole("button", { name: "Change email" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Change email" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows your name and email when only whether you can change it fails to load, and checks that again on Retry", async () => {
    status.mockRejectedValueOnce(new Error("down"));
    const checking = Promise.withResolvers<api.LocalAuthStatus>();
    status.mockReturnValueOnce(checking.promise);
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't check whether you can change it");
    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByText("ada@example.com")).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load your profile")).not.toBeInTheDocument();
    expect(useAuth.getState().user).toEqual(ME.user);

    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(status).toHaveBeenCalledTimes(2);

    await act(async () => checking.resolve(SENDS_MAIL));
    expect(screen.getByRole("button", { name: "Change email" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toContainElement(screen.getByText("ada@example.com"));
  });

  it("shows your name and email as soon as they load, saying it is still checking whether you can change your email, with no Change until it knows", async () => {
    const checking = Promise.withResolvers<api.LocalAuthStatus>();
    status.mockReturnValue(checking.promise);
    render(<ProfileSettingsPage />);

    expect(await screen.findByText("ada@example.com")).toBeInTheDocument();
    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Checking whether you can change your email" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change email" })).not.toBeInTheDocument();

    await act(async () => checking.resolve(SENDS_MAIL));
    expect(screen.getByRole("button", { name: "Change email" })).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Checking whether you can change your email" })).not.toBeInTheDocument();
  });

  it("hands focus to your name and email once a Retry gets them", async () => {
    authMe.mockRejectedValueOnce(new Error("down"));
    const working = Promise.withResolvers<api.MeResponse>();
    authMe.mockReturnValueOnce(working.promise);
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load your profile");
    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();

    await act(async () => working.resolve(ME));
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toContainElement(screen.getByText("ada@example.com"));
  });

  it("says it is still checking whether you can change your email once a Retry gets your profile, handing focus to your name and email", async () => {
    authMe.mockRejectedValueOnce(new Error("down"));
    const checking = Promise.withResolvers<api.LocalAuthStatus>();
    status.mockResolvedValueOnce(SENDS_MAIL).mockReturnValueOnce(checking.promise);
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load your profile");
    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByText("ada@example.com")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Checking whether you can change your email" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toHaveAttribute("tabindex", "-1"));
    expect(document.activeElement).toContainElement(screen.getByText("ada@example.com"));

    await act(async () => checking.resolve(SENDS_MAIL));
    expect(screen.getByRole("button", { name: "Change email" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps focus on the email row's Retry when checking again fails too", async () => {
    status.mockRejectedValueOnce(new Error("down"));
    const failing = Promise.withResolvers<api.LocalAuthStatus>();
    status.mockReturnValueOnce(failing.promise);
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    const failed = await screen.findByRole("alert");
    expect(failed).toHaveTextContent("Couldn't check whether you can change it");
    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    expect(screen.getByText("Couldn't check whether you can change it")).toBeInTheDocument();

    await act(async () => failing.reject(new Error("down")));
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't check whether you can change it");
    expect(screen.getByRole("alert")).not.toBe(failed);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
  });

  it("leaves focus on the page when a Retry fails after you click away", async () => {
    authMe.mockRejectedValueOnce(new Error("down"));
    const failing = Promise.withResolvers<api.MeResponse>();
    authMe.mockReturnValueOnce(failing.promise);
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load your profile");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await user.click(document.body);
    await act(async () => failing.reject(new Error("down")));

    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });
});

describe("ProfileSettingsPage: your name", () => {
  it("edits your name in place: Edit opens it with focus, Enter saves it, and the row, the account and focus come back", async () => {
    renameAccount.mockResolvedValue({ name: "Ada King" });
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    await user.click(await screen.findByRole("button", { name: "Edit name" }));
    const field = screen.getByLabelText("Name");
    expect(field).toHaveFocus();
    expect(field).toHaveValue("Ada Lovelace");
    expect(field).toHaveAttribute("autocomplete", "name");
    expect(field).toHaveAttribute("maxlength", String(api.MAX_NAME_LENGTH));
    expect(screen.getByRole("button", { name: "Save" })).toHaveAttribute("data-variant", "ai");

    await user.clear(field);
    await user.type(field, "  Ada King {Enter}");

    expect(renameAccount).toHaveBeenCalledWith("Ada King");
    expect(await screen.findByText("Ada King")).toBeInTheDocument();
    expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();
    expect(useAuth.getState().user?.name).toBe("Ada King");
    expect(toast.success).toHaveBeenCalledWith("Name saved");
    expect(screen.getByRole("button", { name: "Edit name" })).toHaveFocus();
  });

  it("leaves your name as it was on Escape, on Cancel, and on a Save that changed nothing, sending nothing", async () => {
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    await user.click(await screen.findByRole("button", { name: "Edit name" }));
    await user.type(screen.getByLabelText("Name"), " the Second");
    await user.keyboard("{Escape}");
    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit name" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await user.type(screen.getByLabelText("Name"), " the Second");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Edit name" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();
    expect(renameAccount).not.toHaveBeenCalled();
  });

  it("holds Save while the name is blank, and shows a refusal under the field, keeping what you typed", async () => {
    renameAccount.mockRejectedValueOnce(refusal(422, "name_required")).mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    await user.click(await screen.findByRole("button", { name: "Edit name" }));
    const field = screen.getByLabelText("Name");
    await user.clear(field);
    await user.type(field, "   ");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    await user.type(field, "​");
    await user.keyboard("{Enter}");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Enter a name");
    expect(alert).toHaveTextContent("Your name can't be blank.");
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAttribute("aria-describedby", alert.id);

    await user.keyboard("{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach your instance");
    expect(field).toHaveValue("   ​");
    expect(useAuth.getState().user?.name).toBe("Ada Lovelace");
  });
  it("keeps focus on Save while your name saves and once it is refused, holding Cancel too, so Escape still closes it", async () => {
    const saving = Promise.withResolvers<{ name: string }>();
    renameAccount.mockReturnValueOnce(saving.promise);
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);

    await user.click(await screen.findByRole("button", { name: "Edit name" }));
    await user.type(screen.getByLabelText("Name"), " the Second");
    act(() => screen.getByRole("button", { name: "Save" }).focus());
    await user.keyboard("{Enter}");
    const busy = screen.getByRole("button", { name: "Saving..." });
    expect(busy).toHaveFocus();
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Cancel" })).not.toHaveAttribute("aria-busy");

    await act(async () => saving.reject(new Error("Can't reach the Sarati server.")));
    expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach your instance");
    expect(screen.getByRole("button", { name: "Save" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit name" })).toHaveFocus();
  });
});

describe("ProfileSettingsPage: your email", () => {
  it("shows your address read-only, saying why, where this Sarati sends no email", async () => {
    status.mockResolvedValue({ ...SENDS_MAIL, email_delivery: false, password_reset: false });
    render(<ProfileSettingsPage />);

    expect(await screen.findByText("Changing it needs this Sarati to send email. Ask whoever runs it to set that up.")).toBeInTheDocument();
    expect(screen.getByText("ada@example.com")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change email" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit name" })).toBeInTheDocument();
  });

  it("shows your address read-only for an account its identity provider sets", async () => {
    authMe.mockResolvedValue({ ...ME, sign_in: { password: false, providers: { oidc: { connected: true, email: "ada@example.com" } }, two_step: { on: false, backup_codes_left: 0 } } });
    render(<ProfileSettingsPage />);

    expect(
      await screen.findByText("Your organization's identity provider sets it each time you sign in. Change it there."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change email" })).not.toBeInTheDocument();
  });

  it("offers Change to an account with a password beside single sign-on", async () => {
    authMe.mockResolvedValue({ ...ME, sign_in: { password: true, providers: { oidc: { connected: true, email: "ada@example.com" } }, two_step: { on: false, backup_codes_left: 0 } } });
    render(<ProfileSettingsPage />);
    expect(await screen.findByRole("button", { name: "Change email" })).toBeInTheDocument();
  });
});

async function openChange(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  render(<ProfileSettingsPage />);
  await user.click(await screen.findByRole("button", { name: "Change email" }));
  return screen.getByRole("dialog", { name: "Change your email" });
}

/** Escape, once the dialog listens for it as it now stands: React starts that after showing it, by the queue this waits in. */
async function escape(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await act(() => new Promise<void>((resolve) => void setImmediate(resolve)));
  await user.keyboard("{Escape}");
}

async function codeStep(user: ReturnType<typeof userEvent.setup>, pending = PENDING): Promise<HTMLElement> {
  requestEmailChange.mockResolvedValue(pending);
  const dialog = await openChange(user);
  await user.type(within(dialog).getByLabelText("New email"), `${NEW}{Enter}`);
  await waitFor(() => expect(within(dialog).getByLabelText("Verification code")).toHaveFocus());
  return dialog;
}

describe("ProfileSettingsPage: changing your email", () => {
  it("gives the code box focus in the moment it shows it, so no digit typed or pasted at once is lost", async () => {
    const box = () => screen.queryByLabelText("Verification code");
    const at = focusAsShown(box);
    await codeStep(userEvent.setup());
    expect(await at).toBe(box());
  });

  it("sends a code to the new address and, once it's entered, shows the new address, says so, and gives focus back to Change", async () => {
    verifyEmailChange.mockResolvedValue({ email: NEW });
    const user = userEvent.setup();
    requestEmailChange.mockResolvedValue(PENDING);
    const dialog = await openChange(user);

    const field = within(dialog).getByLabelText("New email");
    expect(field).toHaveFocus();
    expect(field).toHaveAttribute("type", "email");
    expect(field).toHaveAttribute("autocomplete", "email");
    expect(within(dialog).getByRole("button", { name: "Send code" })).toHaveAttribute("data-variant", "ai");
    await user.type(field, " Ada@New.example {Enter}");

    expect(requestEmailChange).toHaveBeenCalledWith("Ada@New.example");
    const code = await within(dialog).findByLabelText("Verification code");
    expect(code).toHaveFocus();
    expect(code).toHaveAttribute("autocomplete", "one-time-code");
    expect(dialog).toHaveTextContent("Enter the 6-digit code we sent to Ada@New.example");
    expect(within(dialog).getByText("Resend in 30s")).toBeInTheDocument();
    expect(within(dialog).getByText(/The code expires in (9|10) minutes/)).toBeInTheDocument();

    authMe.mockResolvedValue({ ...ME, user: { ...ME.user, email: NEW } });
    await user.keyboard("123456");

    expect(verifyEmailChange).toHaveBeenCalledWith("ch1", "123456");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByText(NEW)).toBeInTheDocument();
    expect(useAuth.getState().user?.email).toBe(NEW);
    expect(toast.success).toHaveBeenCalledWith("Email changed", `You sign in with ${NEW} from now on.`);
    expect(screen.getByRole("button", { name: "Change email" })).toHaveFocus();
    await waitFor(() => expect(authMe).toHaveBeenCalledTimes(2));
  });

  it("asks you to confirm it's you when your sign-in isn't recent, then sends the code it asked for", async () => {
    requestEmailChange.mockRejectedValueOnce(refusal(403, "reauth_required")).mockResolvedValueOnce(PENDING);
    reverifyPassword.mockResolvedValue();
    const user = userEvent.setup();
    const dialog = await openChange(user);

    await user.type(within(dialog).getByLabelText("New email"), `${NEW}{Enter}`);
    const confirm = await screen.findByRole("dialog", { name: "Confirm it's you" });
    expect(confirm).toHaveTextContent("Changing your email needs you to confirm it's you.");
    await user.type(await within(confirm).findByLabelText("Password"), "the-passphrase{Enter}");

    expect(reverifyPassword).toHaveBeenCalledWith("the-passphrase");
    expect(await within(dialog).findByLabelText("Verification code")).toBeInTheDocument();
    expect(requestEmailChange).toHaveBeenNthCalledWith(2, NEW);
    expect(screen.queryByRole("dialog", { name: "Confirm it's you" })).not.toBeInTheDocument();
  });

  it("closes only the confirm-it's-you dialog on Escape, keeping the address you typed", async () => {
    requestEmailChange.mockRejectedValue(refusal(403, "reauth_required"));
    const user = userEvent.setup();
    const dialog = await openChange(user);

    await user.type(within(dialog).getByLabelText("New email"), `${NEW}{Enter}`);
    await screen.findByRole("dialog", { name: "Confirm it's you" });
    await escape(user);

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Confirm it's you" })).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: "Change your email" })).toBe(dialog);
    expect(within(dialog).getByLabelText("New email")).toHaveValue(NEW);
  });

  it("explains each refusal of the new address in plain words beside the field, keeping the dialog open", async () => {
    const user = userEvent.setup();
    const dialog = await openChange(user);
    const field = within(dialog).getByLabelText("New email");
    await user.type(field, NEW);

    for (const [err, title, body] of [
      [refusal(409, "email_follows_provider"), "Your identity provider sets your email", "Change it there."],
      [refusal(404, "email_change_unavailable"), "This Sarati can't send email", "Ask whoever runs this Sarati to set up email."],
      [refusal(422, "email_unchanged"), "That's already your email", "Enter the new address you want to sign in with."],
      [refusal(400, "email_invalid"), "Check your email address", "Enter an address mail can be delivered to"],
      [refusal(422, "email_not_allowed"), "Use an email address you'll keep", "Throwaway email addresses can't be used here."],
      [refusal(403, "email_domain_not_allowed"), "Use an address at an allowed domain", "This Sarati takes addresses at some email domains only."],
      [refusal(429, "too_many_codes", { retry_after_s: 120 }), "Too many codes", "Try again in 2 minutes."],
    ] as const) {
      requestEmailChange.mockRejectedValueOnce(err);
      await user.click(within(dialog).getByRole("button", { name: "Send code" }));
      const alert = await within(dialog).findByRole("alert");
      expect(alert).toHaveTextContent(title);
      expect(alert).toHaveTextContent(body);
      expect(field).toHaveAttribute("aria-describedby", alert.id);
      expect(within(dialog).queryByLabelText("Verification code")).not.toBeInTheDocument();
    }
  });

  it("counts the tries left on a wrong code, and after the last one starts again with the address you typed", async () => {
    verifyEmailChange
      .mockRejectedValueOnce(refusal(400, "code_invalid", { attempts_left: 2 }))
      .mockRejectedValueOnce(refusal(400, "code_invalid", { attempts_left: 0 }));
    const user = userEvent.setup();
    const dialog = await codeStep(user);

    await user.keyboard("111111");
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("That code isn't right");
    expect(alert).toHaveTextContent("2 tries left.");
    expect(within(dialog).getByLabelText("Verification code")).toHaveValue("");

    await user.keyboard("222222");
    expect(await within(dialog).findByText("That was the last try for this email change.")).toBeInTheDocument();
    const again = within(dialog).getByRole("button", { name: "Start again" });
    expect(again).toHaveFocus();
    expect(within(dialog).queryByLabelText("Verification code")).not.toBeInTheDocument();

    await user.click(again);
    expect(within(dialog).getByLabelText("New email")).toHaveValue(NEW);
    expect(within(dialog).getByLabelText("New email")).toHaveFocus();
  });

  it("says another account took the address once the code proved it, and offers another address", async () => {
    verifyEmailChange.mockRejectedValueOnce(refusal(409, "email_taken"));
    const user = userEvent.setup();
    const dialog = await codeStep(user);

    await user.keyboard("123456");
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("Another account uses that email");
    expect(alert).toHaveTextContent("Use a different address for this account.");
    expect(alert).not.toHaveTextContent(/sign in/i);
    expect(within(dialog).queryByLabelText("Verification code")).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Start again" }));
    expect(within(dialog).getByLabelText("New email")).toHaveValue(NEW);
  });

  it("sends a new code for an expired one, counting down to the next, and checks the next code against it", async () => {
    verifyEmailChange.mockRejectedValueOnce(refusal(400, "code_expired")).mockResolvedValueOnce({ email: NEW });
    resendEmailChange.mockResolvedValue({ ...PENDING, challenge_id: "ch2", resends_left: 1 });
    const user = userEvent.setup();
    const dialog = await codeStep(user, { ...PENDING, resend_after: 0 });

    expect(within(dialog).getByRole("button", { name: "Resend code" })).toBeInTheDocument();
    await user.keyboard("123456");
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("This code has expired");
    await user.click(within(alert).getByRole("button", { name: "Send a new code" }));

    expect(resendEmailChange).toHaveBeenCalledWith("ch1");
    expect(await within(dialog).findByText("New code sent. The one before it no longer works.")).toBeInTheDocument();
    expect(within(dialog).getByText("Resend in 30s")).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Verification code")).toHaveFocus();
    await user.keyboard("654321");
    expect(verifyEmailChange).toHaveBeenLastCalledWith("ch2", "654321");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("says in the code step that a code that hasn't arrived won't while this Sarati's email is paused, and when to try again", async () => {
    const user = userEvent.setup();
    const dialog = await codeStep(user);
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();

    emailPause.mockResolvedValue({ code: "mail_unavailable", retry_after_s: 60 });
    const notice = await within(dialog).findByRole("alert", {}, { timeout: 7_000 });
    expect(notice).toHaveTextContent("Email can't be sent right now");
    expect(notice).toHaveTextContent(
      "This Sarati can't send email through its provider, so if your code hasn't arrived, it won't. Try again in 1 minute.",
    );
    expect(within(dialog).queryByRole("button", { name: /^Continue with / })).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText("Verification code")).toHaveFocus();
  }, 10_000);

  it("says when no more codes can be sent for this change, offering no Resend", async () => {
    resendEmailChange.mockResolvedValueOnce({ ...PENDING, challenge_id: "ch2", resend_after: 0, resends_left: 0 });
    const user = userEvent.setup();
    const dialog = await codeStep(user, { ...PENDING, resend_after: 0 });

    await user.click(within(dialog).getByRole("button", { name: "Resend code" }));
    expect(await within(dialog).findByText("That was the last code for this change.")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Resend code" })).not.toBeInTheDocument();
  });

  it("closes for good once this Sarati stops sending email mid-change, and the row then says why it can't change", async () => {
    verifyEmailChange.mockRejectedValueOnce(refusal(404, "email_change_unavailable"));
    const user = userEvent.setup();
    const dialog = await codeStep(user);

    await user.keyboard("123456");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("This Sarati can't send email");
    status.mockResolvedValue({ ...SENDS_MAIL, email_delivery: false, password_reset: false });
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    const note = await screen.findByText(NO_MAIL_NOTE);
    expect(screen.queryByRole("button", { name: "Change email" })).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toHaveAttribute("tabindex", "-1"));
    expect(document.activeElement).toContainElement(note);
  });

  it.each([
    ["email_change_unavailable", 404, { status: { ...SENDS_MAIL, email_delivery: false, password_reset: false } }, NO_MAIL_NOTE],
    [
      "email_follows_provider",
      409,
      { me: { ...ME, sign_in: { password: false, providers: { oidc: { connected: true, email: "ada@example.com" } }, two_step: { on: false, backup_codes_left: 0 } } } },
      "Your organization's identity provider sets it each time you sign in. Change it there.",
    ],
  ] as const)("reads the row again on closing after %s refused the new address, offering no Change", async (code, httpStatus, now, note) => {
    const user = userEvent.setup();
    const dialog = await openChange(user);
    requestEmailChange.mockRejectedValueOnce(refusal(httpStatus, code));
    await user.type(within(dialog).getByLabelText("New email"), `${NEW}{Enter}`);
    expect(await within(dialog).findByRole("alert")).toBeInTheDocument();

    if ("status" in now) status.mockResolvedValue(now.status);
    if ("me" in now) authMe.mockResolvedValue(now.me);
    await escape(user);
    expect(await screen.findByText(note)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change email" })).not.toBeInTheDocument();
    expect(document.activeElement).toContainElement(screen.getByText(note));
  });

  it("still reads the row again on closing once it learned this account can't change its email here, whatever refused after", async () => {
    const user = userEvent.setup();
    const dialog = await openChange(user);
    requestEmailChange
      .mockRejectedValueOnce(refusal(409, "email_follows_provider"))
      .mockRejectedValueOnce(refusal(422, "email_unchanged"));
    const address = within(dialog).getByLabelText("New email");
    await user.type(address, `${NEW}{Enter}`);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Your identity provider sets your email");
    await user.clear(address);
    await user.type(address, `${ME.user.email}{Enter}`);
    await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent("That's already your email"));

    authMe.mockResolvedValue({ ...ME, sign_in: { password: false, providers: { oidc: { connected: true, email: ME.user.email } }, two_step: { on: false, backup_codes_left: 0 } } });
    await escape(user);
    const note = await screen.findByText("Your organization's identity provider sets it each time you sign in. Change it there.");
    expect(screen.queryByRole("button", { name: "Change email" })).not.toBeInTheDocument();
    expect(document.activeElement).toContainElement(note);
  });

  it("reads nothing again on closing a change refused for another reason, keeping focus on Change", async () => {
    const user = userEvent.setup();
    const dialog = await openChange(user);
    requestEmailChange.mockRejectedValueOnce(refusal(422, "email_unchanged"));
    await user.type(within(dialog).getByLabelText("New email"), `${NEW}{Enter}`);
    expect(await within(dialog).findByRole("alert")).toBeInTheDocument();
    const reads = status.mock.calls.length;

    await escape(user);
    await waitFor(() => expect(screen.getByRole("button", { name: "Change email" })).toHaveFocus());
    expect(status).toHaveBeenCalledTimes(reads);
  });

  it("goes Back to the address with what you typed, and closes on Escape or Cancel, giving focus back to Change", async () => {
    const user = userEvent.setup();
    const dialog = await codeStep(user);

    await user.click(within(dialog).getByRole("button", { name: "Back" }));
    expect(within(dialog).getByLabelText("New email")).toHaveValue(NEW);
    expect(within(dialog).getByLabelText("New email")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Change email" })).toHaveFocus();

    await user.keyboard("{Enter}");
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("ada@example.com")).toBeInTheDocument();
    expect(verifyEmailChange).not.toHaveBeenCalled();
  });

  it("stays open while the code is on its way, whatever is pressed", async () => {
    const sending = Promise.withResolvers<api.PendingSignUp>();
    requestEmailChange.mockReturnValueOnce(sending.promise);
    const user = userEvent.setup();
    const dialog = await openChange(user);

    await user.type(within(dialog).getByLabelText("New email"), `${NEW}{Enter}`);
    expect(within(dialog).getByRole("button", { name: "Sending code..." })).toHaveAttribute("aria-busy", "true");
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Change your email" })).toBeInTheDocument();

    await act(async () => sending.resolve(PENDING));
    expect(within(dialog).getByLabelText("Verification code")).toHaveFocus();
  });

  it("keeps focus on Send code while the code is on its way, busy rather than disabled, and once the address is refused", async () => {
    const sending = Promise.withResolvers<api.PendingSignUp>();
    requestEmailChange.mockReturnValueOnce(sending.promise);
    const user = userEvent.setup();
    const dialog = await openChange(user);

    await user.type(within(dialog).getByLabelText("New email"), NEW);
    await user.tab();
    expect(within(dialog).getByRole("button", { name: "Send code" })).toHaveFocus();
    await user.keyboard("{Enter}");

    const busy = within(dialog).getByRole("button", { name: "Sending code..." });
    expect(busy).toHaveFocus();
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(busy).not.toBeDisabled();
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveAttribute("aria-disabled", "true");
    expect(cancel).not.toBeDisabled();
    await user.keyboard("{Enter}");
    expect(requestEmailChange).toHaveBeenCalledTimes(1);

    await act(async () => sending.reject(refusal(400, "email_invalid")));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Check your email address");
    expect(within(dialog).getByRole("button", { name: "Send code" })).toHaveFocus();
  });

  it("keeps focus on Change email while the code is checked, and on it, held, once that code is refused", async () => {
    const checking = Promise.withResolvers<{ email: string }>();
    verifyEmailChange.mockReturnValueOnce(checking.promise);
    const user = userEvent.setup();
    const dialog = await codeStep(user);

    await user.keyboard("123456");
    await user.tab();
    const busy = within(dialog).getByRole("button", { name: "Checking code..." });
    expect(busy).toHaveFocus();
    expect(busy).toHaveAttribute("aria-busy", "true");
    await user.keyboard("{Enter}");
    expect(verifyEmailChange).toHaveBeenCalledTimes(1);

    await act(async () => checking.reject(refusal(400, "code_invalid", { attempts_left: 2 })));
    expect(within(dialog).getByRole("alert")).toHaveTextContent("That code isn't right");
    const held = within(dialog).getByRole("button", { name: "Change email" });
    expect(held).toHaveFocus();
    expect(held).toHaveAttribute("aria-disabled", "true");
  });

  it("keeps focus on Resend code while the new code is on its way, holding Change email and Back without dropping them, then hands it to the code", async () => {
    const resending = Promise.withResolvers<api.PendingSignUp>();
    resendEmailChange.mockReturnValueOnce(resending.promise);
    const user = userEvent.setup();
    const dialog = await codeStep(user, { ...PENDING, resend_after: 0 });

    const resend = within(dialog).getByRole("button", { name: "Resend code" });
    act(() => resend.focus());
    await user.keyboard("{Enter}");

    const busy = within(dialog).getByRole("button", { name: "Sending a new code..." });
    expect(busy).toHaveFocus();
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(busy).not.toBeDisabled();
    for (const name of ["Change email", "Back"]) {
      const held = within(dialog).getByRole("button", { name });
      expect(held).toHaveAttribute("aria-disabled", "true");
      expect(held).not.toBeDisabled();
    }
    await user.keyboard("{Enter}");
    expect(resendEmailChange).toHaveBeenCalledTimes(1);

    await act(async () => resending.resolve({ ...PENDING, challenge_id: "ch2", resends_left: 1 }));
    expect(within(dialog).getByLabelText("Verification code")).toHaveFocus();
  });

  it("opens the change again on the return from confirming it's you elsewhere, once", async () => {
    at("?change_email=1");
    const replaced = vi.spyOn(window.history, "replaceState");
    render(<ProfileSettingsPage />);

    const dialog = await screen.findByRole("dialog", { name: "Change your email" });
    await waitFor(() => expect(within(dialog).getByLabelText("New email")).toHaveFocus());
    expect(replaced.mock.calls.map(([, , url]) => url)).toEqual(["/settings"]);
    replaced.mockRestore();
  });

  it("opens nothing on that return where this Sarati can't change it", async () => {
    at("?change_email=1");
    status.mockResolvedValue({ ...SENDS_MAIL, email_delivery: false, password_reset: false });
    const replaced = vi.spyOn(window.history, "replaceState");
    render(<ProfileSettingsPage />);

    expect(await screen.findByText(/Changing it needs this Sarati to send email/)).toBeInTheDocument();
    await waitFor(() => expect(replaced.mock.calls.map(([, , url]) => url)).toEqual(["/settings"]));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    replaced.mockRestore();
  });
});

describe("ProfileSettingsPage: an address an invite vouched for", () => {
  const VOUCHED: api.MeResponse = { ...ME, email_verified: false, email_vouched: true };
  const NOTE = "Not confirmed — until you confirm it, a password reset can't be emailed to you and you can't accept invites to it.";

  it("shows a vouched address as not confirmed with Confirm when this Sarati sends email, and why confirming needs email when it does not; once confirmed from an invite, goes back to it", async () => {
    authMe.mockResolvedValue(VOUCHED);
    const user = userEvent.setup();
    const { unmount } = render(<ProfileSettingsPage />);
    expect(await screen.findByText(NOTE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm email" })).toHaveAttribute("data-variant", "secondary");
    expect(screen.getByRole("button", { name: "Change email" })).toBeInTheDocument();
    unmount();

    status.mockResolvedValue({ ...SENDS_MAIL, email_delivery: false, password_reset: false });
    const { unmount: unmountNoMail } = render(<ProfileSettingsPage />);
    expect(
      await screen.findByText("Not confirmed. Confirming or changing it needs this Sarati to send email. Ask whoever runs it to set that up."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm email" })).not.toBeInTheDocument();
    expect(screen.queryByText(NO_MAIL_NOTE)).not.toBeInTheDocument();
    unmountNoMail();

    status.mockResolvedValue(SENDS_MAIL);
    at("?confirm_email=1&invite=tok%2F1");
    const replaced = vi.spyOn(window.history, "replaceState");
    requestEmailChange.mockResolvedValue(PENDING);
    verifyEmailChange.mockResolvedValue({ email: "ada@example.com" });
    render(<ProfileSettingsPage />);
    const dialog = await screen.findByRole("dialog", { name: "Confirm your email" });
    expect(dialog).toHaveTextContent("We'll send a code to ada@example.com.");
    expect(within(dialog).queryByLabelText("New email")).not.toBeInTheDocument();
    const send = within(dialog).getByRole("button", { name: "Send code" });
    await waitFor(() => expect(send).toHaveFocus());
    expect(send).toHaveAttribute("data-variant", "ai");
    await user.keyboard("{Enter}");

    expect(requestEmailChange).toHaveBeenCalledWith("ada@example.com");
    await waitFor(() => expect(within(dialog).getByLabelText("Verification code")).toHaveFocus());
    expect(dialog).toHaveTextContent("Enter the 6-digit code we sent to ada@example.com");
    await user.keyboard("123456");
    expect(verifyEmailChange).toHaveBeenCalledWith("ch1", "123456");
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/join/tok%2F1"));
    expect(toast.success).not.toHaveBeenCalled();
    const [withoutFlag, withoutInvite] = replaced.mock.calls.map(([, , url]) => String(url));
    expect([withoutFlag, withoutInvite]).toEqual([expect.not.stringContaining("confirm_email"), expect.not.stringContaining("invite")]);
    replaced.mockRestore();
  });

  it("says so once Confirm from the row confirms it, and that another account confirmed it first, closing for good", async () => {
    authMe.mockResolvedValue(VOUCHED);
    requestEmailChange.mockResolvedValue(PENDING);
    verifyEmailChange.mockResolvedValueOnce({ email: "ada@example.com" });
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);
    await user.click(await screen.findByRole("button", { name: "Confirm email" }));
    let dialog = screen.getByRole("dialog", { name: "Confirm your email" });
    await user.click(within(dialog).getByRole("button", { name: "Send code" }));
    await within(dialog).findByLabelText("Verification code");
    authMe.mockResolvedValue(ME);
    await user.keyboard("123456");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Your email is confirmed"));
    expect(replace).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText(NOTE)).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Confirm email" })).not.toBeInTheDocument();

    authMe.mockResolvedValue(VOUCHED);
    verifyEmailChange.mockRejectedValueOnce(refusal(409, "email_taken"));
    render(<ProfileSettingsPage />);
    const again = await screen.findAllByRole("button", { name: "Confirm email" });
    await user.click(again[0]!);
    dialog = screen.getByRole("dialog", { name: "Confirm your email" });
    await user.click(within(dialog).getByRole("button", { name: "Send code" }));
    await within(dialog).findByLabelText("Verification code");
    await user.keyboard("123456");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Another account has confirmed this addressSo this one can't. You can change this account's email instead.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  const confirmStep = async (user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> => {
    render(<ProfileSettingsPage />);
    await user.click(await screen.findByRole("button", { name: "Confirm email" }));
    const dialog = screen.getByRole("dialog", { name: "Confirm your email" });
    await user.click(within(dialog).getByRole("button", { name: "Send code" }));
    await waitFor(() => expect(within(dialog).getByLabelText("Verification code")).toHaveFocus());
    return dialog;
  };

  it("words Confirm's last wrong try as a confirmation's, and starts it again from Send code", async () => {
    authMe.mockResolvedValue(VOUCHED);
    requestEmailChange.mockResolvedValue(PENDING);
    verifyEmailChange.mockRejectedValueOnce(refusal(400, "code_invalid", { attempts_left: 0 }));
    const user = userEvent.setup();
    const dialog = await confirmStep(user);

    await user.keyboard("111111");
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("That code isn't rightThat was the last try for this confirmation.");
    expect(dialog).not.toHaveTextContent(/email change/);
    const again = within(dialog).getByRole("button", { name: "Start again" });
    expect(again).toHaveFocus();
    await user.click(again);
    expect(within(dialog).getByRole("button", { name: "Send code" })).toHaveFocus();
    expect(within(dialog).queryByLabelText("New email")).not.toBeInTheDocument();
  });

  it("closes Confirm once its code is spent while its address waits for another, never offering a different email", async () => {
    authMe.mockResolvedValue(VOUCHED);
    requestEmailChange.mockResolvedValue(PENDING);
    verifyEmailChange.mockRejectedValueOnce(refusal(400, "code_invalid", { attempts_left: 0, retry_after_s: 600 }));
    const user = userEvent.setup();
    const dialog = await confirmStep(user);

    await user.keyboard("111111");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "That was the last try for this confirmation. You can start again in 10 minutes.",
    );
    expect(within(dialog).queryByRole("button", { name: "Use a different email" })).not.toBeInTheDocument();
    const close = within(dialog).getByRole("button", { name: "Close" });
    expect(close).toHaveFocus();
    await user.click(close);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("says confirming needs email when this Sarati stops sending it before Confirm's code is sent", async () => {
    authMe.mockResolvedValue(VOUCHED);
    requestEmailChange.mockRejectedValueOnce(refusal(409, "email_change_unavailable"));
    const user = userEvent.setup();
    render(<ProfileSettingsPage />);
    await user.click(await screen.findByRole("button", { name: "Confirm email" }));
    const dialog = screen.getByRole("dialog", { name: "Confirm your email" });
    await user.click(within(dialog).getByRole("button", { name: "Send code" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "This Sarati can't send emailConfirming your email needs it to. Ask whoever runs this Sarati to set up email.",
    );
    expect(dialog).not.toHaveTextContent(/Changing your email/);
  });

  it("goes straight back to the invite Confirm was opened from once the address is already confirmed, opening nothing", async () => {
    at("?confirm_email=1&invite=tok%2F1");
    render(<ProfileSettingsPage />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/join/tok%2F1"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(requestEmailChange).not.toHaveBeenCalled();
  });
});

describe("ProfileSettingsPage: your personal workspace", () => {
  beforeEach(() => {
    useAuth.setState({ user: ME.user });
  });

  it("opens its connections and environments in place while you're in it", async () => {
    render(<ProfileSettingsPage />);

    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(push).toHaveBeenCalledWith("/integrations?picker=0");
    expect(navigatedTo).toEqual([]);
  });

  it.each([
    ["an organization", [PERSONAL, ACME], "Acme Robotics"],
    ["one whose name isn't known yet", [], "a team workspace"],
  ])("says that opening them from %s switches you, and switches you", async (_from, orgs, named) => {
    api.setActiveOrgId(ACME.id);
    useOrgs.setState({ orgs, loaded: orgs.length > 0 });
    render(<ProfileSettingsPage />);

    expect(screen.getByText(`You're working in ${named}. Opening this switches you to your personal workspace.`)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Switch and open" }));
    expect(api.getActiveOrgId()).toBeNull();
    expect(navigatedTo).toEqual(["/integrations?picker=0"]);
    expect(push).not.toHaveBeenCalled();
  });
});
