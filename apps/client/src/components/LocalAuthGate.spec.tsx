import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as api from "@/api/client";
import LocalAuthGate, { type LocalAuthVariant } from "@/components/LocalAuthGate";
import { termsLine, visibleText } from "@/components/SignInTerms.testing";
import { useLocalAuthStatus } from "@/lib/useLocalAuthStatus";

const router = { replace: vi.fn(), push: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/lib/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config")>()),
  clerkEnabled: false,
}));
vi.mock("@/lib/useLocalAuthStatus", () => ({ useLocalAuthStatus: vi.fn() }));

const statusHook = vi.mocked(useLocalAuthStatus);

function offer(status: Partial<api.LocalAuthStatus>) {
  statusHook.mockReturnValue({
    status: { enabled: false, awaiting_bootstrap: false, oidc: false, email_delivery: false, ...status },
    error: null,
  });
}

/** The screen's primary actions: the brand-blue `ai` button is the hero action, and there is one. */
const primaries = () => document.querySelectorAll('[data-slot="button"][data-variant="ai"]');

beforeEach(() => router.replace.mockReset());
afterEach(() => window.history.replaceState(null, "", "/"));

describe("LocalAuthGate: exactly one primary action on every screen", () => {
  const methods = [
    { password: true, sso: false },
    { password: false, sso: true },
    { password: true, sso: true },
  ];
  const variants: LocalAuthVariant[] = ["signin", "signup", "reset"];

  for (const { password, sso } of methods) {
    for (const bootstrap of [false, true]) {
      for (const variant of variants) {
        const label = `password ${password ? "on" : "off"}, sso ${sso ? "on" : "off"}, ${bootstrap ? "first run" : "after"}, ${variant}`;
        it(label, () => {
          offer({ enabled: password, oidc: sso, awaiting_bootstrap: bootstrap });
          render(<LocalAuthGate variant={variant}>clerk</LocalAuthGate>);
          const notice = variant === "reset" || (variant === "signup" && !bootstrap && !sso);
          expect(primaries()).toHaveLength(notice ? 0 : 1);
          if (notice) expect(screen.getByRole("button", { name: "Back to sign in" })).toBeInTheDocument();
        });
      }
    }
  }

  it("neither method: names the variables to set, single sign-on's included", () => {
    offer({});
    render(<LocalAuthGate variant="signin">clerk</LocalAuthGate>);
    expect(screen.getByText(/OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET/)).toBeInTheDocument();
    expect(primaries()).toHaveLength(0);
  });
});

describe("LocalAuthGate: single sign-on", () => {
  it("leads with single sign-on, and swaps to the password form and back", async () => {
    offer({ enabled: true, oidc: true });
    render(<LocalAuthGate variant="signin">clerk</LocalAuthGate>);

    expect(screen.getByRole("button", { name: "Continue with single sign-on" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Use email and password instead" }));
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue with single sign-on" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Use single sign-on instead" }));
    expect(screen.getByRole("button", { name: "Continue with single sign-on" })).toBeInTheDocument();
  });

  it("opens on the password form when sent there to sign in with a password", () => {
    window.history.replaceState(null, "", "/login?method=password");
    offer({ enabled: true, oidc: true });
    render(<LocalAuthGate variant="signin">clerk</LocalAuthGate>);
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
  });

  it("honours a client-side arrival, whose address lands only after the first render", () => {
    statusHook.mockReturnValue({ status: null, error: null });
    const { rerender } = render(<LocalAuthGate variant="signin">clerk</LocalAuthGate>);
    window.history.replaceState(null, "", "/login?method=password");
    offer({ enabled: true, oidc: true });
    rerender(<LocalAuthGate variant="signin">clerk</LocalAuthGate>);
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
  });

  it("offers no password form when passwords are off, whatever the address says", () => {
    window.history.replaceState(null, "", "/login?method=password");
    offer({ oidc: true });
    render(<LocalAuthGate variant="signin">clerk</LocalAuthGate>);
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /email and password/ })).not.toBeInTheDocument();
  });

  it("says the first sign-in becomes the owner, and that everyone after gets an account but no org", () => {
    offer({ oidc: true, awaiting_bootstrap: true });
    render(<LocalAuthGate variant="signin">clerk</LocalAuthGate>);
    expect(screen.getByText(/the account you sign in with becomes this instance's owner/)).toBeInTheDocument();
    expect(screen.getByText(/Joining an organization still takes an invite/)).toBeInTheDocument();
  });

  it("says honestly that signing out of Sarati leaves the identity provider signed in", () => {
    window.history.replaceState(null, "", "/login?signed_out=1");
    offer({ oidc: true });
    render(<LocalAuthGate variant="signin">clerk</LocalAuthGate>);
    expect(screen.getByText("Signed out of Sarati — your identity provider may still be signed in.")).toBeInTheDocument();
  });

  it("points a password reset at the identity provider when passwords are off", () => {
    offer({ oidc: true });
    render(<LocalAuthGate variant="reset">clerk</LocalAuthGate>);
    expect(screen.getByRole("heading", { name: "Reset it at your identity provider" })).toBeInTheDocument();
  });

  it("tells a password account that an owner resets it, since no reset link is emailed yet", () => {
    offer({ enabled: true });
    render(<LocalAuthGate variant="reset">clerk</LocalAuthGate>);
    expect(
      screen.getByText(
        "Sarati can't email you a reset link yet, so an owner of this instance has to set a new password for you.",
      ),
    ).toBeInTheDocument();
  });
});

describe("LocalAuthGate: the instance's terms and privacy policy", () => {
  const TERMS = "https://example.com/legal/terms";
  const PRIVACY = "https://example.com/legal/privacy";
  const surfaces: Array<{ label: string; variant: LocalAuthVariant; status: Partial<api.LocalAuthStatus> }> = [
    { label: "password sign-in", variant: "signin", status: { enabled: true } },
    { label: "single sign-on", variant: "signin", status: { oidc: true } },
    { label: "first-run password account", variant: "signin", status: { enabled: true, awaiting_bootstrap: true } },
    { label: "first-run single sign-on", variant: "signin", status: { oidc: true, awaiting_bootstrap: true } },
    { label: "single sign-on sign-up", variant: "signup", status: { oidc: true } },
  ];

  for (const { label, variant, status } of surfaces) {
    it(`${label}: one line under the primary action, each link opening in a new tab`, () => {
      offer({ ...status, terms_url: TERMS, privacy_policy_url: PRIVACY });
      render(<LocalAuthGate variant={variant}>clerk</LocalAuthGate>);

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
      render(<LocalAuthGate variant={variant}>clerk</LocalAuthGate>);
      expect(termsLine()).toBeNull();
      expect(screen.queryAllByRole("link")).toHaveLength(0);
    });
  }

  it("links only the terms when only the terms are set", () => {
    offer({ enabled: true, terms_url: TERMS });
    render(<LocalAuthGate variant="signin">clerk</LocalAuthGate>);
    expect(visibleText(termsLine())).toBe("By continuing, you agree to the Terms of use.");
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("links only the privacy policy when only it is set", () => {
    offer({ oidc: true, privacy_policy_url: PRIVACY });
    render(<LocalAuthGate variant="signin">clerk</LocalAuthGate>);
    expect(visibleText(termsLine())).toBe("By continuing, you agree to the Privacy policy.");
    expect(screen.getByRole("link", { name: "Privacy policy, opens in a new tab" })).toHaveAttribute("href", PRIVACY);
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("is reachable from the keyboard, after the primary action", async () => {
    offer({ oidc: true, terms_url: TERMS, privacy_policy_url: PRIVACY });
    render(<LocalAuthGate variant="signin">clerk</LocalAuthGate>);
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Continue with single sign-on" })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole("link", { name: "Terms of use, opens in a new tab" })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole("link", { name: "Privacy policy, opens in a new tab" })).toHaveFocus();
  });
});
