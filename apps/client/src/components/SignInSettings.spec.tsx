import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import SignInSettings from "@/components/SignInSettings";
import * as flow from "@/lib/providerFlow";
import { toast } from "@/lib/toast";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  authMe: vi.fn(),
  getLocalAuthStatus: vi.fn(),
  unlinkProvider: vi.fn(),
  reverifyPassword: vi.fn(),
}));
vi.mock("@/lib/providerFlow", async (importOriginal) => ({
  ...(await importOriginal<typeof flow>()),
  beginProviderFlow: vi.fn(),
}));
vi.mock("@/lib/localSession", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/localSession")>()),
  readLocalSession: () => "token",
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const authMe = vi.mocked(api.authMe);
const getLocalAuthStatus = vi.mocked(api.getLocalAuthStatus);
const unlink = vi.mocked(api.unlinkProvider);
const reverifyPassword = vi.mocked(api.reverifyPassword);
const beginFlow = vi.mocked(flow.beginProviderFlow);

const NOT_CONNECTED = { connected: false, email: null };

function account(
  signIn: Omit<api.SignInMethods, "two_step">,
  { passwordsOn = true, providers = Object.keys(signIn.providers) } = {},
) {
  authMe.mockResolvedValue({
    user: { id: "u1", email: "a@example.com", name: "A" },
    email_verified: true,
    email_vouched: false,
    sign_in: { ...signIn, two_step: { on: false, backup_codes_left: 0 } },
  });
  getLocalAuthStatus.mockResolvedValue({
    enabled: passwordsOn,
    awaiting_bootstrap: false,
    providers: providers as api.SignInProvider[],
    email_delivery: false,
    password_reset: false,
  });
}

const rowOf = (title: string) => screen.getByText(title, { selector: "p" }).closest(".rounded-lg") as HTMLElement;

beforeEach(() => {
  beginFlow.mockResolvedValue();
  unlink.mockResolvedValue();
  reverifyPassword.mockResolvedValue();
});

afterEach(() => {
  window.sessionStorage.clear();
});

describe("SignInSettings", () => {
  it("is absent on an instance without a sign-in provider, and never asks who you are there", async () => {
    account({ password: true, providers: {} });
    authMe.mockRejectedValue(new Error("Can't reach the Sarati server."));
    const { container } = render(<SignInSettings />);
    await waitFor(() => expect(getLocalAuthStatus).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    expect(authMe).not.toHaveBeenCalled();
  });

  it("reads how the account signs in again at a new version, without blanking the row", async () => {
    account({ password: false, providers: { github: { connected: true, email: "a@users.example" } } });
    const { rerender } = render(<SignInSettings version={0} />);
    expect(await screen.findByText("It's your only way in, so connect another one before disconnecting it.")).toBeInTheDocument();

    account({ password: true, providers: { github: { connected: true, email: "a@users.example" } } });
    rerender(<SignInSettings version={1} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByText("It's your only way in, so connect another one before disconnecting it.")).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: "Disconnect GitHub" })).not.toHaveAttribute("aria-disabled");
  });

  it("holds the rows' place while it loads", async () => {
    account({ password: true, providers: { oidc: NOT_CONNECTED } });
    let answer: (value: Awaited<ReturnType<typeof api.authMe>>) => void = () => {};
    authMe.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(<SignInSettings />);

    expect(await screen.findByRole("status", { name: "Loading how you sign in" })).toBeInTheDocument();
    answer({ user: { id: "u1", email: "a@example.com", name: "A" }, email_verified: true, email_vouched: false, sign_in: { password: true, providers: { oidc: NOT_CONNECTED }, two_step: { on: false, backup_codes_left: 0 } } });
    expect(await screen.findByRole("button", { name: "Connect Single sign-on" })).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("lists one row per provider the instance offers, each saying how it stands", async () => {
    account({
      password: true,
      providers: { google: { connected: true, email: "a@gmail.example" }, github: NOT_CONNECTED, oidc: NOT_CONNECTED },
    });
    render(<SignInSettings />);

    expect(await screen.findByText("Connected as a@gmail.example")).toBeInTheDocument();
    expect(screen.getAllByText(/^(Google|GitHub|Single sign-on)$/).map((p) => p.textContent)).toEqual([
      "Google",
      "GitHub",
      "Single sign-on",
    ]);
    expect(within(rowOf("GitHub")).getByText("Not connected — connect it to sign in with GitHub")).toBeInTheDocument();
    expect(within(rowOf("Google")).getByRole("button", { name: "Disconnect Google" })).toBeEnabled();
  });

  it("names each row's action by its provider, so the rows can be told apart without seeing them", async () => {
    account({
      password: true,
      providers: { google: { connected: true, email: "a@gmail.example" }, github: NOT_CONNECTED, oidc: NOT_CONNECTED },
    });
    render(<SignInSettings />);

    await screen.findByText("Connected as a@gmail.example");
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Disconnect Google",
      "Connect GitHub",
      "Connect Single sign-on",
    ]);
  });

  it("connects a provider at once, asking no password, while the session confirmed it's you within 10 minutes", async () => {
    account({ password: true, providers: { github: NOT_CONNECTED } });
    render(<SignInSettings />);

    await userEvent.click(await screen.findByRole("button", { name: "Connect GitHub" }));
    expect(beginFlow).toHaveBeenCalledWith("github", { purpose: "link", returnTo: "/settings/security" });
    expect(screen.queryByLabelText(/password/i)).toBeNull();
  });

  it("asks a password account whose sign-in is older to confirm it's you, then connects", async () => {
    beginFlow.mockRejectedValueOnce(new api.ApiError("Confirm it's you.", 403, "reauth_required"));
    account({ password: true, providers: { google: NOT_CONNECTED } });
    render(<SignInSettings />);

    await userEvent.click(await screen.findByRole("button", { name: "Connect Google" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirm it's you" });
    expect(dialog).toHaveTextContent("Connecting Google needs you to confirm it's you.");
    await userEvent.type(within(dialog).getByLabelText("Password"), "correct horse battery");
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));
    expect(reverifyPassword).toHaveBeenCalledWith("correct horse battery");
    await waitFor(() => expect(beginFlow).toHaveBeenLastCalledWith("google", { purpose: "link", returnTo: "/settings/security" }));
  });

  it("gives focus back to Connect when the confirm it asked for is cancelled", async () => {
    beginFlow.mockRejectedValueOnce(new api.ApiError("Confirm it's you.", 403, "reauth_required"));
    account({ password: true, providers: { google: NOT_CONNECTED } });
    const user = userEvent.setup();
    render(<SignInSettings />);

    const connect = await screen.findByRole("button", { name: "Connect Google" });
    act(() => connect.focus());
    await user.keyboard("{Enter}");
    await screen.findByRole("dialog", { name: "Confirm it's you" });
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect Google" })).toHaveFocus();
  });

  it("says beside the row why a connect couldn't start", async () => {
    beginFlow.mockRejectedValue(new api.ApiError("Google sign-in isn't set up here.", 404, "oidc_not_configured"));
    account({ password: true, providers: { google: NOT_CONNECTED } });
    render(<SignInSettings />);

    await userEvent.click(await screen.findByRole("button", { name: "Connect Google" }));
    expect(await within(rowOf("Google")).findByRole("alert")).toHaveTextContent("Google sign-in isn't set up here.");
  });

  it("connects a second provider to an account without a password once it confirms it's you", async () => {
    beginFlow.mockRejectedValueOnce(new api.ApiError("Confirm it's you.", 403, "reauth_required"));
    account({ password: false, providers: { google: { connected: true, email: "a@gmail.example" }, github: NOT_CONNECTED } });
    render(<SignInSettings />);

    await userEvent.click(await within(await waitFor(() => rowOf("GitHub"))).findByRole("button", { name: "Connect GitHub" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Connecting GitHub needs you to confirm it's you.");
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    const viaGoogle = await within(dialog).findByRole("button", { name: "Continue with Google" });
    await waitFor(() => expect(viaGoogle).toHaveFocus());
    expect(viaGoogle.querySelector("svg path[fill='#4285F4']")).not.toBeNull();
    await userEvent.click(viaGoogle);
    expect(beginFlow).toHaveBeenLastCalledWith("google", { purpose: "reverify", returnTo: "/settings/security" });
  });

  it("shows who it is connected as, and disconnects after a confirm", async () => {
    account({ password: true, providers: { oidc: { connected: true, email: "a@idp.example" } } });
    render(<SignInSettings />);

    expect(await screen.findByText("Connected as a@idp.example")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Disconnect Single sign-on" }));
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Disconnect" }));
    expect(unlink).toHaveBeenCalledWith("oidc");
    expect(toast.success).toHaveBeenCalledWith("Single sign-on disconnected", "You no longer sign in with single sign-on.");
  });

  it("says a disconnect may have gone through when this browser signed out before the answer, never that it couldn't", async () => {
    unlink.mockRejectedValueOnce(new api.LeftMeanwhile("This browser signed out before Sarati answered", "Sign in to check."));
    account({ password: true, providers: { github: { connected: true, email: "a@users.example" } } });
    render(<SignInSettings />);
    await userEvent.click(await screen.findByRole("button", { name: "Disconnect GitHub" }));
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This browser signed out before Sarati answered", "This may have gone through. Sign in to check."),
    );
  });

  it("asks a stale session to confirm it's you, then disconnects", async () => {
    unlink.mockRejectedValueOnce(new api.ApiError("Confirm it's you.", 403, "reauth_required"));
    account({ password: true, providers: { github: { connected: true, email: "a@users.example" } } });
    render(<SignInSettings />);

    await userEvent.click(await screen.findByRole("button", { name: "Disconnect GitHub" }));
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Disconnect" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirm it's you" });
    await userEvent.type(within(dialog).getByLabelText("Password"), "correct horse battery");
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(unlink).toHaveBeenCalledTimes(2));
    expect(reverifyPassword).toHaveBeenCalledWith("correct horse battery");
  });

  it.each([
    [
      { password: false, providers: { github: { connected: true, email: "a@users.example" }, google: NOT_CONNECTED } },
      true,
      "It's your only way in, so connect another one before disconnecting it.",
    ],
    [
      { password: true, providers: { oidc: { connected: true, email: "a@idp.example" } } },
      false,
      "Password sign-in is off on this instance, so it's your only way in.",
    ],
  ])("will not disconnect the only way in, and says why to whoever reaches its button", async (signIn, passwordsOn, reason) => {
    account(signIn, { passwordsOn });
    render(<SignInSettings />);

    expect(await screen.findByText(reason)).toBeInTheDocument();
    const kept = screen.getByRole("button", { name: /^Disconnect / });
    expect(kept).toHaveAttribute("aria-disabled", "true");
    expect(kept).toHaveAccessibleDescription(reason);
    await userEvent.tab();
    expect(kept).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await userEvent.click(kept);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(unlink).not.toHaveBeenCalled();
  });

  it("lets either of two connected providers go while the other remains", async () => {
    account({
      password: false,
      providers: { google: { connected: true, email: "a@gmail.example" }, github: { connected: true, email: "a@users.example" } },
    });
    render(<SignInSettings />);

    await screen.findByText("Connected as a@gmail.example");
    for (const button of screen.getAllByRole("button", { name: /^Disconnect / })) {
      expect(button).not.toHaveAttribute("aria-disabled");
      expect(button).not.toHaveAccessibleDescription();
    }
  });

  it("offers to connect the provider a sign-in could not make an account for, until it is dismissed", async () => {
    window.sessionStorage.setItem("sarati:connect-offer", "google");
    account({ password: true, providers: { google: NOT_CONNECTED } });
    render(<SignInSettings />);

    const banner = await screen.findByRole("region", { name: "Connect Google" });
    expect(banner).toHaveTextContent("Connect Google below to sign in with it next time.");
    await userEvent.click(within(banner).getByRole("button", { name: "Not now" }));
    expect(screen.queryByRole("region", { name: "Connect Google" })).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem("sarati:connect-offer")).toBeNull();
  });

  it("shows no offer for a provider that is already connected", async () => {
    window.sessionStorage.setItem("sarati:connect-offer", "github");
    account({ password: true, providers: { github: { connected: true, email: "a@users.example" } } });
    render(<SignInSettings />);

    await screen.findByText("Connected as a@users.example");
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
  });

  it("says in its own row that it couldn't load, with a retry, instead of hiding the rows", async () => {
    account({ password: true, providers: { oidc: NOT_CONNECTED } });
    authMe.mockRejectedValueOnce(new api.ApiError("Service Unavailable", 503));
    render(<SignInSettings />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load your sign-in methods");
    expect(screen.getByText("Sign-in methods")).toBeInTheDocument();
    expect(screen.queryByText("Service Unavailable")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Connect Single sign-on" })).toBeInTheDocument();
  });

  it("holds its Retry, reading Retrying…, while it loads again, keeps focus there when that fails, and hands it to the rows once they load", async () => {
    account({ password: true, providers: { oidc: NOT_CONNECTED } });
    authMe.mockRejectedValueOnce(new api.ApiError("Service Unavailable", 503));
    const user = userEvent.setup();
    render(<SignInSettings />);

    const failing = Promise.withResolvers<Awaited<ReturnType<typeof api.authMe>>>();
    authMe.mockReturnValueOnce(failing.promise);
    const failed = await screen.findByRole("alert");
    screen.getByRole("button", { name: "Retry" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Retrying…" })).toHaveFocus();
    expect(screen.getByText("Couldn't load your sign-in methods")).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading how you sign in" })).not.toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(authMe).toHaveBeenCalledTimes(2);

    await act(async () => failing.reject(new api.ApiError("Service Unavailable", 503)));
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load your sign-in methods");
    expect(screen.getByRole("alert")).not.toBe(failed);

    await user.keyboard("{Enter}");
    const connect = await screen.findByRole("button", { name: "Connect Single sign-on" });
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
    expect(document.activeElement).toContainElement(connect);
    await user.keyboard("{Enter}");
    expect(beginFlow).not.toHaveBeenCalled();
    await user.tab();
    expect(connect).toHaveFocus();
  });
});
