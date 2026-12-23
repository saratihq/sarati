import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import JoinPage from "@/app/join/[token]/page";
import { termsLine, visibleText } from "@/components/SignInTerms.testing";
import { draftKeyOf, saveDraft, unsavedWorkflows } from "@/lib/drafts";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import * as flow from "@/lib/providerFlow";
import { useTitle } from "@/lib/useDocumentTitle";
import { useLocalAuthStatus } from "@/lib/useLocalAuthStatus";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  useParams: () => ({ token: "inv-1" }),
  useRouter: () => ({ push }),
}));
vi.mock("@/lib/useLocalAuthStatus", () => ({ useLocalAuthStatus: vi.fn() }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  previewOrgInvite: vi.fn(),
  memberThroughInvite: vi.fn(),
  acceptOrgInvite: vi.fn(),
  signOut: vi.fn(),
}));
vi.mock("@/lib/providerFlow", async (importOriginal) => ({
  ...(await importOriginal<typeof flow>()),
  beginProviderFlow: vi.fn(),
}));

const statusHook = vi.mocked(useLocalAuthStatus);
const beginFlow = vi.mocked(flow.beginProviderFlow);

function offer(
  enabled: boolean,
  providers: api.SignInProvider[],
  links: Partial<
    Pick<api.LocalAuthStatus, "terms_url" | "privacy_policy_url" | "open_signup" | "open_signup_narrowed" | "email_delivery">
  > = {},
) {
  statusHook.mockReturnValue({
    status: { enabled, awaiting_bootstrap: false, providers, email_delivery: false, password_reset: false, ...links },
    error: null,
    retry: vi.fn(),
  });
}

beforeEach(() => {
  vi.mocked(api.previewOrgInvite).mockResolvedValue({ org_id: "org-1", org_name: "Acme", role: "member" });
  vi.mocked(api.memberThroughInvite).mockResolvedValue(null);
  beginFlow.mockResolvedValue();
});

describe("JoinPage: an invitee with no session", () => {
  it("signs in through single sign-on carrying the invite, and comes back to it", async () => {
    offer(false, ["oidc"]);
    render(<JoinPage />);

    expect(await screen.findByRole("heading", { name: "Join Acme" })).toBeInTheDocument();
    expect(screen.getByText(/The invite is for the account at the email address it was sent to\./)).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Continue with single sign-on" }));
    expect(beginFlow).toHaveBeenCalledWith("oidc", { purpose: "sign_in", returnTo: "/join/inv-1", inviteToken: "inv-1" });
  });

  it("signs in through GitHub carrying the invite", async () => {
    offer(false, ["github"]);
    render(<JoinPage />);

    expect(await screen.findByText(/Continue with GitHub\. The invite is for/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Continue with GitHub" }));
    expect(beginFlow).toHaveBeenCalledWith("github", { purpose: "sign_in", returnTo: "/join/inv-1", inviteToken: "inv-1" });
  });

  it("offers single sign-on and the email form together when passwords are on too, and a way to sign in instead", async () => {
    offer(true, ["oidc"]);
    render(<JoinPage />);

    expect(await screen.findByLabelText("Password")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue with single sign-on" })).toHaveAttribute("data-variant", "secondary");
    expect(screen.getByRole("button", { name: "Create account & join" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login?redirect_url=%2Fjoin%2Finv-1");
  });

  it("offers only Google and GitHub on an instance open to sign-up that sends no mail, since anyone there can make an invite", async () => {
    offer(true, ["google", "github"], { open_signup: ["google", "github"], email_delivery: false });
    render(<JoinPage />);

    expect(await screen.findByText(/Continue with Google or GitHub\. The invite is for/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
  });

  it("keeps the email form on an instance open to sign-up that sends mail", async () => {
    offer(true, ["google"], { open_signup: ["password", "google"], email_delivery: true });
    render(<JoinPage />);

    expect(await screen.findByLabelText("Password")).toBeInTheDocument();
  });

  it("keeps the email form alone when single sign-on is off", async () => {
    offer(true, []);
    render(<JoinPage />);

    expect(await screen.findByLabelText("Password")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue with single sign-on" })).not.toBeInTheDocument();
  });
});

describe("JoinPage: back at the invite after signing out", () => {
  afterEach(() => window.history.replaceState(null, "", "/"));
  const note = () => screen.queryByText(/may still be signed in/);

  it("says the provider may still be signed in, as sign-in does, only once somebody has signed out of one here", async () => {
    offer(true, ["google"]);
    const { unmount } = render(<JoinPage />);
    await screen.findByText(/Already have an account/);
    expect(note()).toBeNull();
    unmount();

    window.history.replaceState(null, "", "/join/inv-1?signed_out=1");
    const again = render(<JoinPage />);
    expect(await screen.findByText("Signed out of Sarati — Google may still be signed in.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/login?redirect_url=%2Fjoin%2Finv-1");
    again.unmount();

    offer(true, []);
    render(<JoinPage />);
    await screen.findByText(/Already have an account/);
    expect(note()).toBeNull();
  });
});

describe("JoinPage: an invite link that no longer works", () => {
  beforeEach(() => {
    vi.mocked(api.previewOrgInvite).mockRejectedValue(new api.ApiError("Invite not found or expired", 404));
  });

  it("offers an account of their own only where sign-up isn't narrowed to some domains, as the page can't tell whose address it was", async () => {
    offer(true, ["google"], { open_signup: ["password", "google"], email_delivery: true });
    const { unmount } = render(<JoinPage />);
    expect(await screen.findByText("Invite not found or expired")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue without the invite" })).toHaveAttribute("data-variant", "ai");
    unmount();

    offer(true, ["google"], { open_signup: ["password", "google"], open_signup_narrowed: true, email_delivery: true });
    render(<JoinPage />);
    expect(await screen.findByText("Invite not found or expired")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue without the invite" })).toBeNull();
    expect(screen.getByRole("button", { name: "Go to dashboard" })).toBeInTheDocument();
  });
});

describe("JoinPage: a service that doesn't answer a signed-in person about the invite", () => {
  const SILENT = "The Sarati server didn't answer";

  beforeEach(() => writeLocalSession("a.b.c", new Date(Date.now() + 3_600_000).toISOString()));
  afterEach(() => clearLocalSession());

  it.each([
    ["doesn't answer", new Error("Can't reach the Sarati server."), "Can't reach your instance", SILENT, "Check your connection, then try again."],
    ["fails", new api.ApiError("API error 502", 502), "Something went wrong", "The Sarati server ran into a problem", "API error 502"],
    ["fails itself", new api.ApiError("Internal server error", 500), "Something went wrong", "The Sarati server ran into a problem", "Internal server error"],
    ["is limiting requests", new api.ApiError("Rate limit exceeded.", 429, undefined, {}, 42), "Too many attempts", "The Sarati server is limiting requests", "Try again in 42 seconds."],
  ])("doesn't call the invite dead when the service %s, says which it was, and asks again for it", async (_case, failed, title, subtitle, said) => {
    offer(true, []);
    vi.mocked(api.previewOrgInvite).mockRejectedValueOnce(failed);
    render(<JoinPage />);

    expect(await screen.findByRole("heading", { name: title })).toHaveFocus();
    expect(screen.getByText(subtitle)).toBeInTheDocument();
    await waitFor(() => expect(useTitle.getState().title).toContain(title));
    if (subtitle !== SILENT) expect(screen.queryByText(SILENT)).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(said);
    expect(screen.queryByText(/fresh link/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Join Acme?" })).toHaveFocus();
    await waitFor(() => expect(useTitle.getState().title).toContain("Join organization"));
  });

  it("asks again rather than calling the invite dead when it can't tell whether a spent one's reader is a member", async () => {
    offer(true, []);
    vi.mocked(api.previewOrgInvite).mockRejectedValue(new api.ApiError("Invite not found or expired", 404));
    vi.mocked(api.memberThroughInvite).mockRejectedValueOnce(new Error("Can't reach the Sarati server.")).mockResolvedValue({ org_id: "org-1", name: "Acme" });
    render(<JoinPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "You're already in Acme" })).toHaveFocus();
  });
});

describe("JoinPage: an invitee's sign-up form while the invite is asked about", () => {
  it.each([
    ["no answer", new Error("Can't reach the Sarati server.")],
    ["a failure", new api.ApiError("API error 502", 502)],
    ["a rate limit", new api.ApiError("Rate limit exceeded.", 429)],
  ])("appears once, only when the preview is settled, and stands on %s, without the invite's name", async (_what, failed) => {
    let settle: (reason: unknown) => void = () => undefined;
    offer(true, []);
    vi.mocked(api.previewOrgInvite).mockImplementationOnce(() => new Promise((_, reject) => (settle = reject)));
    render(<JoinPage />);
    expect(screen.getByText("Loading invitation...")).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).toBeNull();
    await act(async () => settle(failed));
    expect(screen.getByRole("heading", { name: "You've been invited" })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("Email"), "pat@example.com");
    expect(screen.getByLabelText("Email")).toHaveValue("pat@example.com");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(api.memberThroughInvite).not.toHaveBeenCalled();
  });
});

describe("JoinPage: the instance's terms and privacy policy", () => {
  const links = { terms_url: "https://example.com/terms", privacy_policy_url: "https://example.com/privacy" };

  for (const [enabled, providers] of [
    [true, []],
    [false, ["oidc"]],
  ] as const) {
    it(`an invitee making an account ${providers.length ? "through single sign-on" : "with a password"} sees both links, and none when unset`, async () => {
      offer(enabled, [...providers], links);
      const { unmount } = render(<JoinPage />);
      await screen.findByRole("heading", { name: "Join Acme" });
      expect(visibleText(termsLine())).toBe(
        "By continuing, you agree to the Terms of use and the Privacy policy.",
      );
      expect(screen.getByRole("link", { name: "Terms of use, opens in a new tab" })).toHaveAttribute("href", links.terms_url);
      unmount();

      offer(enabled, [...providers]);
      render(<JoinPage />);
      await screen.findByRole("heading", { name: "Join Acme" });
      expect(termsLine()).toBeNull();
    });
  }
});

describe("JoinPage: a signed-in account", () => {
  beforeEach(() => {
    offer(true, ["oidc"]);
    writeLocalSession("a.b.c", new Date(Date.now() + 3_600_000).toISOString());
  });

  afterEach(() => clearLocalSession());

  const realLocation = window.location;
  let loaded: string[];

  beforeEach(() => {
    loaded = [];
    // jsdom's `location.replace` refuses to navigate, so swap the whole object.
    const { origin, protocol, href, search } = realLocation;
    const replace = (path: string) => void loaded.push(path);
    Object.defineProperty(globalThis, "location", { configurable: true, value: { origin, protocol, href, search, replace } });
  });

  afterEach(() => Object.defineProperty(globalThis, "location", { configurable: true, value: realLocation }));

  it("says the invite is for another address without sending them for a fresh link", async () => {
    vi.mocked(api.acceptOrgInvite).mockRejectedValue(
      new api.ApiError(
        "This invite was sent to a different email address than a@example.com. Ask whoever invited you to invite that address, or sign in with the account the invite was sent to.",
        403,
        "invite_email_mismatch",
      ),
    );
    render(<JoinPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Join Acme" }));
    expect(await screen.findByText(/sent to a different email address than a@example.com/)).toBeInTheDocument();
    expect(screen.queryByText(/Ask whoever invited you for a fresh link/)).not.toBeInTheDocument();
  });

  describe("signed in as somebody the invite isn't for", () => {
    const refusedJoin = async (code = "invite_email_mismatch") => {
      vi.mocked(api.acceptOrgInvite).mockRejectedValue(new api.ApiError("This invite isn't for you.", 403, code));
      const user = userEvent.setup();
      render(<JoinPage />);
      await user.click(await screen.findByRole("button", { name: "Join Acme" }));
      return { user, leave: await screen.findByRole("button", { name: "Sign out" }) };
    };

    beforeEach(() => {
      vi.mocked(api.signOut).mockReset().mockResolvedValue();
      writeLocalSession(`h.${btoa(JSON.stringify({ sub: "u1" }))}.s`, new Date(Date.now() + 3_600_000).toISOString());
    });
    afterEach(() => localStorage.clear());

    it.each(["invite_email_mismatch", "invite_email_unverified"])("signs them out and comes back to the invite (%s)", async (code) => {
      const { user, leave } = await refusedJoin(code);
      expect(screen.getByRole("button", { name: "Go to dashboard" })).toBeInTheDocument();
      await user.click(leave);
      expect(vi.mocked(api.signOut).mock.calls).toEqual([["/join/inv-1"]]);
    });

    it("asks about their unsaved edits first, and stays signed in on a no", async () => {
      saveDraft("u1", draftKeyOf("u1", "wf_1", "tab"), { ir: { nodes: [] }, name: "Invoice sync", savedAt: "2026-12-22T09:00:00.000Z" });
      const { user, leave } = await refusedJoin();
      await user.click(leave);
      expect(screen.getByRole("dialog", { name: "Sign out?" })).toHaveTextContent("“Invoice sync” will be deleted");
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(api.signOut).not.toHaveBeenCalled();
      expect(unsavedWorkflows("u1")).toEqual(["Invoice sync"]);
      expect(leave).toHaveFocus();

      await user.click(leave);
      await user.click(screen.getByRole("button", { name: "Sign out and delete" }));
      expect(vi.mocked(api.signOut).mock.calls).toEqual([["/join/inv-1"]]);
      expect(unsavedWorkflows("u1")).toEqual([]);
    });

    it("is busy, the way to the dashboard closed, until the service has ended the session", async () => {
      vi.mocked(api.signOut).mockReturnValue(new Promise(() => undefined));
      const { user, leave } = await refusedJoin();
      await user.click(leave);
      expect(leave).toHaveTextContent("Signing out…");
      expect(leave).toHaveFocus();
      await user.click(leave);
      await user.click(screen.getByRole("button", { name: "Go to dashboard" }));
      expect(api.signOut).toHaveBeenCalledTimes(1);
      expect(push).not.toHaveBeenCalled();
    });

    it("offers no signing out for an invite that is spent, since nobody else can use it either", async () => {
      vi.mocked(api.acceptOrgInvite).mockRejectedValue(new api.ApiError("Invite not found or expired", 404));
      render(<JoinPage />);
      await userEvent.click(await screen.findByRole("button", { name: "Join Acme" }));
      await screen.findByText("Invite not found or expired");
      expect(screen.queryByRole("button", { name: /Sign out/ })).not.toBeInTheDocument();
    });
  });

  it("asks for a fresh link when the invite is spent", async () => {
    vi.mocked(api.acceptOrgInvite).mockRejectedValue(new api.ApiError("Invite not found or expired", 404));
    render(<JoinPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Join Acme" }));
    expect(await screen.findByText("Invite not found or expired")).toBeInTheDocument();
    expect(screen.getByText(/Ask whoever invited you for a fresh link/)).toBeInTheDocument();
  });

  it("sends a Join whose answer was lost again, though the invite it spent has no preview left, and lands in the workspace", async () => {
    vi.mocked(api.acceptOrgInvite)
      .mockImplementationOnce(async () => {
        vi.mocked(api.previewOrgInvite).mockRejectedValue(new api.ApiError("Invite not found or expired", 404));
        throw new Error("Can't reach the Sarati server.");
      })
      .mockRejectedValueOnce(new api.ApiError("API error 502", 502))
      .mockResolvedValueOnce({ org_id: "org-1", name: "Acme" });
    const user = userEvent.setup();
    render(<JoinPage />);

    await user.click(await screen.findByRole("button", { name: "Join Acme" }));
    expect(await screen.findByRole("heading", { name: "Can't reach your instance" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Something went wrong" })).toHaveFocus();
    expect(loaded).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(loaded).toEqual(["/"]));
    expect(api.getActiveOrgId()).toBe("org-1");
    expect(api.acceptOrgInvite).toHaveBeenCalledTimes(3);
    expect(api.previewOrgInvite).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/fresh link/)).toBeNull();
  });

  it("tells someone already in the workspace so, the invite spent or not, and opens it without accepting anything", async () => {
    vi.mocked(api.memberThroughInvite).mockResolvedValue({ org_id: "org-1", name: "Acme" });
    for (const spent of [false, true]) {
      if (spent) vi.mocked(api.previewOrgInvite).mockRejectedValue(new api.ApiError("Invite not found or expired", 404));
      api.setActiveOrgId(null);
      loaded = [];
      const { unmount } = render(<JoinPage />);
      expect(await screen.findByRole("heading", { name: "You're already in Acme" })).not.toHaveFocus();
      expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Open Acme"]);
      await userEvent.click(screen.getByRole("button", { name: "Open Acme" }));
      expect(loaded).toEqual(["/"]);
      expect(api.getActiveOrgId()).toBe("org-1");
      unmount();
    }
    expect(api.acceptOrgInvite).not.toHaveBeenCalled();
  });

  it("offers Join as before when it can't tell whether the reader of an open invite is a member", async () => {
    vi.mocked(api.memberThroughInvite).mockRejectedValue(new api.ApiError("API error 502", 502));
    render(<JoinPage />);
    expect(await screen.findByRole("button", { name: "Join Acme" })).toBeInTheDocument();
  });

  it("says a Join sent again was refused, and hands focus to it", async () => {
    vi.mocked(api.acceptOrgInvite)
      .mockRejectedValueOnce(new Error("Can't reach the Sarati server."))
      .mockRejectedValueOnce(new api.ApiError("Invite not found or expired", 404));
    render(<JoinPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Join Acme" }));
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "This invite can't be used" })).toHaveFocus();
  });

  it("hands focus to the card a retry brings, and to nothing when the page first opens", async () => {
    const { unmount } = render(<JoinPage />);
    expect(await screen.findByRole("heading", { name: "Join Acme?" })).not.toHaveFocus();
    unmount();

    const down = new Error("Can't reach the Sarati server.");
    vi.mocked(api.previewOrgInvite).mockRejectedValueOnce(down);
    vi.mocked(api.acceptOrgInvite).mockRejectedValueOnce(down).mockReturnValueOnce(new Promise(() => undefined));
    render(<JoinPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Join Acme?" })).toHaveFocus();
    await waitFor(() => expect(useTitle.getState().title).toContain("Join organization"));
    await userEvent.click(screen.getByRole("button", { name: "Join Acme" }));
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Join Acme?" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Joining..." })).toBeInTheDocument();
  });

  it("points an account an invite needs a confirmed email for to Confirm, carrying the invite, and offers no Confirm without email", async () => {
    const MAILED = "Confirm your email address to accept this invite: in Settings → Profile, choose Confirm.";
    const needs = (detail: string, mailOn: boolean) =>
      new api.ApiError(detail, 403, "invite_needs_confirmed_email", { detail, code: "invite_needs_confirmed_email", email_delivery: mailOn });
    vi.mocked(api.acceptOrgInvite).mockRejectedValueOnce(needs(MAILED, true));
    const { unmount } = render(<JoinPage />);

    await userEvent.click(await screen.findByRole("button", { name: "Join Acme" }));
    expect(await screen.findByRole("heading", { name: "Confirm your email first" })).toBeInTheDocument();
    expect(screen.getByText(MAILED)).toBeInTheDocument();
    expect(screen.queryByText(/Ask whoever invited you for a fresh link/)).not.toBeInTheDocument();
    const confirm = screen.getByRole("button", { name: "Confirm your email" });
    expect(confirm).toHaveAttribute("data-variant", "ai");
    expect(screen.getByRole("button", { name: "Not now" })).toHaveAttribute("data-variant", "ghost");
    await userEvent.click(confirm);
    expect(push).toHaveBeenCalledWith("/settings?confirm_email=1&invite=inv-1");
    unmount();

    const OFFLINE = "This account's email address isn't confirmed, and this Sarati can't send the code that confirms it, so it can't accept this invite. Ask whoever runs this Sarati for help.";
    vi.mocked(api.acceptOrgInvite).mockRejectedValueOnce(needs(OFFLINE, false));
    render(<JoinPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Join Acme" }));
    expect(await screen.findByText(OFFLINE)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm your email" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Go to dashboard" })).toBeInTheDocument();
  });

  it("keeps the keyboard on Join while it joins, busy rather than disabled, and hands focus to what refused it, read out", async () => {
    let refuse: (err: unknown) => void = () => undefined;
    vi.mocked(api.acceptOrgInvite).mockImplementationOnce(
      () => new Promise((_, reject) => (refuse = reject)),
    );
    const user = userEvent.setup();
    render(<JoinPage />);
    const join = await screen.findByRole("button", { name: "Join Acme" });
    join.focus();
    await user.keyboard("{Enter}");

    const busy = await screen.findByRole("button", { name: "Joining..." });
    expect(busy).toHaveFocus();
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(busy).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "Not now" })).toHaveAttribute("aria-disabled", "true");

    const detail = "Confirm your email address to accept this invite: in Settings → Profile, choose Confirm.";
    await act(async () =>
      refuse(
        new api.ApiError(detail, 403, "invite_needs_confirmed_email", {
          detail,
          code: "invite_needs_confirmed_email",
          email_delivery: true,
        }),
      ),
    );
    expect(await screen.findByRole("heading", { name: "Confirm your email first" })).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent(detail);
  });

  it("hands focus to the refusal of an invite that can't be used once Join is refused", async () => {
    vi.mocked(api.acceptOrgInvite).mockRejectedValueOnce(new api.ApiError("Invite not found or expired", 404));
    const user = userEvent.setup();
    render(<JoinPage />);
    (await screen.findByRole("button", { name: "Join Acme" })).focus();
    await user.keyboard("{Enter}");

    expect(await screen.findByRole("heading", { name: "This invite can't be used" })).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("Invite not found or expired");
  });
});
