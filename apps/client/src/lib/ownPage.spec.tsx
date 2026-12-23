import type { ReactElement } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import JoinPage from "@/app/join/[token]/page";
import Layout from "@/components/Layout";
import LocalAuthGate from "@/components/LocalAuthGate";
import ProviderCallback from "@/components/ProviderCallback";
import { signedOutKey } from "@/lib/drafts";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { COOKIE_LATE_MS, keepToOneAccount, landSignedIn, openWorkspace } from "@/lib/ownPage";
import { itsPersonLeft, pageLoads } from "@/lib/pageAccount";
import { writePending } from "@/lib/providerFlow";
import { announceSessionsChanged } from "@/lib/sessionsChanged";
import { useAuth, type AuthUser } from "@/store/useAuth";
import { useOrgs } from "@/store/useOrgs";

const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useParams: () => ({ token: "inv-1" }), useRouter: () => router }));

const XENIA: AuthUser = { id: "u-xenia", email: "xenia@example.com", name: "Xenia" };
const YANN: AuthUser = { id: "u-yann", email: "yann@example.com", name: "Yann" };
const PASSWORD = "a long enough password";
const LATER = new Date(Date.now() + 3_600_000).toISOString();

const claimsOf = (user: AuthUser, renewed: number) =>
  btoa(JSON.stringify({ sub: user.id, sid: `s-${user.id}`, exp: Math.floor(Date.now() / 1000) + 3600, renewed })).replace(/=+$/, "");
const tokenOf = (user: AuthUser, renewed = 0) => `h.${claimsOf(user, renewed)}.s`;
const hold = (user: AuthUser, renewed = 0) => writeLocalSession(tokenOf(user, renewed), LATER);

const GRANT: api.LocalSessionGrant = { token: tokenOf(YANN), expires_at: LATER, session_expires_at: LATER, user: YANN };
const PENDING: api.PendingSignUp = { challenge_id: "c-1", resend_after: 60, expires_in: 600, resends_left: 3 };
const STEP: api.SecondFactorRequired = { second_factor_required: true, second_factor_token: "s-u-yann.t", expires_in: 300, expires_at: LATER };
const STATUS: api.LocalAuthStatus = { enabled: true, awaiting_bootstrap: false, providers: ["google"], email_delivery: true, password_reset: true };

const realLocation = window.location;
/** Every address loaded as a page of its own. */
let loaded: string[];
/** What the service answers a path with; null is no answer at all. */
let answers: Record<string, unknown>;

/** This tab at `address`, where a full load empties what the page held in memory, as a browser's does. */
function at(address: string) {
  const { pathname, search } = new URL(address, realLocation.origin);
  const load = (path: string) => {
    loaded.push(path);
    useAuth.setState({ user: null, isProfileLoading: false });
    useOrgs.setState({ orgs: [], loaded: false });
  };
  const value = {
    origin: realLocation.origin,
    protocol: realLocation.protocol,
    pathname,
    search,
    href: realLocation.origin + address,
    replace: load,
    assign: load,
    reload: () => load("reload"),
  };
  Object.defineProperty(globalThis, "location", { configurable: true, value });
}

beforeEach(() => {
  loaded = [];
  answers = { "/auth/local/status": STATUS, "/orgs": { orgs: [] }, "/runs/waiting": { runs: [] }, "/orgs/invites/inv-1": { org_name: "Acme", role: "member" } };
  router.replace.mockReset();
  router.push.mockReset();
  vi.spyOn(window.history, "replaceState").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname.replace(/^\/api/, "");
    const bearer = new Headers(init?.headers).get("Authorization");
    const caller = [XENIA, YANN].find((user) => bearer?.startsWith(`Bearer h.${claimsOf(user, 0).slice(0, 20)}`));
    if (path === "/auth/me") return Response.json({ user: caller });
    if (answers[path] === null) throw new TypeError("Failed to fetch");
    return Response.json(answers[path] ?? {});
  });
  api.setActiveOrgId(null);
  clearLocalSession();
});

afterEach(() => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: realLocation });
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  clearLocalSession();
});

const press = (user: UserEvent, name: string) => user.click(screen.getByRole("button", { name }));

async function fillIn(user: UserEvent, fields: Record<string, string>) {
  for (const [label, value] of Object.entries(fields)) await user.type(await screen.findByLabelText(label), value);
}

const CREDENTIALS = { Email: YANN.email, Password: PASSWORD };
const ACCOUNT = { Name: YANN.name, ...CREDENTIALS };
const CALLBACK = "/auth/google/callback?code=c-1&state=st-1";
const backFromGoogle = () => writePending({ provider: "google", binding: "b", purpose: "sign_in", return_to: "/workflows/w1", state: "st-1" });

interface Way {
  from: string;
  screen: () => ReactElement;
  service: Record<string, unknown>;
  before?: () => void;
  signIn?: (user: UserEvent) => Promise<void>;
  lands: string;
}

const WAYS: Record<string, Way> = {
  "a password": {
    from: "/login?redirect_url=%2Fworkflows%2Fw1",
    screen: () => <LocalAuthGate variant="signin" />,
    service: { "/auth/local/login": GRANT },
    signIn: async (user) => {
      await fillIn(user, CREDENTIALS);
      await press(user, "Sign in");
    },
    lands: "/workflows/w1",
  },
  "a password and a second step": {
    from: "/login?redirect_url=%2Fworkflows%2Fw1",
    screen: () => <LocalAuthGate variant="signin" />,
    service: { "/auth/local/login": STEP, "/auth/session/second-factor": GRANT },
    signIn: async (user) => {
      await fillIn(user, CREDENTIALS);
      await press(user, "Sign in");
      await fillIn(user, { "Authenticator code": "123456" });
    },
    lands: "/workflows/w1",
  },
  "the first account of an instance": {
    from: "/login",
    screen: () => <LocalAuthGate variant="signin" />,
    service: { "/auth/local/status": { ...STATUS, awaiting_bootstrap: true }, "/auth/local/register": GRANT },
    signIn: async (user) => {
      await fillIn(user, ACCOUNT);
      await press(user, "Create account");
    },
    lands: "/",
  },
  "a sign-up with an emailed code": {
    from: "/signup?redirect_url=%2Ftemplates",
    screen: () => <LocalAuthGate variant="signup" />,
    service: { "/auth/local/status": { ...STATUS, open_signup: ["password"] }, "/auth/local/register": PENDING, "/auth/local/register/verify": GRANT },
    signIn: async (user) => {
      await fillIn(user, ACCOUNT);
      await press(user, "Create account");
      await fillIn(user, { "Verification code": "123456" });
    },
    lands: "/templates",
  },
  "a password reset": {
    from: "/forgot-password?redirect_url=%2Fsettings%2Fsecurity",
    screen: () => <LocalAuthGate variant="reset" />,
    service: { "/auth/local/password-reset": PENDING, "/auth/local/password-reset/complete": GRANT },
    signIn: async (user) => {
      await fillIn(user, { Email: YANN.email });
      await press(user, "Send code");
      await fillIn(user, { "Verification code": "123456", "New password": PASSWORD });
      await press(user, "Reset password");
    },
    lands: "/settings/security",
  },
  "a session another tab opened, found by the sign-in screen": {
    from: "/login?redirect_url=%2Fworkflows%2Fw1",
    screen: () => <LocalAuthGate variant="signin" />,
    service: {},
    before: () => hold(YANN),
    lands: "/workflows/w1",
  },
  "Google": {
    from: CALLBACK,
    screen: () => <ProviderCallback provider="google" />,
    service: { "/auth/google/complete": GRANT },
    before: backFromGoogle,
    lands: "/workflows/w1",
  },
  "Google and a second step": {
    from: CALLBACK,
    screen: () => <ProviderCallback provider="google" />,
    service: { "/auth/google/complete": STEP, "/auth/session/second-factor": GRANT },
    before: backFromGoogle,
    signIn: (user) => fillIn(user, { "Authenticator code": "123456" }),
    lands: "/workflows/w1",
  },
  "Google, its answer lost, in the session its cookie holds": {
    from: CALLBACK,
    screen: () => <ProviderCallback provider="google" />,
    service: { "/auth/google/complete": null, "/auth/session/refresh": GRANT },
    before: backFromGoogle,
    lands: "/workflows/w1",
  },
  "an invite that makes an account": {
    from: "/join/inv-1",
    screen: () => <JoinPage />,
    service: { "/auth/local/register": { ...GRANT, joined_org_id: "org-1" } },
    signIn: async (user) => {
      await fillIn(user, ACCOUNT);
      await press(user, "Create account & join");
    },
    lands: "/",
  },
};

describe("whoever signs in gets a page of their own", () => {
  it.each(Object.entries(WAYS))("%s: the menu names them, not whoever this page was loaded for", async (_way, way) => {
    answers = { ...answers, ...way.service };
    at(way.from);
    useAuth.setState({ user: XENIA });
    way.before?.();
    const user = userEvent.setup();
    render(way.screen());
    await way.signIn?.(user);
    await waitFor(() => expect([...loaded, ...router.replace.mock.calls.flat()]).toContain(way.lands));

    cleanup();
    render(<Layout>the app</Layout>);
    await user.click(screen.getByRole("button", { name: "User menu" }));
    expect(await screen.findByText(YANN.email)).toBeInTheDocument();
    expect(screen.queryByText(XENIA.email)).toBeNull();
  });
});

describe("landSignedIn and openWorkspace", () => {
  it.each([
    ["the page it was headed for", null, "/workflows/w1?branch=dev", "/workflows/w1?branch=dev", null],
    ["the dashboard, never another site", null, "//evil.example", "/", null],
    ["the workspace its invite joined, wherever it was headed", { ...GRANT, joined_org_id: "org-1" }, "/workflows/w1", "/", "org-1"],
  ])("lands on %s", (_where, grant, returnTo, lands, org) => {
    at("/login");
    landSignedIn(grant, returnTo);
    expect(loaded).toEqual([lands]);
    expect(api.getActiveOrgId()).toBe(org);
  });

  it("opens the personal workspace in place of the one before", () => {
    at("/join/inv-1");
    api.setActiveOrgId("org-1");
    openWorkspace(null);
    expect(loaded).toEqual(["/"]);
    expect(api.getActiveOrgId()).toBeNull();
  });
});

describe("keepToOneAccount", () => {
  const shown = (persisted: boolean) => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
  const elsewhere = () => window.dispatchEvent(new StorageEvent("storage", { key: "sarati:sessions-changed" }));
  const focused = () => window.dispatchEvent(new Event("focus"));
  const seen = () => document.dispatchEvent(new Event("visibilitychange"));
  const aMomentLater = () => vi.advanceTimersByTime(COOKIE_LATE_MS);
  let stop: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    at("/");
    hold(XENIA);
    pageLoads();
    stop = keepToOneAccount();
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it("loads the page again once another account signs in from another tab, and not for its own renewed session or none", () => {
    hold(XENIA, 1);
    elsewhere();
    announceSessionsChanged();
    for (const look of [focused, seen, aMomentLater]) look();
    clearLocalSession();
    elsewhere();
    for (const look of [focused, seen, aMomentLater]) look();
    expect([loaded, itsPersonLeft()]).toEqual([[], false]);
    hold(YANN);
    elsewhere();
    expect(loaded).toEqual(["reload"]);
  });

  it.each([
    ["used", focused],
    ["looked at", seen],
    ["left alone a moment longer", aMomentLater],
  ])("told before the new cookie has reached this tab, loads the page again once, when it is %s", (_when, look) => {
    elsewhere();
    expect(loaded).toEqual([]);
    hold(YANN);
    look();
    expect([loaded, itsPersonLeft()]).toEqual([["reload"], true]);
    for (const again of [focused, seen, elsewhere, aMomentLater]) again();
    expect(loaded).toEqual(["reload"]);
  });

  it("never told, as where storage is blocked, loads the page again once it is looked at", () => {
    hold(YANN);
    aMomentLater();
    expect(loaded).toEqual([]);
    seen();
    expect(loaded).toEqual(["reload"]);
  });

  const signsOutElsewhere = ({ id }: { id: string }) => window.dispatchEvent(new StorageEvent("storage", { key: signedOutKey(id) }));

  it.each([
    ["gone", clearLocalSession],
    ["still the old one", () => {}],
  ])("loads the page again once when its account signs out on purpose in another tab, the cookie here %s", (_cookie, reaches) => {
    reaches();
    elsewhere();
    signsOutElsewhere(XENIA);
    expect([loaded, itsPersonLeft()]).toEqual([["reload"], true]);
    focused();
    clearLocalSession();
    for (const look of [focused, seen, aMomentLater]) look();
    expect(loaded).toEqual(["reload"]);
  });

  it("leaves it be when somebody else signs out in another tab", () => {
    signsOutElsewhere(YANN);
    expect(loaded).toEqual([]);
  });

  it("leaves a sign-in screen be when somebody signs out in another tab", () => {
    stop();
    clearLocalSession();
    pageLoads();
    stop = keepToOneAccount();
    signsOutElsewhere(XENIA);
    signsOutElsewhere({ id: "null" });
    expect(loaded).toEqual([]);
  });

  it("loads a page the Back button brings back again once it was left for another workspace", () => {
    api.setActiveOrgId(api.getActiveOrgId());
    shown(true);
    expect(loaded).toEqual([]);
    api.setActiveOrgId("org-2");
    shown(false);
    expect(loaded).toEqual([]);
    shown(true);
    expect([loaded, itsPersonLeft()]).toEqual([["reload"], false]);
  });

  it("loads such a page once, not twice, when its account has left too", () => {
    api.setActiveOrgId("org-3");
    hold(YANN);
    shown(true);
    expect([loaded, itsPersonLeft()]).toEqual([["reload"], true]);
  });

  it("loads a page the Back button brings back again once its account has left, somebody else here or nobody", () => {
    shown(true);
    hold(YANN);
    shown(false);
    expect(loaded).toEqual([]);
    shown(true);
    expect(loaded).toEqual(["reload"]);
    clearLocalSession();
    shown(true);
    expect(loaded).toEqual(["reload", "reload"]);
  });

  it("leaves a sign-in screen be while another tab signs in, and hears nothing once stopped", () => {
    stop();
    clearLocalSession();
    pageLoads();
    stop = keepToOneAccount();
    hold(YANN);
    elsewhere();
    for (const look of [focused, seen, aMomentLater]) look();
    expect(loaded).toEqual([]);

    clearLocalSession();
    hold(XENIA);
    stop();
    pageLoads();
    stop = keepToOneAccount();
    elsewhere();
    stop();
    hold(YANN);
    for (const look of [focused, seen, elsewhere, aMomentLater]) look();
    signsOutElsewhere(XENIA);
    shown(true);
    expect(loaded).toEqual([]);
  });
});
