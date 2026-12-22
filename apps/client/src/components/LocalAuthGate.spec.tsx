import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as api from "@/api/client";
import { DOCS_URL } from "@/components/HeaderLinks";
import LocalAuthGate, { type LocalAuthVariant } from "@/components/LocalAuthGate";
import { termsLine, visibleText } from "@/components/SignInTerms.testing";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { useLocalAuthStatus } from "@/lib/useLocalAuthStatus";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/useLocalAuthStatus", () => ({ useLocalAuthStatus: vi.fn() }));

const statusHook = vi.mocked(useLocalAuthStatus);

function offer(status: Partial<api.LocalAuthStatus>) {
  statusHook.mockReturnValue({
    status: { enabled: false, awaiting_bootstrap: false, providers: [], email_delivery: false, password_reset: false, ...status },
    error: null,
    retry: vi.fn(),
  });
}

/** The screen's primary actions: the brand-blue `ai` button is the hero action, and there is one. */
const primaries = () => document.querySelectorAll('[data-slot="button"][data-variant="ai"]');
const linkHrefs = () => screen.queryAllByRole("link").map((link) => link.getAttribute("href"));

afterEach(() => window.history.replaceState(null, "", "/"));

describe("LocalAuthGate: exactly one primary action on every screen", () => {
  const methods: { password: boolean; providers: api.SignInProvider[] }[] = [
    { password: true, providers: [] },
    { password: false, providers: ["oidc"] },
    { password: true, providers: ["oidc"] },
    { password: false, providers: ["github"] },
    { password: true, providers: ["google", "github", "oidc"] },
  ];
  const variants: LocalAuthVariant[] = ["signin", "signup", "reset"];

  for (const { password, providers } of methods) {
    for (const bootstrap of [false, true]) {
      for (const variant of variants) {
        const label = `password ${password ? "on" : "off"}, providers [${providers.join(", ")}], ${bootstrap ? "first run" : "after"}, ${variant}`;
        it(label, () => {
          offer({ enabled: password, providers, awaiting_bootstrap: bootstrap });
          render(<LocalAuthGate variant={variant} />);
          const notice = variant === "reset" || (variant === "signup" && !bootstrap && !providers.includes("oidc"));
          expect(primaries()).toHaveLength(notice ? 0 : 1);
          if (notice) expect(screen.getByRole("button", { name: "Back to sign in" })).toBeInTheDocument();
        });
      }
    }
  }

  it("neither method: names the variables to set, Google's, GitHub's and single sign-on's included", () => {
    offer({});
    render(<LocalAuthGate variant="signin" />);
    expect(screen.getByText(/AUTH_GOOGLE_CLIENT_ID and AUTH_GOOGLE_CLIENT_SECRET for Google/)).toBeInTheDocument();
    expect(screen.getByText(/AUTH_GITHUB_CLIENT_ID and AUTH_GITHUB_CLIENT_SECRET for GitHub/)).toBeInTheDocument();
    expect(screen.getByText(/OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET/)).toBeInTheDocument();
    expect(primaries()).toHaveLength(0);
  });

  it.each(variants)("%s: says it is checking while the instance has not answered, and offers nothing to act on yet", (variant) => {
    statusHook.mockReturnValue({ status: null, error: null, retry: vi.fn() });
    render(<LocalAuthGate variant={variant} />);
    expect(screen.getByText("Checking how this instance signs you in...")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it.each(variants)("%s: names the settings when the instance offers no way in", (variant) => {
    offer({});
    render(<LocalAuthGate variant={variant} />);
    expect(screen.getByRole("heading", { name: "No sign-in configured" })).toBeInTheDocument();
    expect(screen.getByText(/Set LOCAL_AUTH_ENABLED=true on the service/)).toBeInTheDocument();
  });
});

describe("LocalAuthGate: Google and GitHub", () => {
  it("shows only the providers the instance offers, in Google, GitHub order, above the form", () => {
    offer({ enabled: true, providers: ["google", "github"] });
    render(<LocalAuthGate variant="signin" />);
    expect(screen.getAllByRole("button", { name: /^Continue with / }).map((b) => b.textContent)).toEqual([
      "Continue with Google",
      "Continue with GitHub",
    ]);
    expect(screen.queryByRole("button", { name: "Continue with single sign-on" })).not.toBeInTheDocument();
  });

  it("keeps sign-up invite-only when only Google and GitHub are offered, since neither admits a stranger", () => {
    offer({ enabled: true, providers: ["google", "github"] });
    render(<LocalAuthGate variant="signup" />);
    expect(screen.getByRole("heading", { name: "This instance is invite-only" })).toBeInTheDocument();
    expect(
      screen.getByText("Ask an owner to invite you — they can send you a join link from their organization's page in Settings."),
    ).toBeInTheDocument();
  });

  it("lets the first account be made with Google, and says everyone after joins by invite", () => {
    offer({ providers: ["google"], awaiting_bootstrap: true });
    render(<LocalAuthGate variant="signin" />);
    expect(screen.getByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
    expect(screen.getByText(/the account you sign in with becomes this instance's owner/)).toBeInTheDocument();
    expect(screen.getByText(/Everyone after you joins through an invite link/)).toBeInTheDocument();
  });

  it("points a password reset at Google or GitHub when passwords are off", () => {
    offer({ providers: ["google", "github"] });
    render(<LocalAuthGate variant="reset" />);
    expect(screen.getByRole("heading", { name: "Reset it at Google or GitHub" })).toBeInTheDocument();
  });
});

describe("LocalAuthGate: an instance open to sign-up", () => {
  const doors = () => screen.getAllByRole("button", { name: /^Continue with / }).map((b) => b.textContent);
  /** The email form on the screen at once, as it is without Google or GitHub to lead it, the cursor in Email. */
  const formAtOnce = () => {
    expect(screen.getByLabelText("Email")).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Continue with email" })).toBeNull();
    expect(primaries()).toHaveLength(1);
    expect(primaries()[0]).toHaveTextContent("Create account");
  };

  it.each<{ open: api.SignInProvider[]; leading: string[] }>([
    { open: ["google", "github"], leading: ["Continue with Google", "Continue with GitHub"] },
    { open: ["google"], leading: ["Continue with Google"] },
    { open: ["github"], leading: ["Continue with GitHub"] },
  ])("leads sign-up with $open, and one press of Continue with email opens the form with the cursor in Email", async ({ open, leading }) => {
    const user = userEvent.setup();
    offer({ enabled: true, providers: ["google", "github"], open_signup: ["password", ...(open as api.OpenSignUpDoor[])] });
    render(<LocalAuthGate variant="signup" />);
    expect(screen.getByRole("heading", { name: "Create your account" })).toBeInTheDocument();
    expect(doors()).toEqual([...leading, "Continue with email"]);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login");
    for (const door of screen.getAllByRole("button", { name: /^Continue with / })) {
      expect(door).toHaveAttribute("data-variant", "secondary");
      expect(door).toHaveAttribute("data-size", "lg");
    }

    screen.getByRole("button", { name: "Continue with email" }).focus();
    await user.keyboard("{Enter}pat@example.com");

    expect(screen.getByLabelText("Email")).toHaveValue("pat@example.com");
    expect(doors()).toEqual(leading);
    expect(screen.getByLabelText("Name")).toHaveValue("");
    formAtOnce();
  });

  it.each<{ label: string; status: Partial<api.LocalAuthStatus> }>([
    { label: "no provider", status: { providers: [], open_signup: ["password"] } },
    { label: "a provider closed to strangers", status: { providers: ["google"], open_signup: ["password"] } },
    { label: "single sign-on alone", status: { providers: ["oidc"], open_signup: ["password"] } },
    {
      label: "the instance's first account",
      status: { providers: ["google", "github"], open_signup: ["password", "google", "github"], awaiting_bootstrap: true },
    },
  ])("shows the email form at once with $label", ({ status }) => {
    offer({ enabled: true, ...status });
    render(<LocalAuthGate variant="signup" />);
    formAtOnce();
  });

  it("gives the heading focus after a Try again where providers lead, then Email once the form is asked for", async () => {
    const user = userEvent.setup();
    statusHook.mockReturnValue({ status: null, error: new Error("Can't reach the Sarati server."), retry: vi.fn() });
    const { rerender } = render(<LocalAuthGate variant="signup" />);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    offer({ enabled: true, providers: ["google"], open_signup: ["password", "google"] });
    rerender(<LocalAuthGate variant="signup" />);
    expect(screen.getByRole("heading", { name: "Create your account" })).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "Continue with email" }));
    formAtOnce();
  });

  it("keeps the email form on show on sign-in, whatever is open to strangers", () => {
    offer({ enabled: true, providers: ["google", "github"], open_signup: ["password", "google", "github"] });
    render(<LocalAuthGate variant="signin" />);
    expect(screen.getByLabelText("Email")).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Continue with email" })).toBeNull();
  });

  it("offers sign-up through a provider alone where passwords can't confirm an address", () => {
    offer({ enabled: true, providers: ["github"], open_signup: ["github"] });
    render(<LocalAuthGate variant="signup" />);
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(primaries()).toHaveLength(1);
    expect(primaries()[0]).toHaveTextContent("Continue with GitHub");
  });

  it("points sign-in at sign-up, carrying where it was going, and keeps it invite-only where nothing is open", () => {
    window.history.replaceState(null, "", "/login?redirect_url=%2Fworkflows%2Fw1");
    offer({ enabled: true, providers: [], open_signup: ["password"] });
    render(<LocalAuthGate variant="signin" />);
    expect(screen.getByRole("link", { name: "Create an account" })).toHaveAttribute("href", "/signup?redirect_url=%2Fworkflows%2Fw1");
    expect(screen.queryByText(/Have an invite\?/)).toBeNull();
  });

  it("tells the first account that anyone may follow it", () => {
    offer({ enabled: true, awaiting_bootstrap: true, open_signup: ["password"] });
    render(<LocalAuthGate variant="signin" />);
    expect(screen.getByText(/After you, others can create an account here too/)).toBeInTheDocument();
  });
});

describe("LocalAuthGate: single sign-on", () => {
  it("offers single sign-on beside the password form, under an or, with the form's button the one primary", () => {
    offer({ enabled: true, providers: ["oidc"] });
    render(<LocalAuthGate variant="signin" />);

    const sso = screen.getByRole("button", { name: "Continue with single sign-on" });
    expect(sso).toHaveAttribute("data-variant", "secondary");
    expect(screen.getByRole("separator")).toHaveTextContent("or");
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(primaries()).toHaveLength(1);
    expect(primaries()[0]).toHaveTextContent("Sign in");
    expect(screen.queryByRole("button", { name: /instead/ })).not.toBeInTheDocument();
  });

  it("offers no password form when passwords are off", () => {
    offer({ providers: ["oidc"] });
    render(<LocalAuthGate variant="signin" />);
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByRole("separator")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue with single sign-on" })).toHaveAttribute("data-variant", "ai");
  });

  it("says the first sign-in becomes the owner, and that everyone after gets an account but no org", () => {
    offer({ providers: ["oidc"], awaiting_bootstrap: true });
    render(<LocalAuthGate variant="signin" />);
    expect(screen.getByText(/the account you sign in with becomes this instance's owner/)).toBeInTheDocument();
    expect(screen.getByText(/Joining an organization still takes an invite/)).toBeInTheDocument();
  });

  it("asks the service again when it could not be reached", async () => {
    const retry = vi.fn();
    statusHook.mockReturnValue({ status: null, error: new Error("Can't reach the Sarati server."), retry });
    render(<LocalAuthGate variant="signin" />);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("says honestly that signing out of Sarati leaves the identity provider signed in", () => {
    window.history.replaceState(null, "", "/login?signed_out=1");
    offer({ providers: ["oidc"] });
    render(<LocalAuthGate variant="signin" />);
    expect(screen.getByText("Signed out of Sarati — your identity provider may still be signed in.")).toBeInTheDocument();
  });

  it("points a password reset at the identity provider when passwords are off", () => {
    offer({ providers: ["oidc"] });
    render(<LocalAuthGate variant="reset" />);
    expect(screen.getByRole("heading", { name: "Reset it at your identity provider" })).toBeInTheDocument();
  });

  it("tells a password account on an instance that sends no mail that an owner resets it", () => {
    offer({ enabled: true });
    render(<LocalAuthGate variant="reset" />);
    expect(
      screen.getByText("Sarati can't email you a code here, so ask an owner of this Sarati to set a new password for you."),
    ).toBeInTheDocument();
  });

  it("asks for the address to email a reset code to where one can be sent, as the one primary action", () => {
    offer({ enabled: true, password_reset: true });
    render(<LocalAuthGate variant="reset" />);
    expect(screen.getByRole("heading", { name: "Reset your password" })).toBeInTheDocument();
    expect(screen.getByLabelText("Email")).toHaveFocus();
    expect(primaries()).toHaveLength(1);
    expect(primaries()[0]).toHaveTextContent("Send code");
    expect(screen.getByRole("link", { name: "Back to sign in" })).toHaveAttribute("href", "/login");
  });

  it("keeps the reset open to a browser still signed in, as for an address whose sign-in is paused, and sends it on from sign-in", () => {
    writeLocalSession("token", new Date(Date.now() + 3_600_000).toISOString());
    const { origin, protocol, href, search } = window.location;
    const load = vi.fn();
    vi.stubGlobal("location", { origin, protocol, href, search, replace: load });
    try {
      offer({ enabled: true, password_reset: true });
      const { unmount } = render(<LocalAuthGate variant="reset" />);
      expect(screen.getByRole("heading", { name: "Reset your password" })).toBeInTheDocument();
      expect(load).not.toHaveBeenCalled();
      unmount();

      render(<LocalAuthGate variant="signin" />);
      expect(load.mock.calls).toEqual([["/"]]);
    } finally {
      vi.unstubAllGlobals();
      clearLocalSession();
    }
  });

  it("offers Forgot password? beside the password only where a reset can be emailed", () => {
    offer({ enabled: true });
    const { unmount } = render(<LocalAuthGate variant="signin" />);
    expect(screen.queryByRole("link", { name: "Forgot password?" })).not.toBeInTheDocument();
    unmount();
    offer({ enabled: true, password_reset: true });
    render(<LocalAuthGate variant="signin" />);
    expect(screen.getByRole("link", { name: "Forgot password?" })).toHaveAttribute("href", "/forgot-password");
  });

  it("tabs from the email straight to the password, with Forgot password? after it", async () => {
    offer({ enabled: true, password_reset: true });
    render(<LocalAuthGate variant="signin" />);
    const user = userEvent.setup();
    expect(screen.getByLabelText("Email")).toHaveFocus();
    await user.tab();
    expect(screen.getByLabelText("Password")).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Show password" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("link", { name: "Forgot password?" })).toHaveFocus();
  });
});

describe("LocalAuthGate: the instance's terms and privacy policy", () => {
  const TERMS = "https://example.com/legal/terms";
  const PRIVACY = "https://example.com/legal/privacy";
  const surfaces: Array<{ label: string; variant: LocalAuthVariant; status: Partial<api.LocalAuthStatus> }> = [
    { label: "password sign-in", variant: "signin", status: { enabled: true } },
    { label: "single sign-on", variant: "signin", status: { providers: ["oidc"] } },
    { label: "first-run password account", variant: "signin", status: { enabled: true, awaiting_bootstrap: true } },
    { label: "first-run single sign-on", variant: "signin", status: { providers: ["oidc"], awaiting_bootstrap: true } },
    { label: "single sign-on sign-up", variant: "signup", status: { providers: ["oidc"] } },
  ];

  for (const { label, variant, status } of surfaces) {
    it(`${label}: one line under the primary action, each link opening in a new tab`, () => {
      offer({ ...status, terms_url: TERMS, privacy_policy_url: PRIVACY });
      render(<LocalAuthGate variant={variant} />);

      const p = termsLine();
      expect(visibleText(p)).toBe(
        "By continuing, you agree to the Terms of use and the Privacy policy.",
      );
      expect(primaries()[0]!.compareDocumentPosition(p!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      for (const [name, href] of [
        ["Terms of use", TERMS],
        ["Privacy policy", PRIVACY],
      ]) {
        const link = screen.getByRole("link", { name: `${name}, opens in a new tab` });
        expect(link).toHaveAttribute("href", href);
        expect(link).toHaveAttribute("target", "_blank");
        expect(link).toHaveAttribute("rel", "noreferrer noopener");
      }
    });

    it(`${label}: nothing when the instance links neither`, () => {
      offer(status);
      render(<LocalAuthGate variant={variant} />);
      expect(termsLine()).toBeNull();
      expect(linkHrefs()).toEqual([DOCS_URL]);
    });
  }

  it("links only the terms when only the terms are set", () => {
    offer({ enabled: true, terms_url: TERMS });
    render(<LocalAuthGate variant="signin" />);
    expect(visibleText(termsLine())).toBe("By continuing, you agree to the Terms of use.");
    expect(linkHrefs()).toEqual([TERMS, DOCS_URL]);
  });

  it("links only the privacy policy when only it is set", () => {
    offer({ providers: ["oidc"], privacy_policy_url: PRIVACY });
    render(<LocalAuthGate variant="signin" />);
    expect(visibleText(termsLine())).toBe("By continuing, you agree to the Privacy policy.");
    expect(screen.getByRole("link", { name: "Privacy policy, opens in a new tab" })).toHaveAttribute("href", PRIVACY);
    expect(linkHrefs()).toEqual([PRIVACY, DOCS_URL]);
  });

  it("is reachable from the keyboard, after the primary action", async () => {
    offer({ providers: ["oidc"], terms_url: TERMS, privacy_policy_url: PRIVACY });
    render(<LocalAuthGate variant="signin" />);
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Continue with single sign-on" })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole("link", { name: "Terms of use, opens in a new tab" })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole("link", { name: "Privacy policy, opens in a new tab" })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole("link", { name: "Docs, opens in a new tab" })).toHaveFocus();
  });
});

describe("LocalAuthGate: the documentation", () => {
  for (const variant of ["signin", "signup"] as const) {
    it(`${variant}: links the docs in a new tab`, () => {
      offer({ enabled: true, open_signup: ["password"] });
      render(<LocalAuthGate variant={variant} />);
      const docs = screen.getByRole("link", { name: "Docs, opens in a new tab" });
      expect(docs).toHaveAttribute("href", DOCS_URL);
      expect(docs).toHaveAttribute("target", "_blank");
      expect(docs).toHaveAttribute("rel", "noreferrer noopener");
    });
  }
});
