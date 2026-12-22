import { StrictMode } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as session from "@/api/session";
import { columnWidth, fakeTurnstile } from "@/components/BotCheck.fake";
import { DOCS_URL } from "@/components/HeaderLinks";
import ProviderCallback from "@/components/ProviderCallback";
import * as flow from "@/lib/providerFlow";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { toast } from "@/lib/toast";

const router = { replace: vi.fn(), push: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  completeProviderSignIn: vi.fn(),
  completeProviderLink: vi.fn(),
  completeProviderReverify: vi.fn(),
  abandonProviderSignIn: vi.fn(),
  getLocalAuthStatus: vi.fn(),
  completeSecondFactor: vi.fn(),
}));
vi.mock("@/api/session", async (importOriginal) => ({
  ...(await importOriginal<typeof session>()),
  resumeSession: vi.fn(),
}));
vi.mock("@/lib/providerFlow", async (importOriginal) => ({
  ...(await importOriginal<typeof flow>()),
  beginProviderFlow: vi.fn(),
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const completeSignIn = vi.mocked(api.completeProviderSignIn);
const completeLink = vi.mocked(api.completeProviderLink);
const completeReverify = vi.mocked(api.completeProviderReverify);
const getLocalAuthStatus = vi.mocked(api.getLocalAuthStatus);
const abandon = vi.mocked(api.abandonProviderSignIn);
const resumeSession = vi.mocked(session.resumeSession);
const beginFlow = vi.mocked(flow.beginProviderFlow);

let CALLBACK = "/auth/oidc/callback";
const realLocation = window.location;
let navigatedTo: string[];
let replaceState: ReturnType<typeof vi.spyOn>;

const GRANT: api.LocalSessionGrant = {
  token: "t",
  expires_at: new Date(Date.now() + 600_000).toISOString(),
  session_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  user: { id: "u1", email: "a@example.com", name: "A" },
};

/** The provider sent this tab back with `query`; `pending` is what the tab remembered, if anything. */
function arrive(query: string, pending?: flow.PendingFlow) {
  if (pending) flow.writePending(pending);
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: {
      origin: realLocation.origin,
      protocol: realLocation.protocol,
      pathname: CALLBACK,
      search: query,
      href: `${realLocation.origin}${CALLBACK}${query}`,
      assign: (url: string) => void navigatedTo.push(url),
    },
  });
}

const signIn = (over: Partial<flow.PendingFlow> = {}): flow.PendingFlow => ({
  provider: "oidc",
  binding: "bind-1",
  purpose: "sign_in",
  return_to: "/workflows/w1",
  state: "st-1",
  ...over,
});

beforeEach(() => {
  navigatedTo = [];
  replaceState = vi.spyOn(window.history, "replaceState").mockImplementation(() => {});
  router.replace.mockReset();
  completeSignIn.mockResolvedValue(GRANT);
  completeLink.mockResolvedValue({ connected: true, email: "a@idp.example" });
  completeReverify.mockResolvedValue();
  getLocalAuthStatus.mockResolvedValue({ enabled: false, awaiting_bootstrap: false, providers: ["oidc"], email_delivery: false, password_reset: false });
  beginFlow.mockResolvedValue();
  abandon.mockReset().mockResolvedValue();
  resumeSession.mockReset().mockResolvedValue("none");
  api.setActiveOrgId(null);
});

afterEach(() => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: realLocation });
  CALLBACK = "/auth/oidc/callback";
  window.sessionStorage.clear();
});

/** The tab reloads the callback page: its address no longer carries the provider's answer. */
function reload() {
  cleanup();
  arrive("");
}

/** This browser's refresh cookie names the live session `sid`, which a sign-in's answer set though its body never arrived. */
function holding(sid: string): Promise<session.Resumed> {
  const claims = btoa(JSON.stringify({ sub: "u1", sid })).replace(/=+$/, "");
  writeLocalSession(`h.${claims}.s`, new Date(Date.now() + 3_600_000).toISOString());
  return Promise.resolve("held");
}

/** The answer this tab keeps for a give-up still owed, if any. */
const keptAnswer = (): unknown => JSON.parse(window.sessionStorage.getItem("sarati:provider-callback") ?? "null")?.answer;

describe("ProviderCallback: finishing the flow this tab started", () => {
  it("shows a loader, strips the code from the address bar, and lands where the flow was headed", async () => {
    arrive("?code=c-1&state=st-1&iss=http%3A%2F%2Fidp.example", signIn());
    render(<ProviderCallback provider="oidc" />);

    expect(screen.getByText("Finishing sign-in...")).toBeInTheDocument();
    expect(replaceState).toHaveBeenCalledWith(null, "", CALLBACK);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/workflows/w1"));
    expect(completeSignIn).toHaveBeenCalledWith("oidc", {
      code: "c-1",
      state: "st-1",
      binding: "bind-1",
      iss: "http://idp.example",
    });
  });

  it("re-checks where to land, so a planted return_to cannot leave the origin", async () => {
    arrive("?code=c-1&state=st-1", signIn({ return_to: "/\\evil.example" }));
    render(<ProviderCallback provider="oidc" />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/"));
  });

  it("enters the org an invite just joined with a full reload", async () => {
    completeSignIn.mockResolvedValue({ ...GRANT, joined_org_id: "org-9" });
    arrive("?code=c-1&state=st-1", signIn({ return_to: "/join/inv-1", invite_token: "inv-1" }));
    render(<ProviderCallback provider="oidc" />);

    await waitFor(() => expect(navigatedTo).toEqual(["/"]));
    expect(api.getActiveOrgId()).toBe("org-9");
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("sends the single-use code once, even when StrictMode mounts twice", async () => {
    arrive("?code=c-1&state=st-1", signIn());
    render(
      <StrictMode>
        <ProviderCallback provider="oidc" />
      </StrictMode>,
    );
    await waitFor(() => expect(router.replace).toHaveBeenCalled());
    expect(completeSignIn).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("heading")).not.toBeInTheDocument();
  });

  it("finishes a connect flow on the link route, never as a sign-in", async () => {
    arrive("?code=c-1&state=st-1", signIn({ purpose: "link", return_to: "/settings/security" }));
    render(<ProviderCallback provider="oidc" />);

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/settings/security"));
    expect(completeLink).toHaveBeenCalledWith("oidc", { code: "c-1", state: "st-1", binding: "bind-1" });
    expect(completeSignIn).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith(
      "Single sign-on connected",
      "You can now sign in with single sign-on as a@idp.example.",
    );
  });

  it("finishes confirming it's you on the reverify route and goes back to what was waiting on it", async () => {
    arrive("?code=c-1&state=st-1", signIn({ purpose: "reverify", return_to: "/settings/security?delete=1" }));
    render(<ProviderCallback provider="oidc" />);

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/settings/security?delete=1"));
    expect(completeReverify).toHaveBeenCalledWith("oidc", { code: "c-1", state: "st-1", binding: "bind-1" });
    expect(completeSignIn).not.toHaveBeenCalled();
    expect(completeLink).not.toHaveBeenCalled();
  });

  it.each([
    ["oidc_identity_mismatch", /someone other than the account connected to Sarati/],
    ["oidc_reauthentication_required", /refused/],
    ["oidc_state_invalid", /expired, was already used/],
  ])("sends a failed confirmation (%s) back to the Settings page it started on, never to a sign-in", async (code, body) => {
    completeReverify.mockRejectedValue(new api.ApiError("refused", 403, code));
    arrive("?code=c-1&state=st-1", signIn({ purpose: "reverify", return_to: "/settings/keys" }));
    render(<ProviderCallback provider="oidc" />);

    expect(await screen.findByRole("heading", { name: "Couldn't confirm it's you" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(body);
    await userEvent.click(screen.getByRole("button", { name: "Back to Settings" }));
    expect(router.replace).toHaveBeenCalledWith("/settings/keys");
    expect(beginFlow).not.toHaveBeenCalled();
  });

  it.each([
    ["/settings/security?delete=1", "/settings/security"],
    ["/settings?delete=1", "/settings/security"],
    ["/settings", "/settings/security"],
    ["https://elsewhere.example/settings/keys", "/settings/security"],
  ])("goes back from a failed confirmation that started at %s to %s, never resuming what it was for", async (returnTo, back) => {
    completeReverify.mockRejectedValue(new api.ApiError("refused", 403, "oidc_identity_mismatch"));
    arrive("?code=c-1&state=st-1", signIn({ purpose: "reverify", return_to: returnTo }));
    render(<ProviderCallback provider="oidc" />);

    await userEvent.click(await screen.findByRole("button", { name: "Back to Settings" }));
    expect(router.replace).toHaveBeenCalledWith(back);
  });
});

describe("ProviderCallback: confirming it's you for something outside Settings", () => {
  const BACK = { back_to: "/workflows/w1?connect-agent-back=1", back_label: "Back to Connect an agent" };
  const away = (over: Partial<flow.PendingFlow> = {}) =>
    signIn({ purpose: "reverify", return_to: "/workflows/w1?connect-agent=1", ...BACK, ...over });

  it("goes back to what was waiting, never saying to carry on in Settings", async () => {
    arrive("?code=c-1&state=st-1", away());
    render(<ProviderCallback provider="oidc" />);

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/workflows/w1?connect-agent=1"));
    expect(toast.success).toHaveBeenCalledWith("Confirmed it's you", undefined);
  });

  it("still says to carry on in Settings for one begun there", async () => {
    arrive("?code=c-1&state=st-1", signIn({ purpose: "reverify", return_to: "/settings/keys?create=1" }));
    render(<ProviderCallback provider="oidc" />);

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/settings/keys?create=1"));
    expect(toast.success).toHaveBeenCalledWith("Confirmed it's you", "You can carry on in Settings.");
  });

  it("sends a failed confirmation back where it began, by its own name", async () => {
    completeReverify.mockRejectedValue(new api.ApiError("refused", 403, "oidc_identity_mismatch"));
    arrive("?code=c-1&state=st-1", away());
    render(<ProviderCallback provider="oidc" />);

    expect(await screen.findByRole("heading", { name: "Couldn't confirm it's you" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Back to Connect an agent" }));
    expect(router.replace).toHaveBeenCalledWith("/workflows/w1?connect-agent-back=1");
  });

  it("goes back to this Sarati only, whatever the way back says", async () => {
    completeReverify.mockRejectedValue(new api.ApiError("refused", 403, "oidc_identity_mismatch"));
    arrive("?code=c-1&state=st-1", away({ back_to: "https://elsewhere.example/phish" }));
    render(<ProviderCallback provider="oidc" />);

    await userEvent.click(await screen.findByRole("button", { name: "Back to Connect an agent" }));
    expect(router.replace).toHaveBeenCalledWith("/");
  });

  it("says one the service was still answering was interrupted, and goes back where it began", async () => {
    CALLBACK = "/auth/github/callback";
    completeReverify.mockReturnValue(new Promise<never>(() => {}));
    arrive("?code=c-1&state=st-1", away({ provider: "github" }));
    render(<ProviderCallback provider="github" />);

    reload();
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "Confirming it's you was interrupted" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("The page reloaded before Sarati answered. Go back and try again.");
    await userEvent.click(screen.getByRole("button", { name: "Back to Connect an agent" }));
    expect(router.replace).toHaveBeenCalledWith("/workflows/w1?connect-agent-back=1");
    expect(completeReverify).toHaveBeenCalledTimes(1);
  });
});

describe("ProviderCallback: a flow this tab did not start", () => {
  it.each([
    ["nothing remembered", undefined],
    ["another flow's state", signIn({ state: "st-other" })],
    ["a flow that never got its state", signIn({ state: undefined })],
  ])("sends nothing for %s", async (_label, pending) => {
    arrive("?code=c-1&state=st-1", pending);
    render(<ProviderCallback provider="oidc" />);

    expect(await screen.findByRole("heading", { name: "This sign-in didn't start in this tab" })).toBeInTheDocument();
    expect(completeSignIn).not.toHaveBeenCalled();
    expect(completeLink).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Back to sign in" })).toBeInTheDocument();
  });

  it("forgets the remembered flow, so reloading the callback cannot replay it", async () => {
    arrive("?code=c-1&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);
    await waitFor(() => expect(router.replace).toHaveBeenCalled());
    expect(flow.takePending()).toBeNull();
  });
});

describe("ProviderCallback: the provider sent an error", () => {
  it("chooses the copy by the error code alone and never renders error_description", async () => {
    arrive("?error=access_denied&error_description=Call%20555-0100%20to%20restore%20access&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);

    expect(await screen.findByText(/You cancelled at your identity provider/)).toBeInTheDocument();
    expect(screen.queryByText(/555-0100/)).not.toBeInTheDocument();
    expect(completeSignIn).not.toHaveBeenCalled();
  });

  it("does not echo an error code it does not know", async () => {
    arrive("?error=%3Cb%3Ewire%20money%3C%2Fb%3E&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);

    expect(await screen.findByText("It sent you back without a sign-in.")).toBeInTheDocument();
    expect(screen.queryByText(/wire money/)).not.toBeInTheDocument();
  });
});

describe("ProviderCallback: the service refused", () => {
  it.each([
    ["oidc_state_invalid", 400, "This sign-in can't be finished", "Try again"],
    ["oidc_unavailable", 502, "Can't reach your identity provider", "Try again"],
    ["oidc_token_rejected", 401, "Sign-in couldn't be verified", "Try again"],
    ["oidc_email_unverified", 403, "This instance can't admit you", "Back to sign in"],
    ["oidc_email_missing", 403, "This instance can't admit you", "Back to sign in"],
    ["oidc_domain_not_allowed", 403, "This instance can't admit you", "Back to sign in"],
    ["oidc_disabled", 404, "Single sign-on isn't set up", "Back to sign in"],
    ["invite_email_mismatch", 403, "This invite is for someone else", "Back to sign in"],
    ["invite_email_unverified", 403, "This invite can't be matched to you", "Back to sign in"],
    [undefined, 429, "Sign-in didn't finish", "Try again"],
  ])("%s (%i) gets its own copy and one action", async (code, status, title, action) => {
    completeSignIn.mockRejectedValue(new api.ApiError("Service detail.", status, code));
    arrive("?code=c-1&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);

    const heading = await screen.findByRole("heading", { name: title });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByRole("alert")).toHaveTextContent(/\S/);
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.getByRole("button", { name: action })).toBeInTheDocument();
  });

  it("names the claim when the email is unverified, in the service's own words", async () => {
    completeSignIn.mockRejectedValue(
      new api.ApiError("Your identity provider did not confirm your email address (the email_verified claim).", 403, "oidc_email_unverified"),
    );
    arrive("?code=c-1&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);
    expect(await screen.findByText(/the email_verified claim/)).toBeInTheDocument();
  });

  it("sends the person to whoever runs the instance, not to a log they cannot read", async () => {
    completeSignIn.mockRejectedValue(new api.ApiError("x", 502, "oidc_unavailable"));
    arrive("?code=c-1&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "If it keeps happening, tell whoever runs this instance — their service log says why.",
    );
  });

  it.each([
    ["oidc_domain_not_allowed", /with your work account, or sign out there first/],
    ["oidc_email_unverified", /sign in there with an account whose address it has confirmed/],
  ])("tells someone %s how to come back as another account", async (code, nextStep) => {
    completeSignIn.mockRejectedValue(new api.ApiError("Service detail.", 403, code));
    arrive("?code=c-1&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);
    expect(await screen.findByRole("alert")).toHaveTextContent(nextStep);
  });

  it("moves focus to the new failure when trying again fails the same way", async () => {
    completeSignIn.mockRejectedValue(new api.ApiError("x", 400, "oidc_state_invalid"));
    beginFlow.mockRejectedValue(new api.ApiError("x", 400, "oidc_state_invalid"));
    arrive("?code=c-1&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);

    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(beginFlow).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("heading", { name: "This sign-in can't be finished" })).toHaveFocus());
  });

  it("restarts single sign-on in this tab, carrying the invite and destination it started with", async () => {
    completeSignIn.mockRejectedValue(new api.ApiError("x", 400, "oidc_state_invalid"));
    arrive("?code=c-1&state=st-1", signIn({ return_to: "/join/inv-1", invite_token: "inv-1" }));
    render(<ProviderCallback provider="oidc" />);

    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(beginFlow).toHaveBeenCalledWith("oidc", {
      purpose: "sign_in",
      returnTo: "/join/inv-1",
      inviteToken: "inv-1",
      chooseAccount: false,
    });
  });

  it("sends an existing account to its password when this instance has passwords on", async () => {
    getLocalAuthStatus.mockResolvedValue({ enabled: true, awaiting_bootstrap: false, providers: ["oidc"], email_delivery: false, password_reset: false });
    completeSignIn.mockRejectedValue(new api.ApiError("x", 409, "oidc_account_exists"));
    arrive("?code=c-1&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);

    expect(await screen.findByText(/then connect single sign-on in Settings → Security\. If it has none, ask an operator/)).toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "Sign in with password" }));
    expect(router.replace).toHaveBeenCalledWith("/login?redirect_url=%2Fsettings%2Fsecurity");
  });

  it("brings an invitee who signs in with their password back to the invite", async () => {
    getLocalAuthStatus.mockResolvedValue({ enabled: true, awaiting_bootstrap: false, providers: ["oidc"], email_delivery: false, password_reset: false });
    completeSignIn.mockRejectedValue(new api.ApiError("x", 409, "oidc_account_exists"));
    arrive("?code=c-1&state=st-1", signIn({ return_to: "/join/inv-1", invite_token: "inv-1" }));
    render(<ProviderCallback provider="oidc" />);

    await userEvent.click(await screen.findByRole("button", { name: "Sign in with password" }));
    expect(router.replace).toHaveBeenCalledWith("/login?redirect_url=%2Fjoin%2Finv-1");
  });

  it("names the operator for an existing account when passwords are off", async () => {
    completeSignIn.mockRejectedValue(new api.ApiError("x", 409, "oidc_account_exists"));
    arrive("?code=c-1&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);

    expect(await screen.findByText(/Ask an operator to connect single sign-on to it/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to sign in" })).toBeInTheDocument();
  });

  it("says neither that passwords are on nor off when the service doesn't say which", async () => {
    getLocalAuthStatus.mockRejectedValue(new Error("Can't reach the Sarati server."));
    completeSignIn.mockRejectedValue(new api.ApiError("x", 409, "oidc_account_exists"));
    arrive("?code=c-1&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "An account with this email exists. Sign in to it another way, then connect single sign-on in Settings → Security, or ask an operator to connect it.",
    );
    expect(screen.getByRole("button", { name: "Back to sign in" })).toBeInTheDocument();
  });

  it.each(["oidc_identity_in_use", "oidc_already_linked", "oidc_token_rejected", "oidc_reauthentication_required"])(
    "sends a failed connect (%s) back to Settings",
    async (code) => {
      completeLink.mockRejectedValue(new api.ApiError("That identity already signs in to another account.", 409, code));
      arrive("?code=c-1&state=st-1", signIn({ purpose: "link", return_to: "/settings/security" }));
      render(<ProviderCallback provider="oidc" />);

      expect(await screen.findByRole("heading", { name: "Single sign-on wasn't connected" })).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Back to Settings" }));
      expect(router.replace).toHaveBeenCalledWith("/settings/security");
      expect(beginFlow).not.toHaveBeenCalled();
    },
  );
});

describe("ProviderCallback: Google and GitHub", () => {
  const atGithub = (over: Partial<flow.PendingFlow> = {}) => signIn({ provider: "github", ...over });

  beforeEach(() => {
    CALLBACK = "/auth/github/callback";
  });

  it("finishes a GitHub sign-in on GitHub's own route", async () => {
    arrive("?code=c-1&state=st-1", atGithub());
    render(<ProviderCallback provider="github" />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/workflows/w1"));
    expect(completeSignIn).toHaveBeenCalledWith("github", { code: "c-1", state: "st-1", binding: "bind-1" });
  });

  it("sends nothing when the flow this tab started was with another provider", async () => {
    arrive("?code=c-1&state=st-1", signIn({ provider: "google" }));
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "This sign-in didn't start in this tab" })).toBeInTheDocument();
    expect(completeSignIn).not.toHaveBeenCalled();
  });

  it("names the ways into an account that already holds the address, then offers to connect GitHub once signed in", async () => {
    completeSignIn.mockRejectedValue(
      new api.ApiError("exists", 409, "oidc_account_exists", { code: "oidc_account_exists", ways_in: ["password", "google"] }),
    );
    arrive("?code=c-1&state=st-1", atGithub());
    render(<ProviderCallback provider="github" />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Sign in with your password or Google, then connect GitHub to sign in with it next time.",
    );
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(router.replace).toHaveBeenCalledWith("/login?redirect_url=%2Fsettings%2Fsecurity");
    expect(window.sessionStorage.getItem("sarati:connect-offer")).toBe("github");
  });

  describe("an account that holds the address but has no way in", () => {
    const noWayIn = () =>
      new api.ApiError("exists", 409, "oidc_account_exists", { code: "oidc_account_exists", ways_in: [] });

    it("sends it to set a password by emailed code, then offers to connect Google once signed in", async () => {
      CALLBACK = "/auth/google/callback";
      getLocalAuthStatus.mockResolvedValue({ enabled: true, awaiting_bootstrap: false, providers: ["google"], email_delivery: true, password_reset: true });
      completeSignIn.mockRejectedValue(noWayIn());
      arrive("?code=c-1&state=st-1", signIn({ provider: "google" }));
      render(<ProviderCallback provider="google" />);

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "An account with this Google account's email address exists, with no way to sign in yet. Set its password with a code we email you, then connect Google to sign in with it next time.",
      );
      expect(screen.queryByText(/Sign in to it/)).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Set a password" }));
      expect(router.replace).toHaveBeenCalledWith("/forgot-password?redirect_url=%2Fsettings%2Fsecurity");
      expect(window.sessionStorage.getItem("sarati:connect-offer")).toBe("google");
    });

    it("brings an invitee back to the invite once the password is set", async () => {
      getLocalAuthStatus.mockResolvedValue({ enabled: true, awaiting_bootstrap: false, providers: ["github"], email_delivery: true, password_reset: true });
      completeSignIn.mockRejectedValue(noWayIn());
      arrive("?code=c-1&state=st-1", atGithub({ return_to: "/join/inv-1", invite_token: "inv-1" }));
      render(<ProviderCallback provider="github" />);

      await userEvent.click(await screen.findByRole("button", { name: "Set a password" }));
      expect(router.replace).toHaveBeenCalledWith("/forgot-password?redirect_url=%2Fjoin%2Finv-1");
    });

    it.each([
      [true, "set a password for you with sarati-set-password"],
      [false, "turn on password sign-in and set a password for you with sarati-set-password"],
    ])("asks an owner where no code can be emailed (passwords on: %s)", async (enabled, ask) => {
      getLocalAuthStatus.mockResolvedValue({ enabled, awaiting_bootstrap: false, providers: ["github"], email_delivery: false, password_reset: false });
      completeSignIn.mockRejectedValue(noWayIn());
      arrive("?code=c-1&state=st-1", atGithub());
      render(<ProviderCallback provider="github" />);

      expect(await screen.findByRole("alert")).toHaveTextContent(
        `An account with this GitHub account's email address exists, with no way to sign in yet. Ask an owner of this Sarati to ${ask}, then connect GitHub to sign in with it next time.`,
      );
      await userEvent.click(screen.getByRole("button", { name: "Back to sign in" }));
      expect(router.replace).toHaveBeenCalledWith("/login");
    });
  });

  it("asks an owner for help, naming no way in, when the service doesn't say which it offers", async () => {
    CALLBACK = "/auth/github/callback";
    getLocalAuthStatus.mockRejectedValue(new Error("Can't reach the Sarati server."));
    completeSignIn.mockRejectedValue(new api.ApiError("exists", 409, "oidc_account_exists", { code: "oidc_account_exists", ways_in: [] }));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "An account with this GitHub account's email address exists, with no way to sign in yet. Ask an owner of this Sarati to help you sign in to it, then connect GitHub to sign in with it next time.",
    );
  });

  it("points an account an invite needs a confirmed email for to Confirm, carrying the invite through sign-in, and offers no Confirm without email", async () => {
    CALLBACK = "/auth/google/callback";
    const needs = (detail: string, mailOn: boolean) =>
      new api.ApiError(detail, 403, "invite_needs_confirmed_email", { detail, code: "invite_needs_confirmed_email", email_delivery: mailOn });
    completeSignIn.mockRejectedValueOnce(needs("Confirm your email address to accept this invite: in Settings → Profile, choose Confirm.", true));
    arrive("?code=c-1&state=st-1", signIn({ provider: "google", return_to: "/join/inv-1", invite_token: "inv-1" }));
    const { unmount } = render(<ProviderCallback provider="google" />);

    expect(await screen.findByRole("heading", { name: "Confirm your email first" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("in Settings → Profile, choose Confirm.");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Confirm your email" }));
    expect(router.replace).toHaveBeenCalledWith(
      `/login?redirect_url=${encodeURIComponent("/settings?confirm_email=1&invite=inv-1")}`,
    );
    unmount();

    completeSignIn.mockRejectedValueOnce(needs("This Sarati can't send the code that confirms it.", false));
    arrive("?code=c-2&state=st-2", signIn({ provider: "google", state: "st-2", return_to: "/join/inv-1", invite_token: "inv-1" }));
    render(<ProviderCallback provider="google" />);
    expect(await screen.findByRole("heading", { name: "Confirm your email first" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Confirm your email" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to sign in" })).toBeInTheDocument();
  });

  it("lets an invitee choose another Google account when this one is not the invite's", async () => {
    CALLBACK = "/auth/google/callback";
    completeSignIn.mockRejectedValue(new api.ApiError("The invite was sent to someone else.", 403, "invite_email_mismatch"));
    arrive("?code=c-1&state=st-1", signIn({ provider: "google", return_to: "/join/inv-1", invite_token: "inv-1" }));
    render(<ProviderCallback provider="google" />);

    await userEvent.click(await screen.findByRole("button", { name: "Choose another Google account" }));
    expect(beginFlow).toHaveBeenCalledWith("google", {
      purpose: "sign_in",
      returnTo: "/join/inv-1",
      inviteToken: "inv-1",
      chooseAccount: true,
    });
  });

  describe("trying again where a new account passes the check that it's a person", () => {
    const CHECKED: api.LocalAuthStatus = {
      enabled: true,
      awaiting_bootstrap: false,
      providers: ["google", "github"],
      email_delivery: true,
      password_reset: true,
      open_signup: ["password", "github"],
      bot_check: { site_key: "site-key" },
    };
    let turnstile: ReturnType<typeof fakeTurnstile>;

    beforeEach(() => {
      turnstile = fakeTurnstile();
      getLocalAuthStatus.mockResolvedValue(CHECKED);
    });

    afterEach(() => {
      delete window.turnstile;
    });

    it("waits for what the instance checks, then runs a fresh check before choosing another Google account for an invite, and carries its token", async () => {
      let answer: (status: api.LocalAuthStatus) => void = () => undefined;
      getLocalAuthStatus.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      CALLBACK = "/auth/google/callback";
      completeSignIn.mockRejectedValue(new api.ApiError("The invite was sent to someone else.", 403, "invite_email_mismatch"));
      arrive("?code=c-1&state=st-1", signIn({ provider: "google", return_to: "/join/inv-1", invite_token: "inv-1" }));
      render(<ProviderCallback provider="google" />);

      const choose = await screen.findByRole("button", { name: "Choose another Google account" });
      expect(choose).toBeDisabled();
      act(() => answer(CHECKED));
      await waitFor(() => expect(choose).toBeEnabled());
      await userEvent.click(choose);
      await waitFor(() => expect(turnstile.rendered).toHaveLength(1));
      expect(turnstile.latest().options).toMatchObject({ sitekey: "site-key", action: "sign_up", appearance: "interaction-only" });
      expect(choose).toHaveTextContent("Checking you're a person...");
      expect(beginFlow).not.toHaveBeenCalled();
      act(() => turnstile.latest().pass("tok-choose"));
      await waitFor(() =>
        expect(beginFlow).toHaveBeenCalledWith("google", {
          purpose: "sign_in",
          returnTo: "/join/inv-1",
          inviteToken: "inv-1",
          chooseAccount: true,
          botToken: "tok-choose",
        }),
      );
    });

    it("runs one before trying a GitHub sign-in again where GitHub is open to strangers", async () => {
      completeSignIn.mockRejectedValue(new api.ApiError("x", 403, "github_email_scope_missing"));
      arrive("?code=c-1&state=st-1", atGithub({ return_to: "/" }));
      render(<ProviderCallback provider="github" />);

      const again = await screen.findByRole("button", { name: "Try again" });
      await waitFor(() => expect(again).toBeEnabled());
      await userEvent.click(again);
      await waitFor(() => expect(turnstile.rendered).toHaveLength(1));
      act(() => turnstile.latest().ask());
      expect(screen.getByRole("status")).toHaveTextContent("Confirm you're a person to continue.");
      act(() => turnstile.latest().pass("tok-again"));
      await waitFor(() =>
        expect(beginFlow).toHaveBeenCalledWith("github", {
          purpose: "sign_in",
          returnTo: "/",
          chooseAccount: false,
          botToken: "tok-again",
        }),
      );
    });

    it("fits the check to the card it shows on, though the card comes only once the sign-in has failed", async () => {
      const undo = columnWidth(278);
      try {
        completeSignIn.mockRejectedValue(new api.ApiError("x", 403, "github_email_scope_missing"));
        arrive("?code=c-1&state=st-1", atGithub({ return_to: "/" }));
        render(<ProviderCallback provider="github" />);
        const again = await screen.findByRole("button", { name: "Try again" });
        await waitFor(() => expect(again).toBeEnabled());
        await userEvent.click(again);
        await waitFor(() => expect(turnstile.rendered).toHaveLength(1));
        expect(turnstile.latest().options.size).toBe("compact");
      } finally {
        undo();
      }
    });

    it("never holds a way back that needs no check while the instance's answer is still coming", async () => {
      getLocalAuthStatus.mockReturnValueOnce(new Promise(() => undefined));
      CALLBACK = "/auth/google/callback";
      arrive("?error=redirect_uri_mismatch&state=st-1", signIn({ provider: "google", return_to: "/" }));
      render(<ProviderCallback provider="google" />);
      expect(await screen.findByRole("button", { name: "Back to sign in" })).toBeEnabled();
    });

    it("runs none before trying again a sign-in that can't make an account: no invite, through a provider closed to strangers", async () => {
      CALLBACK = "/auth/google/callback";
      completeSignIn.mockRejectedValue(new api.ApiError("x", 403, "oidc_email_unverified"));
      arrive("?code=c-1&state=st-1", signIn({ provider: "google", return_to: "/" }));
      render(<ProviderCallback provider="google" />);

      const choose = await screen.findByRole("button", { name: "Choose another Google account" });
      await waitFor(() => expect(choose).toBeEnabled());
      await userEvent.click(choose);
      await waitFor(() =>
        expect(beginFlow).toHaveBeenCalledWith("google", { purpose: "sign_in", returnTo: "/", chooseAccount: true }),
      );
      expect(turnstile.rendered).toHaveLength(0);
    });
  });

  it("offers an invitee the way on without the invite only where the service says their address can make an account of its own", async () => {
    CALLBACK = "/auth/google/callback";
    getLocalAuthStatus.mockResolvedValue({
      enabled: true,
      awaiting_bootstrap: false,
      providers: ["google"],
      email_delivery: true,
      password_reset: true,
      open_signup: ["password", "google"],
    });
    const mismatch = (own_account: boolean) =>
      new api.ApiError("The invite was sent to someone else.", 403, "invite_email_mismatch", { code: "invite_email_mismatch", own_account });
    completeSignIn.mockRejectedValue(mismatch(true));
    arrive("?code=c-1&state=st-1", signIn({ provider: "google", return_to: "/join/inv-1", invite_token: "inv-1" }));
    render(<ProviderCallback provider="google" />);
    expect(await screen.findByRole("link", { name: "Continue without the invite" })).toHaveAttribute("href", "/signup");
    expect(screen.getByRole("button", { name: "Choose another Google account" })).toBeInTheDocument();

    cleanup();
    window.sessionStorage.clear();
    completeSignIn.mockRejectedValue(mismatch(false));
    arrive("?code=c-1&state=st-1", signIn({ provider: "google", return_to: "/join/inv-1", invite_token: "inv-1" }));
    render(<ProviderCallback provider="google" />);
    await screen.findByRole("button", { name: "Choose another Google account" });
    expect(screen.queryByRole("link", { name: "Continue without the invite" })).toBeNull();
  });

  it("says an unusable invite isn't the only way in only where the address can make an account of its own", async () => {
    CALLBACK = "/auth/google/callback";
    getLocalAuthStatus.mockResolvedValue({
      enabled: true,
      awaiting_bootstrap: false,
      providers: ["google"],
      email_delivery: true,
      password_reset: true,
      open_signup: ["password", "google"],
    });
    const closed = (own_account: boolean) =>
      new api.ApiError("This sign-up isn't open.", 403, "signup_closed", { code: "signup_closed", own_account });
    completeSignIn.mockRejectedValue(closed(true));
    arrive("?code=c-1&state=st-1", signIn({ provider: "google", return_to: "/join/inv-1", invite_token: "inv-1" }));
    render(<ProviderCallback provider="google" />);
    expect(await screen.findByRole("link", { name: "Continue without the invite" })).toHaveAttribute("href", "/signup");
    expect(screen.getByText(/You can still make an account of your own\./)).toBeInTheDocument();

    cleanup();
    window.sessionStorage.clear();
    completeSignIn.mockRejectedValue(closed(false));
    arrive("?code=c-1&state=st-1", signIn({ provider: "google", return_to: "/join/inv-1", invite_token: "inv-1" }));
    render(<ProviderCallback provider="google" />);
    expect(await screen.findByText(/Ask whoever invited you for a new one\./)).toBeInTheDocument();
    expect(screen.queryByText(/account of your own/)).toBeNull();
    expect(screen.queryByRole("link", { name: "Continue without the invite" })).toBeNull();
  });

  it.each([
    [undefined, "/login"],
    ["inv-1", "/join/inv-1"],
  ])("sends a new account the check refused back to the screen that holds it (invite %s)", async (invite, back) => {
    CALLBACK = "/auth/github/callback";
    completeSignIn.mockRejectedValue(new api.ApiError("x", 400, "bot_check_failed"));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github", return_to: "/join/inv-1", invite_token: invite }));
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "We couldn't confirm you're a person" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(router.replace).toHaveBeenCalledWith(back);
    expect(beginFlow).not.toHaveBeenCalled();
  });

  it("says the check isn't working while Cloudflare can't answer, and sends the person back to try again", async () => {
    CALLBACK = "/auth/google/callback";
    completeSignIn.mockRejectedValue(new api.ApiError("x", 503, "bot_check_unavailable"));
    arrive("?code=c-1&state=st-1", signIn({ provider: "google", return_to: "/" }));
    render(<ProviderCallback provider="google" />);
    expect(await screen.findByRole("heading", { name: "The check isn't working right now" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(router.replace).toHaveBeenCalledWith("/login");
  });

  it.each([
    ["google", "/auth/google/callback"],
    ["github", "/auth/github/callback"],
  ] as const)("lets someone whose %s address mail can't reach choose another account, in the service's words", async (provider, callback) => {
    CALLBACK = callback;
    completeSignIn.mockRejectedValue(new api.ApiError("Mail can't be delivered to that address.", 403, "oidc_email_missing"));
    arrive("?code=c-1&state=st-1", signIn({ provider, return_to: "/join/inv-1", invite_token: "inv-1" }));
    render(<ProviderCallback provider={provider} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Mail can't be delivered to that address.");
    expect(screen.queryAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(
      provider === "github" ? ["https://github.com/settings/emails", DOCS_URL] : [DOCS_URL],
    );
    await userEvent.click(screen.getByRole("button", { name: `Choose another ${provider === "github" ? "GitHub" : "Google"} account` }));
    expect(beginFlow).toHaveBeenCalledWith(provider, {
      purpose: "sign_in",
      returnTo: "/join/inv-1",
      inviteToken: "inv-1",
      chooseAccount: true,
    });
  });

  it.each([
    ["github_email_scope_missing", "GitHub didn't share your email addresses"],
    ["oidc_email_unverified", "GitHub hasn't verified your email"],
  ])("points %s at GitHub's email settings", async (code, title) => {
    completeSignIn.mockRejectedValue(new api.ApiError("x", 403, code));
    arrive("?code=c-1&state=st-1", atGithub());
    render(<ProviderCallback provider="github" />);

    expect(await screen.findByRole("heading", { name: title })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open your GitHub email settings" })).toHaveAttribute(
      "href",
      "https://github.com/settings/emails",
    );
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("tells a stranger on an invite-only instance how accounts are made", async () => {
    completeSignIn.mockRejectedValue(new api.ApiError("x", 403, "signup_closed"));
    arrive("?code=c-1&state=st-1", atGithub());
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "This instance is invite-only" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back to sign in" })).toBeInTheDocument();
  });

  it("doesn't call the instance invite-only when the service doesn't say whether it is", async () => {
    getLocalAuthStatus.mockRejectedValue(new Error("Can't reach the Sarati server."));
    completeSignIn.mockRejectedValue(new api.ApiError("x", 403, "signup_closed"));
    arrive("?code=c-1&state=st-1", atGithub());
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "No account was made" })).toBeInTheDocument();
    expect(screen.queryByText(/invite-only/)).toBeNull();
  });

  it("sends a callback address GitHub doesn't have registered to whoever runs the instance", async () => {
    arrive("?error=redirect_uri_mismatch&error_description=The+redirect_uri+MUST+match&state=st-1", atGithub());
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "GitHub doesn't have this address registered for Sarati — tell whoever runs this instance.",
    );
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Back to sign in"]);
  });

  it("says GitHub, not an identity provider, when GitHub sends an error back", async () => {
    arrive("?error=access_denied&state=st-1", atGithub());
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "GitHub didn't sign you in" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("You cancelled at GitHub, or it declined to sign you in to Sarati.");
  });
});

describe("ProviderCallback: reloading the page", () => {
  it("shows the failure it showed before, not that the sign-in began elsewhere, and still acts on it", async () => {
    CALLBACK = "/auth/github/callback";
    completeSignIn.mockRejectedValue(new api.ApiError("x", 403, "signup_closed"));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github", return_to: "/join/inv-1", invite_token: "inv-1" }));
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "This instance is invite-only" })).toBeInTheDocument();

    reload();
    render(<ProviderCallback provider="github" />);
    const heading = await screen.findByRole("heading", { name: "This instance is invite-only" });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.queryByText(/didn't start in this tab/)).not.toBeInTheDocument();
    expect(completeSignIn).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "Back to sign in" }));
    expect(router.replace).toHaveBeenCalledWith("/login");
  });

  it("keeps GitHub's email-settings link on a failure shown again", async () => {
    CALLBACK = "/auth/github/callback";
    completeSignIn.mockRejectedValue(new api.ApiError("x", 403, "github_email_scope_missing"));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);
    await screen.findByRole("heading", { name: "GitHub didn't share your email addresses" });

    reload();
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("link", { name: "Open your GitHub email settings" })).toHaveAttribute(
      "href",
      "https://github.com/settings/emails",
    );
  });

  it.each([
    ["sign_in", "This sign-in was interrupted", "Start sign-in again"],
    ["link", "Connecting GitHub was interrupted", "Back to Settings"],
    ["reverify", "Confirming it's you was interrupted", "Back to Settings"],
  ] as const)("says a %s the service was still answering was interrupted, never sending the spent code again", async (purpose, title, action) => {
    CALLBACK = "/auth/github/callback";
    const never = new Promise<never>(() => {});
    completeSignIn.mockReturnValue(never);
    completeLink.mockReturnValue(never);
    completeReverify.mockReturnValue(never);
    arrive("?code=c-1&state=st-1", signIn({ provider: "github", purpose }));
    render(<ProviderCallback provider="github" />);
    expect(screen.getByText("Finishing sign-in...")).toBeInTheDocument();

    reload();
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: title })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("The page reloaded before Sarati answered.");
    expect(screen.getByRole("button", { name: action })).toBeInTheDocument();
    expect(completeSignIn.mock.calls.length + completeLink.mock.calls.length + completeReverify.mock.calls.length).toBe(1);
    expect(abandon).toHaveBeenCalledTimes(purpose === "sign_in" ? 1 : 0);
  });

  it("gives up a sign-in the service was still answering by its state and binding, so a session nobody received ends, and only once", async () => {
    CALLBACK = "/auth/github/callback";
    completeSignIn.mockReturnValue(new Promise<never>(() => {}));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);

    reload();
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "This sign-in was interrupted" })).toBeInTheDocument();
    expect(resumeSession).toHaveBeenCalledTimes(1);
    expect(abandon).toHaveBeenCalledWith("github", { state: "st-1", binding: "bind-1", keepSessionId: null });

    reload();
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "This sign-in was interrupted" })).toBeInTheDocument();
    expect(abandon).toHaveBeenCalledTimes(1);
  });

  it("carries on in the session the sign-in's answer already gave this browser, keeping it, and lands where the flow was headed", async () => {
    CALLBACK = "/auth/github/callback";
    completeSignIn.mockReturnValue(new Promise<never>(() => {}));
    resumeSession.mockImplementation(() => holding("s-held"));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);

    reload();
    render(<ProviderCallback provider="github" />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/workflows/w1"));
    expect(abandon).toHaveBeenCalledWith("github", { state: "st-1", binding: "bind-1", keepSessionId: "s-held" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    clearLocalSession();
  });

  it("gives the sign-in up again on the next reload when the last try got no answer", async () => {
    CALLBACK = "/auth/github/callback";
    completeSignIn.mockReturnValue(new Promise<never>(() => {}));
    abandon.mockRejectedValueOnce(new Error("Can't reach the Sarati server."));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);

    reload();
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "This sign-in was interrupted" })).toBeInTheDocument();

    reload();
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "This sign-in was interrupted" })).toBeInTheDocument();
    await waitFor(() => expect(abandon).toHaveBeenCalledTimes(2));
  });

  it("forgets a flow that finished, so a later visit with no answer says it began elsewhere", async () => {
    arrive("?code=c-1&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/workflows/w1"));

    reload();
    render(<ProviderCallback provider="oidc" />);
    expect(await screen.findByRole("heading", { name: "This sign-in didn't start in this tab" })).toBeInTheDocument();
  });

  it("never shows another provider's failure", async () => {
    CALLBACK = "/auth/github/callback";
    completeSignIn.mockRejectedValue(new api.ApiError("x", 403, "signup_closed"));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);
    await screen.findByRole("heading", { name: "This instance is invite-only" });

    reload();
    CALLBACK = "/auth/google/callback";
    arrive("");
    render(<ProviderCallback provider="google" />);
    expect(await screen.findByRole("heading", { name: "This sign-in didn't start in this tab" })).toBeInTheDocument();
  });
});

describe("ProviderCallback: a sign-in whose request got no answer", () => {
  const UNREACHABLE = "Can't reach the Sarati server. Check your connection, or try again in a moment.";

  beforeEach(() => {
    CALLBACK = "/auth/github/callback";
    completeSignIn.mockRejectedValue(new Error(UNREACHABLE));
  });

  it("gives it up without a reload, since the service may have opened a session nobody received, and shows why again on one", async () => {
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "This sign-in was interrupted" })).toBeInTheDocument();
    expect(resumeSession).toHaveBeenCalledTimes(1);
    expect(abandon).toHaveBeenCalledWith("github", { state: "st-1", binding: "bind-1", keepSessionId: null });

    reload();
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "This sign-in was interrupted" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Start sign-in again" }));
    await waitFor(() => expect(beginFlow).toHaveBeenCalledTimes(1));
    expect(completeSignIn).toHaveBeenCalledTimes(1);
    expect(abandon).toHaveBeenCalledTimes(1);
  });

  it("carries on in the session its answer gave this browser before the rest was lost, keeping it", async () => {
    completeSignIn.mockRejectedValue(new TypeError("Failed to fetch"));
    resumeSession.mockImplementation(() => holding("s-held"));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/workflows/w1"));
    expect(abandon).toHaveBeenCalledWith("github", { state: "st-1", binding: "bind-1", keepSessionId: "s-held" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    clearLocalSession();
  });

  it("gives it up before trying again when the give-up got no answer either, staying until one does", async () => {
    abandon.mockRejectedValueOnce(new Error(UNREACHABLE)).mockRejectedValueOnce(new Error(UNREACHABLE));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);
    await screen.findByRole("heading", { name: "This sign-in was interrupted" });

    await userEvent.click(screen.getByRole("button", { name: "Start sign-in again" }));
    await waitFor(() => expect(abandon).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("heading", { name: "This sign-in was interrupted" })).toHaveFocus());
    expect(beginFlow).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Start sign-in again" }));
    await waitFor(() => expect(beginFlow).toHaveBeenCalledTimes(1));
    expect(abandon).toHaveBeenCalledTimes(3);
    expect(abandon.mock.invocationCallOrder[2]).toBeLessThan(beginFlow.mock.invocationCallOrder[0]!);
  });

  it("gives up a sign-in refused only by a status from in front of the service, which may have signed in all the same", async () => {
    completeSignIn.mockRejectedValue(new api.ApiError("Gateway Timeout", 504));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "Sign-in didn't finish" })).toBeInTheDocument();
    expect(abandon).toHaveBeenCalledWith("github", { state: "st-1", binding: "bind-1", keepSessionId: null });
    expect(resumeSession.mock.invocationCallOrder[0]).toBeLessThan(abandon.mock.invocationCallOrder[0]!);
  });

  it("keeps the answer and stays when the give-up got no answer, though this browser holds a session from before, then gives it up on the next try", async () => {
    resumeSession.mockImplementation(() => holding("s-before"));
    abandon.mockRejectedValueOnce(new Error(UNREACHABLE));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "This sign-in was interrupted" })).toBeInTheDocument();
    expect(abandon).toHaveBeenCalledWith("github", { state: "st-1", binding: "bind-1", keepSessionId: "s-before" });
    expect(router.replace).not.toHaveBeenCalled();
    expect(keptAnswer()).toEqual({ state: "st-1", binding: "bind-1" });

    await userEvent.click(screen.getByRole("button", { name: "Start sign-in again" }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/workflows/w1"));
    expect(abandon).toHaveBeenCalledTimes(2);
    expect(keptAnswer()).toBeUndefined();
    clearLocalSession();
  });

  it("sends no give-up while it can't tell whether this browser holds a session, keeping the answer for the next try", async () => {
    resumeSession.mockResolvedValueOnce("unknown");
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "This sign-in was interrupted" })).toBeInTheDocument();
    expect(resumeSession).toHaveBeenCalledTimes(1);
    expect(abandon).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
    expect(keptAnswer()).toEqual({ state: "st-1", binding: "bind-1" });

    await userEvent.click(screen.getByRole("button", { name: "Start sign-in again" }));
    await waitFor(() => expect(beginFlow).toHaveBeenCalledTimes(1));
    expect(abandon).toHaveBeenCalledWith("github", { state: "st-1", binding: "bind-1", keepSessionId: null });
  });

  it("shows why and keeps the answer when asking for this browser's session fails outright, on arrival and on trying again", async () => {
    resumeSession.mockRejectedValue(new TypeError("Failed to fetch"));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "This sign-in was interrupted" })).toBeInTheDocument();
    expect(abandon).not.toHaveBeenCalled();
    expect(keptAnswer()).toEqual({ state: "st-1", binding: "bind-1" });

    await userEvent.click(screen.getByRole("button", { name: "Start sign-in again" }));
    await waitFor(() => expect(resumeSession).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("button", { name: "Start sign-in again" })).toBeEnabled();
    expect(beginFlow).not.toHaveBeenCalled();
    expect(keptAnswer()).toEqual({ state: "st-1", binding: "bind-1" });
  });

  it.each([
    ["link", undefined, "Connecting GitHub was interrupted", "Sarati didn't answer. Settings shows whether GitHub is connected.", "Back to Settings"],
    ["reverify", undefined, "Confirming it's you was interrupted", "Sarati didn't answer. Go back to Settings and try again.", "Back to Settings"],
    ["reverify", "/oauth/consent", "Confirming it's you was interrupted", "Sarati didn't answer. Go back and try again.", "Go back"],
  ] as const)("never says a %s (from %s) failed when nobody can tell, and points to where it shows", async (purpose, back_to, title, body, action) => {
    completeLink.mockRejectedValue(new Error(UNREACHABLE));
    completeReverify.mockRejectedValue(new Error(UNREACHABLE));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github", purpose, ...(back_to ? { back_to } : {}) }));
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: title })).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent(body);
    expect(screen.getByRole("button", { name: action })).toBeInTheDocument();
    expect(abandon).not.toHaveBeenCalled();
  });

  it("says why a confirmation's answer was not waited for when this browser left the account, never that Sarati didn't answer", async () => {
    completeReverify.mockRejectedValue(new api.LeftMeanwhile("This browser signed out before Sarati answered", "Sign in to check."));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github", purpose: "reverify" }));
    render(<ProviderCallback provider="github" />);
    expect(await screen.findByRole("heading", { name: "Confirming it's you was interrupted" })).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("This browser signed out before Sarati answered. Go back to Settings and try again.");
  });

  it("starts a sign-in again only once the status says whether it passes a bot check", async () => {
    let answer: (status: api.LocalAuthStatus) => void = () => undefined;
    getLocalAuthStatus.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);
    const again = await screen.findByRole("button", { name: "Start sign-in again" });
    expect(again).toBeDisabled();
    await act(async () => answer({ enabled: false, awaiting_bootstrap: false, providers: ["github"], email_delivery: false, password_reset: false }));
    expect(again).toBeEnabled();
  });

  it("waits for a confirmation as long as it takes its turn and its answer, and goes on when it lands", async () => {
    vi.useFakeTimers();
    try {
      let answered: () => void = () => undefined;
      completeReverify.mockReturnValue(new Promise((resolve) => (answered = resolve)));
      arrive("?code=c-1&state=st-1", signIn({ provider: "github", purpose: "reverify", return_to: "/settings/security" }));
      render(<ProviderCallback provider="github" />);
      await act(() => vi.advanceTimersByTimeAsync(session.RENEWAL_WAIT_MS + api.SIGN_IN_DEADLINE_MS - 1));
      expect(screen.getByText("Finishing sign-in...")).toBeInTheDocument();
      await act(async () => answered());
      expect(router.replace).toHaveBeenCalledWith("/settings/security");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a connect its whole time for an answer after a renewal that got none", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => undefined)));
    const lapsing = `h.${btoa(JSON.stringify({ sid: "s", exp: Math.floor(Date.now() / 1000) + 30 }))}.s`;
    writeLocalSession(lapsing, new Date(Date.now() + 3_600_000).toISOString());
    try {
      completeLink.mockImplementation(async () => {
        await api.getAuthToken();
        await new Promise((resolve) => setTimeout(resolve, api.SIGN_IN_DEADLINE_MS - 1));
        return { connected: true, email: null };
      });
      arrive("?code=c-1&state=st-1", signIn({ provider: "github", purpose: "link", return_to: "/settings/security" }));
      render(<ProviderCallback provider="github" />);
      await act(() => vi.advanceTimersByTimeAsync(session.RENEWAL_WAIT_MS));
      expect(completeLink).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(api.SIGN_IN_DEADLINE_MS - 1));
      expect(router.replace).toHaveBeenCalledWith("/settings/security");
    } finally {
      clearLocalSession();
      session.dropRenewal();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("stops waiting for a connect after its limit without stopping it, and stays put when it lands late", async () => {
    vi.useFakeTimers();
    try {
      let answered: (link: { connected: true; email: null }) => void = () => undefined;
      completeLink.mockReturnValue(new Promise((resolve) => (answered = resolve)));
      arrive("?code=c-1&state=st-1", signIn({ provider: "github", purpose: "link" }));
      render(<ProviderCallback provider="github" />);
      await act(() => vi.advanceTimersByTimeAsync(api.SIGN_IN_DEADLINE_MS - 1));
      expect(screen.getByText("Finishing sign-in...")).toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(screen.getByRole("heading", { name: "Connecting GitHub was interrupted" })).toBeInTheDocument();
      await act(async () => answered({ connected: true, email: null }));
      expect(screen.getByRole("heading", { name: "Connecting GitHub was interrupted" })).toBeInTheDocument();
      expect(router.replace).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ProviderCallback: what only whoever runs the instance can fix", () => {
  it.each(["redirect_uri_mismatch", "invalid_client", "unauthorized_client", "application_suspended", "invalid_scope"])(
    "sends %s back to sign in another way, since trying again fails the same way",
    async (error) => {
      CALLBACK = "/auth/github/callback";
      arrive(`?error=${error}&state=st-1`, signIn({ provider: "github" }));
      render(<ProviderCallback provider="github" />);

      expect(await screen.findByRole("alert")).toHaveTextContent(/— tell whoever runs this instance\.$/);
      expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Back to sign in"]);
    },
  );

  it.each(["access_denied", "temporarily_unavailable", "server_error", "an_unknown_code"])("still offers to try %s again", async (error) => {
    arrive(`?error=${error}&state=st-1`, signIn());
    render(<ProviderCallback provider="oidc" />);
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
  });
});

describe("ProviderCallback: a provider disconnected while signing in", () => {
  it("says so in the service's words and sends the person to sign in another way", async () => {
    CALLBACK = "/auth/github/callback";
    completeSignIn.mockRejectedValue(
      new api.ApiError("GitHub was disconnected from its Sarati account while you were signing in — sign in another way.", 401, "oidc_not_linked"),
    );
    arrive("?code=c-1&state=st-1", signIn({ provider: "github" }));
    render(<ProviderCallback provider="github" />);

    expect(await screen.findByRole("heading", { name: "GitHub isn't connected" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("GitHub was disconnected from its Sarati account while you were signing in");
    await userEvent.click(screen.getByRole("button", { name: "Back to sign in" }));
    expect(router.replace).toHaveBeenCalledWith("/login");
  });
});

describe("ProviderCallback: a connect that finished", () => {
  it("forgets the offer to connect that provider, and only that one", async () => {
    window.sessionStorage.setItem("sarati:connect-offer", "oidc");
    arrive("?code=c-1&state=st-1", signIn({ purpose: "link", return_to: "/settings/security" }));
    render(<ProviderCallback provider="oidc" />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/settings/security"));
    expect(window.sessionStorage.getItem("sarati:connect-offer")).toBeNull();

    cleanup();
    router.replace.mockReset();
    window.sessionStorage.setItem("sarati:connect-offer", "google");
    arrive("?code=c-1&state=st-1", signIn({ purpose: "link", return_to: "/settings/security" }));
    render(<ProviderCallback provider="oidc" />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/settings/security"));
    expect(window.sessionStorage.getItem("sarati:connect-offer")).toBe("google");
  });
});

describe("ProviderCallback: an account with two-step verification on", () => {
  const completeStep = vi.mocked(api.completeSecondFactor);
  const STEP: api.SecondFactorRequired = {
    second_factor_required: true,
    second_factor_token: "sf-1",
    expires_in: 300,
    expires_at: "",
  };

  beforeEach(() => {
    completeStep.mockReset();
    completeSignIn.mockResolvedValue(STEP);
  });

  it("asks for the second step in place, forgetting the provider's answer, then lands where the flow was headed", async () => {
    arrive("?code=c-1&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);

    const heading = await screen.findByRole("heading", { name: "Two-step verification" });
    expect(heading).toHaveFocus();
    expect(keptAnswer()).toBeUndefined();
    expect(window.sessionStorage.getItem("sarati:provider-callback")).toBeNull();
    expect(screen.getByRole("link", { name: "Back to sign in" })).toHaveAttribute("href", "/login?redirect_url=%2Fworkflows%2Fw1");
    completeStep.mockResolvedValue(GRANT);
    await userEvent.click(screen.getByLabelText("Authenticator code"));
    await userEvent.keyboard("123456");

    expect(completeStep).toHaveBeenCalledWith("sf-1", { totp: "123456" });
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/workflows/w1"));
    expect(resumeSession).not.toHaveBeenCalled();
  });

  it("enters the org the invite it carried joined, by a full reload", async () => {
    arrive("?code=c-1&state=st-1", signIn({ invite_token: "inv-1" }));
    completeStep.mockResolvedValue({ ...GRANT, joined_org_id: "org-9" });
    render(<ProviderCallback provider="oidc" />);
    await userEvent.click(await screen.findByLabelText("Authenticator code"));
    await userEvent.keyboard("123456");

    await waitFor(() => expect(navigatedTo).toEqual(["/"]));
    expect(api.getActiveOrgId()).toBe("org-9");
  });

  it("takes the step up again after a reload, landing in the session its code already opened", async () => {
    arrive("?code=c-1&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);
    await screen.findByLabelText("Authenticator code");
    reload();
    resumeSession.mockResolvedValue("held");
    render(<ProviderCallback provider="oidc" />);

    expect(screen.getByRole("heading", { name: "Two-step verification" })).toBeInTheDocument();
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/workflows/w1"));
    expect(completeSignIn).toHaveBeenCalledTimes(1);
    expect(completeStep).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem("sarati.second-factor")).toBeNull();
  });

  it("asks again for the code after a reload when it opened no session yet", async () => {
    arrive("?code=c-1&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);
    await screen.findByLabelText("Authenticator code");
    reload();
    render(<ProviderCallback provider="oidc" />);

    expect(await screen.findByLabelText("Authenticator code")).toBeInTheDocument();
    expect(resumeSession).toHaveBeenCalledTimes(1);
    expect(completeSignIn).toHaveBeenCalledTimes(1);
  });

  it("leaves another provider's step alone", async () => {
    arrive("?code=c-1&state=st-1", signIn());
    render(<ProviderCallback provider="oidc" />);
    await screen.findByLabelText("Authenticator code");
    cleanup();
    CALLBACK = "/auth/github/callback";
    arrive("");
    render(<ProviderCallback provider="github" />);

    expect(screen.queryByRole("heading", { name: "Two-step verification" })).toBeNull();
    expect(window.sessionStorage.getItem("sarati.second-factor")).not.toBeNull();
  });

  it("tells a confirm-it's-you round trip of an account with two-step on to use a code instead", async () => {
    completeReverify.mockRejectedValue(
      new api.ApiError("use your code", 409, "reverify_with_second_factor", { code: "reverify_with_second_factor" }),
    );
    arrive("?code=c-1&state=st-1", signIn({ purpose: "reverify", return_to: "/settings/security" }));
    render(<ProviderCallback provider="oidc" />);

    expect(await screen.findByRole("heading", { name: "Couldn't confirm it's you" })).toBeInTheDocument();
    expect(screen.getByText(/confirm it's you with a code from your authenticator app or a backup code instead/)).toBeInTheDocument();
  });
});
