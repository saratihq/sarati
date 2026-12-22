"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import * as api from "@/api/client";
import { resumeSession } from "@/api/session";
import { AuthHeading, AuthShell } from "@/components/AuthShell";
import { ClickCheckSlot, useClickCheck } from "@/components/BotCheck";
import { SaratiLoader } from "@/components/SaratiLogo";
import { SecondFactorStep } from "@/components/SecondFactorStep";
import { Button } from "@/components/ui/button";
import {
  beginProviderFlow,
  isFlowPurpose,
  takePending,
  useLeavingState,
  type PendingFlow,
} from "@/lib/providerFlow";
import { atMost } from "@/lib/atMost";
import { ownAccountOf, ownerAsk } from "@/lib/authErrors";
import { confirmEmailHref, needsConfirmedEmail } from "@/lib/confirmEmail";
import { localSessionId } from "@/lib/localSession";
import { resetHrefFor } from "@/lib/resetEmail";
import { toast } from "@/lib/toast";
import { safeReturnTo, sameOriginPath, signInHrefFor } from "@/lib/returnTo";
import { keepSecondFactorStep, keptSecondFactorStep, type KeptStep } from "@/lib/secondFactor";
import { SETTINGS_PAGE } from "@/lib/settingsRoutes";
import { useLocalAuthStatus } from "@/lib/useLocalAuthStatus";
import {
  dropConnectOffer,
  forgetProviderCallback,
  isSignInProvider,
  offerConnect,
  orList,
  PROVIDER_NAME,
  PROVIDER_CALLBACK_KEY,
  PROVIDER_PLACE,
  PROVIDER_TITLE,
} from "@/lib/signInProviders";

const ACTIONS = [
  "restart",
  "start_again",
  "choose_account",
  "login",
  "sign_in_to_connect",
  "password",
  "set_password",
  "settings",
  "back",
  "bot_check",
  "confirm_email",
] as const;

type Action = (typeof ACTIONS)[number];

/** The actions that begin the sign-in again from here. */
const RESTARTS: ReadonlySet<Action> = new Set(["restart", "start_again", "choose_account"]);

interface Failure {
  title: string;
  body: string;
  action: Action;
  /** A page at the provider that fixes it, when there is one. */
  help?: { label: string; href: string };
  /** The invite refused this account, and the instance lets this provider sign up without one. */
  withoutInvite?: true;
  /** What a "back" action reads, e.g. "Back to Connect an agent". */
  backLabel?: string;
}

type Provider = api.SignInProvider;

const actionLabel = (action: Action, provider: Provider): string =>
  ({
    restart: "Try again",
    start_again: "Start sign-in again",
    choose_account: `Choose another ${PROVIDER_TITLE[provider]} account`,
    login: "Back to sign in",
    sign_in_to_connect: "Sign in",
    password: "Sign in with password",
    set_password: "Set a password",
    settings: "Back to Settings",
    back: "Go back",
    bot_check: "Try again",
    confirm_email: "Confirm your email",
  })[action];

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const forOperator = (what: string) => (place: string) =>
  `${capitalized(place)} ${what} — tell whoever runs this instance.`;

// Only whoever runs this instance can fix these, so trying again would fail the same way.
const OPERATOR_ERRORS: Record<string, (place: string) => string> = {
  redirect_uri_mismatch: forOperator("doesn't have this address registered for Sarati"),
  invalid_client: forOperator("doesn't recognise this instance's Sarati app"),
  unauthorized_client: forOperator("doesn't let this instance's Sarati app sign people in"),
  application_suspended: forOperator("has suspended this instance's Sarati app"),
  invalid_scope: forOperator("refused the access Sarati asks for"),
  unsupported_response_type: forOperator("refused how Sarati asks to sign you in"),
};

// The provider's error_description is attacker-controllable text, so only these fixed codes pick the copy.
const PROVIDER_ERRORS: Record<string, (place: string) => string> = {
  access_denied: (place) => `You cancelled at ${place}, or it declined to sign you in to Sarati.`,
  login_required: (place) => `${capitalized(place)} needs you to sign in again.`,
  consent_required: (place) => `${capitalized(place)} needs you to allow Sarati access first.`,
  interaction_required: (place) => `${capitalized(place)} needs you to finish signing in there first.`,
  temporarily_unavailable: (place) => `${capitalized(place)} is busy right now.`,
  server_error: (place) => `${capitalized(place)} ran into a problem.`,
  ...OPERATOR_ERRORS,
};

const GITHUB_EMAILS = { label: "Open your GitHub email settings", href: "https://github.com/settings/emails" };
const KEEPS_HAPPENING = "If it keeps happening, tell whoever runs this instance — their service log says why.";

const notThisTab = (provider: Provider): Failure => ({
  title: "This sign-in didn't start in this tab",
  body: `Signing in with ${PROVIDER_NAME[provider]} finishes only in the tab that started it. Sign in again from this tab.`,
  action: "login",
});

const pathOf = (returnTo: string | undefined): string | undefined => sameOriginPath(returnTo, window.location.origin)?.split(/[?#]/)[0];

// The query is dropped: it would resume the flow that just failed.
function settingsPageOf(returnTo: string | undefined): string {
  const path = pathOf(returnTo);
  return path?.startsWith("/settings/") ? path : SETTINGS_PAGE.security;
}

const inSettings = (returnTo: string): boolean => /^\/settings(\/|$)/.test(pathOf(returnTo) ?? "");

/** How a failure reads for the flow it ended: one started from Settings goes back there, a confirm-it's-you begun elsewhere back where it began. */
function failureFor(flow: Pick<PendingFlow, "purpose" | "back_to" | "back_label"> | null, provider: Provider, failed: Failure): Failure {
  if (flow?.purpose === "link") return { ...failed, title: `${PROVIDER_TITLE[provider]} wasn't connected`, action: "settings" };
  if (flow?.purpose !== "reverify") return failed;
  const title = "Couldn't confirm it's you";
  return flow.back_to ? { ...failed, title, action: "back", backLabel: flow.back_label } : { ...failed, title, action: "settings" };
}

function providerFailure(provider: Provider, error: string): Failure {
  const place = PROVIDER_PLACE[provider];
  return {
    title: `${capitalized(place)} didn't sign you in`,
    body: PROVIDER_ERRORS[error]?.(place) ?? "It sent you back without a sign-in.",
    action: Object.hasOwn(OPERATOR_ERRORS, error) ? "login" : "restart",
  };
}

const RELOADED = "The page reloaded before Sarati answered.";
const NO_ANSWER = "Sarati didn't answer.";

/** What this page shows for a flow whose answer never reached it, so nobody can say whether it finished: `why`, and where to look or start again. */
function interrupted(
  { purpose, back_to, back_label }: Pick<PendingFlow, "purpose" | "back_to" | "back_label">,
  provider: Provider,
  why: string,
): Failure {
  if (purpose === "link") {
    return {
      title: `Connecting ${PROVIDER_TITLE[provider]} was interrupted`,
      body: `${why} Settings shows whether ${PROVIDER_NAME[provider]} is connected.`,
      action: "settings",
    };
  }
  if (purpose === "reverify" && back_to) {
    return { title: "Confirming it's you was interrupted", body: `${why} Go back and try again.`, action: "back", backLabel: back_label };
  }
  if (purpose === "reverify") {
    return { title: "Confirming it's you was interrupted", body: `${why} Go back to Settings and try again.`, action: "settings" };
  }
  return { title: "This sign-in was interrupted", body: `${why} Sign in again.`, action: "start_again" };
}

/** A sign-in's state and binding, which let the tab that began it give it up. */
interface Answer {
  state: string;
  binding: string;
}

/** The flow this tab's callback took up, and the failure it showed for it — null while the service is still answering, when a sign-in also keeps its answer. */
interface Taken {
  flow: Pick<PendingFlow, "provider" | "purpose" | "return_to" | "invite_token" | "back_to" | "back_label">;
  failure: Failure | null;
  answer?: Answer;
}

function keepTaken(flow: Taken["flow"], failure: Failure | null, answer?: Answer): void {
  const { provider, purpose, return_to, invite_token, back_to, back_label } = flow;
  const kept = { flow: { provider, purpose, return_to, invite_token, back_to, back_label }, failure, ...(answer ? { answer } : {}) };
  try {
    window.sessionStorage.setItem(PROVIDER_CALLBACK_KEY, JSON.stringify(kept));
  } catch {
    // Without storage a reload says the flow began elsewhere.
  }
}

function isFailure(value: unknown): value is Failure {
  const f = value as Partial<Failure> | null;
  return (
    typeof f?.title === "string" &&
    typeof f.body === "string" &&
    (ACTIONS as readonly unknown[]).includes(f.action) &&
    (f.help === undefined || (f.help.href === GITHUB_EMAILS.href && f.help.label === GITHUB_EMAILS.label)) &&
    (f.withoutInvite === undefined || f.withoutInvite === true) &&
    (f.backLabel === undefined || typeof f.backLabel === "string")
  );
}

function isAnswer(value: unknown): value is Answer {
  const a = value as Partial<Answer> | null;
  return typeof a?.state === "string" && typeof a.binding === "string";
}

/** What this tab's callback last took up with `provider`, if anything. */
function readTaken(provider: Provider): Taken | null {
  try {
    const kept = JSON.parse(window.sessionStorage.getItem(PROVIDER_CALLBACK_KEY) ?? "null") as Partial<Taken> | null;
    const flow = kept?.flow;
    if (flow?.provider !== provider || !isFlowPurpose(flow.purpose) || typeof flow.return_to !== "string") return null;
    const invite = typeof flow.invite_token === "string" ? { invite_token: flow.invite_token } : {};
    const back =
      typeof flow.back_to === "string" && typeof flow.back_label === "string" ? { back_to: flow.back_to, back_label: flow.back_label } : {};
    const failure = isFailure(kept?.failure) ? kept.failure : null;
    return {
      flow: { provider, purpose: flow.purpose, return_to: flow.return_to, ...invite, ...back },
      failure,
      ...(failure === null && isAnswer(kept?.answer) ? { answer: kept.answer } : {}),
    };
  } catch {
    return null;
  }
}

function unconfirmedAddress(provider: Provider, detail: string, title = "This instance can't admit you"): Failure {
  if (provider === "github") {
    return {
      title: "GitHub hasn't verified your email",
      body: "Sarati signs you in with your GitHub account's primary email address once GitHub has verified it. Verify it at GitHub, then try again.",
      action: "restart",
      help: GITHUB_EMAILS,
    };
  }
  return {
    title,
    body: `${detail} Confirm your address at ${PROVIDER_PLACE[provider]}, or sign in there with an account whose address it has confirmed, then try again.`,
    action: provider === "oidc" ? "login" : "choose_account",
  };
}

async function accountExists(provider: Provider, err: api.ApiError): Promise<Failure> {
  const ways = (err.body as { ways_in?: unknown } | null)?.ways_in;
  if (provider === "oidc") {
    const passwords = await api.getLocalAuthStatus().then(
      (s) => s.enabled,
      () => null,
    );
    if (passwords === null) {
      return {
        title: "You already have an account",
        body: "An account with this email exists. Sign in to it another way, then connect single sign-on in Settings → Security, or ask an operator to connect it.",
        action: "login",
      };
    }
    return {
      title: "You already have an account",
      body: passwords
        ? "An account with this email exists. If it has a password, sign in with it, then connect single sign-on in Settings → Security. If it has none, ask an operator to connect single sign-on to it."
        : "An account with this email exists, and this instance has password sign-in off. Ask an operator to connect single sign-on to it.",
      action: passwords ? "password" : "login",
    };
  }
  const named = (Array.isArray(ways) ? ways : []).flatMap((way) =>
    way === "password" ? ["your password"] : isSignInProvider(way) ? [PROVIDER_NAME[way]] : [],
  );
  const exists = `An account with this ${PROVIDER_TITLE[provider]} account's email address exists`;
  const thenConnect = `then connect ${PROVIDER_TITLE[provider]} to sign in with it next time.`;
  if (named.length > 0) {
    return {
      title: "You already have an account",
      body: `${exists}. Sign in with ${orList(named)}, ${thenConnect}`,
      action: "sign_in_to_connect",
    };
  }
  const status = await api.getLocalAuthStatus().catch(() => null);
  const ask = status ? ownerAsk(status.enabled, false) : "help you sign in to it";
  if (status?.password_reset) {
    return {
      title: "You already have an account",
      body: `${exists}, with no way to sign in yet. Set its password with a code we email you, ${thenConnect}`,
      action: "set_password",
    };
  }
  return {
    title: "You already have an account",
    body: `${exists}, with no way to sign in yet. Ask an owner of this Sarati to ${ask}, ${thenConnect}`,
    action: "login",
  };
}

/** Whether strangers may make an account through `provider` here, so an unusable invite isn't called the only way in; null when the service didn't say. */
async function openTo(provider: Provider): Promise<boolean | null> {
  if (provider === "oidc") return false;
  return api.getLocalAuthStatus().then(
    (s) => s.open_signup?.includes(provider) === true,
    () => null,
  );
}

const NOT_ADMITTED = {
  open: {
    title: "This invite can't be used",
    body: "It expired, was already used, or was withdrawn. Ask whoever invited you for a new one.",
    action: "login",
  },
  closed: {
    title: "This instance is invite-only",
    body: "Accounts here are made through an invite. Ask an owner for an invite link, then open it to join.",
    action: "login",
  },
  unknown: {
    title: "No account was made",
    body: "If you opened an invite link, it expired, was already used, or was withdrawn. Ask whoever invited you, or an owner, for a new one.",
    action: "login",
  },
} satisfies Record<string, Failure>;

async function serviceFailure(provider: Provider, err: unknown): Promise<Failure> {
  const code = err instanceof api.ApiError ? err.code : undefined;
  const detail = err instanceof Error ? err.message : "Something went wrong. Try again.";
  const place = PROVIDER_PLACE[provider];
  switch (code) {
    case "oidc_disabled":
      return {
        title: `${PROVIDER_TITLE[provider]} isn't set up`,
        body: `This instance doesn't offer signing in with ${PROVIDER_NAME[provider]}.`,
        action: "login",
      };
    case "oidc_state_invalid":
      return {
        title: "This sign-in can't be finished",
        body: "It expired, was already used, or started in another tab.",
        action: "restart",
      };
    case "oidc_unavailable":
      return {
        title: `Can't reach ${place}`,
        body: `Sarati couldn't talk to it just now. ${KEEPS_HAPPENING}`,
        action: "restart",
      };
    case "oidc_token_rejected":
      return {
        title: "Sign-in couldn't be verified",
        body: `${capitalized(place)}'s answer didn't pass Sarati's checks. ${KEEPS_HAPPENING}`,
        action: "restart",
      };
    case "oidc_email_unverified":
      return unconfirmedAddress(provider, detail);
    case "github_email_scope_missing":
      return {
        title: "GitHub didn't share your email addresses",
        body: "Sarati reads your GitHub account's verified email addresses to sign you in. Try again and allow it, and check that your primary address is verified.",
        action: "restart",
        help: GITHUB_EMAILS,
      };
    case "oidc_domain_not_allowed":
      return {
        title: "This instance can't admit you",
        body: `${detail} Sign in at your identity provider with your work account, or sign out there first, then try again.`,
        action: "login",
      };
    case "oidc_email_missing":
      return {
        title: "This instance can't admit you",
        body: detail,
        action: provider === "oidc" ? "login" : "choose_account",
        ...(provider === "github" ? { help: GITHUB_EMAILS } : {}),
      };
    case "signup_closed": {
      if (ownAccountOf(err)) {
        return {
          title: "This invite can't be used",
          body: "It expired, was already used, or was withdrawn. You can still make an account of your own.",
          action: "login",
          withoutInvite: true,
        };
      }
      const open = await openTo(provider);
      if (open === null) return NOT_ADMITTED.unknown;
      return open ? NOT_ADMITTED.open : NOT_ADMITTED.closed;
    }
    case "email_domain_not_allowed":
    case "email_not_allowed":
      return {
        title: "This instance can't admit you",
        body: detail,
        action: provider === "oidc" ? "login" : "choose_account",
      };
    case "bot_check_failed":
      return {
        title: "We couldn't confirm you're a person",
        body: `New accounts here start with a quick check that you're a person, so no account was made. Continue with ${PROVIDER_NAME[provider]} again, and answer the check if it asks you.`,
        action: "bot_check",
      };
    case "bot_check_unavailable":
      return {
        title: "The check isn't working right now",
        body: `We can't confirm you're a person at the moment, so no account was made. Continue with ${PROVIDER_NAME[provider]} again in a few minutes.`,
        action: "bot_check",
      };
    case "invite_email_mismatch":
      return {
        title: "This invite is for someone else",
        body: detail,
        action: provider === "oidc" ? "login" : "choose_account",
        ...(ownAccountOf(err) ? { withoutInvite: true as const } : {}),
      };
    case "invite_email_unverified":
      return unconfirmedAddress(provider, detail, "This invite can't be matched to you");
    case "invite_needs_confirmed_email":
      return { title: "Confirm your email first", body: detail, action: needsConfirmedEmail(err)?.mailOn ? "confirm_email" : "login" };
    case "oidc_account_exists":
      return accountExists(provider, err as api.ApiError);
    case "oidc_identity_mismatch":
      return {
        title: "Couldn't confirm it's you",
        body: `${capitalized(place)} signed you in as someone other than the account connected to Sarati. Sign in there as that account, then try again.`,
        action: "settings",
      };
    case "oidc_not_linked":
      return { title: `${PROVIDER_TITLE[provider]} isn't connected`, body: detail, action: "login" };
    case "reverify_with_second_factor":
      return {
        title: "Couldn't confirm it's you",
        body: "This account has two-step verification on, so confirm it's you with a code from your authenticator app or a backup code instead.",
        action: "settings",
      };
    default:
      return { title: "Sign-in didn't finish", body: detail, action: "restart" };
  }
}

/** Where a sign-in lands once it has a session: the org an invite just joined, by a full reload, or where its flow was headed. */
function landSignedIn(grant: api.LocalSessionGrant | null, returnTo: string, navigate: (path: string) => void): void {
  if (grant?.joined_org_id) {
    api.setActiveOrgId(grant.joined_org_id);
    window.location.assign("/"); // scoping to a different org is a full reload (see useOrgs)
    return;
  }
  navigate(safeReturnTo(returnTo));
}

/** Send the provider's answer to the service and go where the flow was headed, or to the second step its account waits at; the failure to show otherwise, kept for a reload to show again. */
async function finish(
  provider: Provider,
  flow: PendingFlow | null,
  params: URLSearchParams,
  navigate: (path: string) => void,
  onStep: (step: KeptStep) => void,
): Promise<Failure | null> {
  const state = params.get("state");
  if (!flow?.state || flow.state !== state || flow.provider !== provider) {
    return failureFor(flow, provider, notThisTab(provider));
  }
  const kept = flow.purpose === "sign_in" ? { state: flow.state, binding: flow.binding } : undefined;
  keepTaken(flow, null, kept);
  const ended = await answer(provider, flow, params, navigate, onStep);
  if (!ended) return null;
  const shown = ended.failure;
  if (ended.answered) keepTaken(flow, shown);
  else if (kept && (await giveUp(provider, { flow, failure: null }, kept, shown, navigate)) === "signed_in") return null;
  return shown;
}

/** How a flow failed, and whether that was the service's own refusal — a request with no answer, or a bare status from in front of the service, may still have finished there. */
interface Ended {
  failure: Failure;
  answered: boolean;
}

/** `answer`, waited for {@link api.SIGN_IN_DEADLINE_MS} at most and never stopped, since it may still land. */
async function heard<T>(answer: Promise<T>): Promise<T> {
  const first = await atMost<{ value: T } | null>(answer.then((value) => ({ value })), api.SIGN_IN_DEADLINE_MS, null);
  if (!first) throw new Error(NO_ANSWER);
  return first.value;
}

async function answer(
  provider: Provider,
  flow: PendingFlow,
  params: URLSearchParams,
  navigate: (path: string) => void,
  onStep: (step: KeptStep) => void,
): Promise<Ended | null> {
  const state = params.get("state") ?? "";
  const code = params.get("code");
  const providerError = params.get("error");
  const iss = params.get("iss");
  if (providerError || !code) {
    return { failure: failureFor(flow, provider, providerFailure(provider, providerError ?? "")), answered: true };
  }
  try {
    const answer: api.ProviderAnswer = { code, state, binding: flow.binding, ...(iss ? { iss } : {}) };
    if (flow.purpose === "reverify") {
      // Gives up by itself, once it has had its turn and then its own time for an answer.
      await api.completeProviderReverify(provider, answer);
      forgetProviderCallback();
      toast.success("Confirmed it's you", inSettings(flow.return_to) ? "You can carry on in Settings." : undefined);
      navigate(safeReturnTo(flow.return_to));
      return null;
    }
    if (flow.purpose === "link") {
      // Renewed for before its time starts, so a slow renewal takes none of it.
      await api.getAuthToken();
      const { email } = await heard(api.completeProviderLink(provider, answer));
      forgetProviderCallback();
      dropConnectOffer(provider);
      toast.success(
        `${PROVIDER_TITLE[provider]} connected`,
        email ? `You can now sign in with ${PROVIDER_NAME[provider]} as ${email}.` : undefined,
      );
      navigate(safeReturnTo(flow.return_to));
      return null;
    }
    const signedIn = await api.completeProviderSignIn(provider, answer);
    forgetProviderCallback();
    if (api.isSecondFactorRequired(signedIn)) onStep(keepSecondFactorStep(signedIn, provider, flow.return_to));
    else landSignedIn(signedIn, flow.return_to, navigate);
    return null;
  } catch (err) {
    if (!(err instanceof api.ApiError)) {
      const why = err instanceof api.LeftMeanwhile ? `${err.title}.` : NO_ANSWER;
      return { failure: interrupted(flow, provider, why), answered: false };
    }
    return { failure: failureFor(flow, provider, await serviceFailure(provider, err)), answered: err.code !== undefined };
  }
}

/** A reload that came before the service answered: a sign-in is given up, carrying on in the session this browser holds, if any. */
async function resume(provider: Provider, taken: Taken, navigate: (path: string) => void): Promise<Failure | null> {
  const shown = interrupted(taken.flow, provider, RELOADED);
  if (!taken.answer) return shown;
  return (await giveUp(provider, taken, taken.answer, shown, navigate)) === "signed_in" ? null : shown;
}

/** Give up a sign-in whose answer never reached this tab, ending any session it opened but the one this browser holds: once the service took the give-up, carry on in that one or keep `shown` — till then, or while it is unknown whether this browser holds one, the answer stays kept, so the next try gives it up again. */
async function giveUp(
  provider: Provider,
  taken: Taken,
  answer: Answer,
  shown: Failure,
  navigate: (path: string) => void,
): Promise<"signed_in" | "given_up" | "unanswered"> {
  try {
    const held = await resumeSession();
    if (held === "unknown") return "unanswered";
    await api.abandonProviderSignIn(provider, { ...answer, keepSessionId: held === "held" ? localSessionId() : null });
    if (held === "held") {
      forgetProviderCallback();
      navigate(safeReturnTo(taken.flow.return_to));
      return "signed_in";
    }
    keepTaken(taken.flow, shown);
    return "given_up";
  } catch {
    return "unanswered";
  }
}

/** Where a provider sends the person back: finishes the flow this tab started with it, or says why it can't. */
export default function ProviderCallback({ provider }: { provider: Provider }) {
  const router = useRouter();
  const [failure, setFailure] = useState<Failure | null>(null);
  const [step, setStep] = useState<{ kept: KeptStep; restored: boolean } | null>(null);
  // Each failure remounts its heading and message, so focus and the announcement follow a repeat of the same one.
  const [shown, setShown] = useState(0);
  const [restarting, setRestarting] = useLeavingState();
  const [checking, setChecking] = useState(false);
  const { status, error: statusError } = useLocalAuthStatus();
  const check = useClickCheck(provider === "oidc" ? null : status, "sign_up");
  const flow = useRef<Taken["flow"] | null>(null);
  // The code is single use: StrictMode's second mount must not send it again.
  const started = useRef(false);

  const show = (failed: Failure) => {
    setFailure(failed);
    setShown((n) => n + 1);
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const params = new URLSearchParams(window.location.search);
    window.history.replaceState(null, "", window.location.pathname);
    const navigate = (path: string) => router.replace(path);
    // A reload in the middle of a second step takes it up again, before any flow it might seem to have interrupted.
    const kept = params.has("state") ? null : keptSecondFactorStep([provider]);
    if (kept) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- read from this tab's storage, which the prerender has not got
      setStep({ kept, restored: true });
      return;
    }
    const pending = takePending();
    const reloaded = params.has("state") ? null : readTaken(provider);
    flow.current = reloaded?.flow ?? pending;
    const settled = reloaded
      ? reloaded.failure
        ? Promise.resolve(reloaded.failure)
        : resume(provider, reloaded, navigate)
      : finish(provider, pending, params, navigate, (answered) => setStep({ kept: answered, restored: false }));
    void settled.then((failed) => {
      if (failed) show(failed);
    });
  }, [provider, router]);

  const act = async (action: Action) => {
    const unsettled = readTaken(provider);
    if (unsettled?.answer && failure) {
      setRestarting(true);
      const settled = await giveUp(provider, unsettled, unsettled.answer, failure, (path) => router.replace(path));
      setRestarting(false);
      if (settled === "signed_in") return;
      if (settled === "unanswered") return show(failure);
    }
    const returnTo = flow.current?.return_to ?? "/";
    const invite = flow.current?.invite_token;
    if (!RESTARTS.has(action)) forgetProviderCallback();
    if (action === "settings") return router.replace(settingsPageOf(flow.current?.return_to));
    if (action === "back") return router.replace(safeReturnTo(flow.current?.back_to ?? returnTo));
    if (action === "login") return router.replace("/login");
    if (action === "confirm_email") return router.replace(`/login?redirect_url=${encodeURIComponent(confirmEmailHref(invite))}`);
    if (action === "bot_check") return router.replace(invite ? returnTo : "/login");
    if (action === "sign_in_to_connect" || action === "password" || action === "set_password") {
      if (action !== "password") offerConnect(provider);
      const next = invite ? returnTo : SETTINGS_PAGE.security;
      return router.replace(action === "set_password" ? resetHrefFor(next) : `/login?redirect_url=${encodeURIComponent(next)}`);
    }
    setRestarting(true);
    // As on the screen that began it: only a sign-in that could make an account passes the check.
    const couldMakeAccount = Boolean(invite) || (status?.open_signup ?? []).some((door) => door === provider);
    try {
      setChecking(couldMakeAccount && Boolean(check.slot));
      const botToken = couldMakeAccount ? await check.run() : null;
      setChecking(false);
      await beginProviderFlow(provider, {
        purpose: "sign_in",
        returnTo,
        inviteToken: invite,
        chooseAccount: action === "choose_account",
        ...(botToken ? { botToken } : {}),
      });
    } catch (err) {
      setChecking(false);
      const failed = await serviceFailure(provider, err);
      if (flow.current) keepTaken(flow.current, failed);
      show(failed);
      setRestarting(false);
    }
  };

  if (step) {
    const returnTo = step.kept.returnTo ?? "/";
    return (
      <AuthShell title="Two-step verification">
        <SecondFactorStep
          key={step.kept.token}
          step={step.kept}
          restored={step.restored}
          onSignedIn={(grant) => landSignedIn(grant, returnTo, (path) => router.replace(path))}
          backHref={signInHrefFor(safeReturnTo(returnTo))}
        />
      </AuthShell>
    );
  }

  if (!failure) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-4" style={{ background: "var(--orchestr-surface)" }}>
        <SaratiLoader size={48} />
        <p className="text-sm m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
          Finishing sign-in...
        </p>
      </div>
    );
  }

  const restarts = RESTARTS.has(failure.action);
  const label = () => {
    if (checking) return "Checking you're a person...";
    if (restarting) return "Redirecting...";
    return failure.action === "back" && failure.backLabel ? failure.backLabel : actionLabel(failure.action, provider);
  };

  return (
    <AuthShell title={failure.title}>
      <AuthHeading key={`heading-${shown}`} title={failure.title} subtitle={PROVIDER_TITLE[provider]} focus />
      <p key={`body-${shown}`} role="alert" className="text-[13px] text-center leading-relaxed m-0 mb-6" style={{ color: "var(--orchestr-ink-muted)" }}>
        {failure.body}
      </p>
      <Button
        variant="secondary"
        className="w-full"
        disabled={restarting || (restarts && !status && !statusError)}
        onClick={() => act(failure.action)}
      >
        {label()}
      </Button>
      <ClickCheckSlot check={check} />
      {failure.withoutInvite && (
        <p className="text-center text-xs mt-4 m-0">
          <Link
            href="/signup"
            onClick={forgetProviderCallback}
            className="underline underline-offset-2"
            style={{ color: "var(--orchestr-ink-muted)" }}
          >
            Continue without the invite
          </Link>
        </p>
      )}
      {failure.help && (
        <p className="text-center text-xs mt-4 m-0">
          <a
            href={failure.help.href}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-2"
            style={{ color: "var(--orchestr-ink-muted)" }}
          >
            {failure.help.label}
          </a>
        </p>
      )}
    </AuthShell>
  );
}
