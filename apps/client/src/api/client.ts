import { dropRenewal, dueForRefresh, onceNoneActs, refreshSession, type Renew, type Renewal, whileNoneRenews } from "@/api/session";
import { sseFrames } from "@/api/sse";
import { apiBaseUrl } from "@/lib/config";
import type { DryRunMarker } from "@/lib/dryRun";
import { clearLocalSession, localSessionMethod, readLocalSession, sameAccount, writeLocalSession } from "@/lib/localSession";
import { givePageTo, itsPersonLeft, yieldsTo } from "@/lib/pageAccount";
import { forgetResets } from "@/lib/resetEmail";
import { sameOriginPath, signInHrefFor } from "@/lib/returnTo";
import { forgetSecondFactorStep } from "@/lib/secondFactor";
import { announceSessionsChanged, announceSigningOut, onSessionsChanged, onSigningOut, tellOtherTabs } from "@/lib/sessionsChanged";
import { forgetProviderCallback } from "@/lib/signInProviders";

// Resolved in @/lib/config, which fails a production build when NEXT_PUBLIC_API_URL is unset.
const API_BASE = apiBaseUrl + "/api";

// ─── Active organization (tenancy scope) ───
// Sent as X-Org-Id; personal org is stored as null (no header) so a stale selection heals by clearing.
const ACTIVE_ORG_KEY = "orchestr:active-org";

let activeOrgId: string | null | undefined; // undefined = not read from storage yet

export function getActiveOrgId(): string | null {
  if (activeOrgId === undefined) {
    activeOrgId =
      typeof window === "undefined"
        ? null
        : window.localStorage.getItem(ACTIVE_ORG_KEY);
  }
  return activeOrgId;
}

const activeOrgListeners = new Set<(id: string | null) => void>();

/** Hear of every change to the workspace requests go to; answers how to stop. */
export function onActiveOrgChange(listener: (id: string | null) => void): () => void {
  activeOrgListeners.add(listener);
  return () => void activeOrgListeners.delete(listener);
}

export function setActiveOrgId(id: string | null): void {
  const changed = getActiveOrgId() !== id;
  if (typeof window !== "undefined") {
    if (id) window.localStorage.setItem(ACTIVE_ORG_KEY, id);
    else window.localStorage.removeItem(ACTIVE_ORG_KEY);
  }
  activeOrgId = id;
  if (changed) activeOrgListeners.forEach((listener) => listener(id));
}

/** The bearer token for this request: this browser's session, renewed when it is about to lapse, or null when signed out. */
export async function getAuthToken(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  const local = readLocalSession();
  if (!local) return null;
  return dueForRefresh() ? renewedOr(local) : local;
}

// Renewed ahead of its lapse: until the service can answer, the token still in hand is used.
async function renewedOr(local: string): Promise<string | null> {
  const renewal = await refreshSession(local);
  if (renewal.kind === "renewed") return renewal.token;
  return renewal.kind === "ended" ? null : local;
}

/** Who a request is sent as, and in which workspace. */
export interface Sender {
  /** The bearer token, null when signed out. */
  token: string | null;
  /** The workspace, null for personal. */
  orgId: string | null;
}

/** The sender a request made now would carry, for a decision sent later as it was made. */
export async function currentSender(): Promise<Sender> {
  const orgId = getActiveOrgId();
  return { token: await getAuthToken(), orgId };
}

async function senderFor(config: RequestConfig): Promise<Sender> {
  const sender = config.renew ? { token: readLocalSession(), orgId: getActiveOrgId() } : await currentSender();
  return config.workspace === undefined ? sender : { ...sender, orgId: config.workspace };
}

// Its account may hold a newer token by now, the service having given up the one it was made with.
function asHeldNow(decided: Sender): Sender {
  const held = readLocalSession();
  return held && decided.token && sameAccount(held, decided.token) ? { ...decided, token: held } : decided;
}

/** Never settles: for what must not go on, or say it failed, on a page about to load again. */
const forever = () => new Promise<never>(() => undefined);

/** Goes on only while `token` is this page's own person's: once it is another's nothing is sent, and what waits never hears, as the page loads again ({@link yieldsTo}). */
async function onlyAsThisPage(token: string | null): Promise<void> {
  if (yieldsTo(token)) await forever();
}

async function senderHeaders({ token, orgId }: Sender): Promise<Record<string, string>> {
  await onlyAsThisPage(token);
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(orgId ? { "X-Org-Id": orgId } : {}),
  };
}

const SIGN_OUT_UNCONFIRMED = "Sarati didn't confirm it, so this device is still signed in. Try again in a moment.";

// The service ends it by its refresh cookie, so a lapsed token needs no renewal first; a 401 says nothing here can resume it.
async function endThisSession(token: string): Promise<void> {
  const res = await fetch(`${API_BASE}/auth/session/sign-out`, {
    method: "POST",
    credentials: "include",
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => null);
  if (!res) throw new Error(`Can't reach the Sarati server. ${SIGN_OUT_UNCONFIRMED}`);
  if (res.ok || res.status === 401) return;
  const body: unknown = await res.json().catch(() => null);
  throw new ApiError(SIGN_OUT_UNCONFIRMED, res.status, errorCodeOf(body), body);
}

/** End this browser's session and go to `landOn`, a page of ours that signs people in, with `signed_out` when their provider may not have; rejects, keeping it, when the service did not confirm it ended. */
export async function signOut(landOn = "/login"): Promise<void> {
  if (typeof window === "undefined") return;
  if (!readLocalSession()) {
    window.location.assign(landOn);
    return;
  }
  const viaSso = localSessionMethod() === "oidc";
  // As it is once no other tab is giving it a new id and cookie, which alone would end it then.
  const end = async () => {
    // Their session stays, and this page's person has nothing left here to end.
    if (yieldsTo(readLocalSession())) return;
    // Before the service is asked, so an act's answer that still lands brings the cookie this ends.
    announceSigningOut();
    const held = readLocalSession();
    if (held) await endThisSession(held);
  };
  await onceNoneActs(end);
  if (itsPersonLeft()) return;
  forgetThisAccount();
  tellOtherTabs();
  window.location.assign(viaSso ? `${landOn}?signed_out=1` : landOn);
}

// Human-readable message out of any backend/proxy error shape: `detail` string or array, `message`, `error`.
function extractErrorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === "object") {
    const b = body as { detail?: unknown; message?: unknown; error?: unknown };
    if (typeof b.detail === "string" && b.detail) return b.detail;
    if (Array.isArray(b.detail)) {
      const msgs = b.detail
        .map((d) =>
          d && typeof d === "object" ? (d as { msg?: string }).msg : null,
        )
        .filter(Boolean);
      if (msgs.length) return msgs.join("; ");
    }
    if (typeof b.message === "string" && b.message) return b.message;
    if (typeof b.error === "string" && b.error) return b.error;
  }
  return fallback;
}

/** Error carrying the HTTP `status`, the service's machine-readable `code`, and the full parsed `body`. */
export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly body?: unknown;
  /** The seconds the answer's `Retry-After` asks the caller to wait. */
  readonly retryAfterS?: number;
  constructor(message: string, status: number, code?: string, body?: unknown, retryAfterS?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.body = body;
    this.retryAfterS = retryAfterS;
  }
}

/** Whether what was asked for is no longer there. */
export const isGone = (e: unknown): boolean => e instanceof ApiError && e.status === 404;

/** Whether the service itself says there is no such workflow for this person: a proxy with no service behind it answers 404 too. */
export const isWorkflowGone = (e: unknown, workflowId: string): boolean =>
  isGone(e) && (e as ApiError).message === `Workflow ${workflowId} not found`;

/** No {@link ApiError}: this browser left the account a request was made for before its answer came, so nobody here knows whether it was done. */
export class LeftMeanwhile extends Error {
  readonly title: string;
  readonly body: string;
  constructor(title: string, next: string) {
    const body = `This may have gone through. ${next}`;
    super(`${title}. ${body}`);
    this.name = "LeftMeanwhile";
    this.title = title;
    this.body = body;
  }
}

const retryAfterIn = (res: Response): number | undefined => {
  const seconds = Number(res.headers.get("Retry-After") ?? Number.NaN);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
};

/**
 * A 401 answers "this request was not authenticated" — which is not the same as "your session is
 * dead". Signing the user out is destructive and unrecoverable-in-place, so it is reserved for the
 * codes that actually say the stored credential will never work again. A 401 we caused (no token
 * attached) or the server caused (a misconfiguration) must leave the session alone: clearing it
 * would destroy a working credential, and /login could not sign them back in anyway.
 *
 * When the credential IS dead the session is dropped BEFORE the redirect, or /login re-authenticates
 * with the dead token and bounces straight back; sign-in then returns to the page it left. A session
 * this browser took up since the refused request was sent is left alone too.
 */
function handleUnauthorized(code: string | undefined, sent: string | null): void {
  const held = readLocalSession();
  if (held && sent && held !== sent) return;
  // `no_credentials` with a session in hand means we failed to attach it — our bug, not their
  // session's. With no session in hand the user simply is not signed in, so /login is the answer.
  if (code === "no_credentials") {
    if (held) return;
  } else if (code === "provisioning_failed") {
    return;
  }
  clearLocalSession();
  if (typeof window !== "undefined") {
    const { pathname, search } = new URL(window.location.href);
    const back = sameOriginPath(pathname + search, window.location.origin);
    window.location.assign(signInHrefFor(back && !back.startsWith("/login") ? back : "/"));
  }
}

/** The caller's bearer token and, for a team workspace, its X-Org-Id; the personal workspace sends none. */
export async function sessionHeaders(): Promise<Record<string, string>> {
  return senderHeaders(await currentSender());
}

const UNREACHABLE = "Can't reach the Sarati server. Check your connection, or try again in a moment.";

async function send(path: string, options: RequestInit | undefined, sender: Sender): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(await senderHeaders(sender)),
    ...(options?.headers as Record<string, string>),
  };
  let bringsSession = false;
  try {
    // `include`, so a sign-in served from another origin of this site can set its refresh cookie.
    const res = await fetch(`${API_BASE}${path}`, { ...options, headers, credentials: "include" });
    bringsSession = itsPersonLeft() && (await opensSession(res));
    return res;
  } catch (e) {
    // fetch() rejects with a bare TypeError when the server is unreachable.
    if (e instanceof TypeError) {
      throw new Error(UNREACHABLE);
    }
    throw e;
  } finally {
    // An answer still on its way as the page loads again would flash an error, or go to sign-in over that load; one that brings a session is heard all the same, to be taken up or ended.
    if (itsPersonLeft() && !bringsSession) await forever();
  }
}

// Its cookie is this browser's by now, whatever becomes of the answer.
const opensSession = async (res: Response): Promise<boolean> =>
  Boolean(((await res.clone().json().catch(() => null)) as Partial<SessionGrant> | null)?.session_expires_at);

// The renewal had no answer for now, so the session is kept and the request reports why.
function renewalFailed(renewal: Extract<Renewal, { kind: "unavailable" }>): Error {
  if (renewal.status === null) return new Error(UNREACHABLE);
  const code = errorCodeOf(renewal.body);
  return new ApiError(
    extractErrorMessage(renewal.body, `API error ${renewal.status}`),
    renewal.status,
    code,
    renewal.body,
  );
}

function errorCodeOf(body: unknown): string | undefined {
  const rawCode = body && typeof body === "object" ? (body as { code?: unknown }).code : undefined;
  return typeof rawCode === "string" ? rawCode : undefined;
}

/** How a request is sent, beyond what `fetch` takes. */
export interface RequestConfig {
  /** Sign-in calls set false: their 401 IS the answer, and bouncing would wipe the form's error. */
  redirectOn401?: boolean;
  /** Sends as this sender, by its account's token of now, instead of the live session and workspace; its 401 says nothing about the live session. */
  as?: Sender;
  /** Sends in this workspace instead of the active one, null for personal, still renewing the live session. */
  workspace?: string | null;
  /** Sends the token in hand and renews by this only once it is refused, for a request sent {@link whileNoneRenews}, which asked for a renewal before its turn. */
  renew?: Renew;
}

/** The service's refusals of an access token itself, made before any handler runs, so a request answered one did nothing and is safe to send again whatever it does (constitution row 30). */
const REFUSED_AT_THE_DOOR = new Set(["token_expired", "token_rejected"]);

const RENEWED_ELSEWHERE = "Your sign-in was just renewed in another tab, so this didn't go through. Try again.";
const ANOTHER_ACCOUNT = "This browser is signed in to another account now, so this didn't go through. Reload the page.";

const refusalOf = async (res: Response) => errorCodeOf(await res.clone().json().catch(() => null));

// The token to send a request refused by `code` again with; null when the refusal stands.
async function tokenToRetryWith(code: string | undefined, sent: string, renew: Renew): Promise<string | null> {
  const atTheDoor = code !== undefined && REFUSED_AT_THE_DOOR.has(code);
  if (!atTheDoor && code !== "session_ended") return null;
  const renewal = await renew(sent);
  if (renewal.kind === "unavailable") throw renewalFailed(renewal);
  if (renewal.kind === "ended" || renewal.token === sent) return null;
  if (!sameAccount(renewal.token, sent)) {
    await onlyAsThisPage(renewal.token);
    throw new ApiError(ANOTHER_ACCOUNT, 401);
  }
  if (!atTheDoor) throw new ApiError(RENEWED_ELSEWHERE, 401);
  return renewal.token;
}

/** The service's answer, whatever its status, to a request with auth and org headers: sent once more when its access token was refused and this browser holds or can renew to a newer one, and signing out when the session here is over. For sibling API modules that read a refusal their own way. */
export async function answerTo(path: string, options?: RequestInit, config: RequestConfig = {}): Promise<Response> {
  let sender = config.as ? asHeldNow(config.as) : await senderFor(config);
  let res = await send(path, options, sender);
  if (res.status === 401 && sender.token) {
    const token = await tokenToRetryWith(await refusalOf(res), sender.token, config.renew ?? refreshSession);
    if (token) {
      sender = { ...sender, token };
      res = await send(path, options, sender);
    }
  }
  if (res.status === 401 && config.redirectOn401 !== false && !config.as) {
    handleUnauthorized(await refusalOf(res), sender.token);
  }
  return res;
}

/** Shared fetch: {@link answerTo}'s answer read as `T`, or an ApiError. Exported for sibling API modules. */
export async function request<T>(path: string, options?: RequestInit, config?: RequestConfig): Promise<T> {
  const res = await answerTo(path, options, config);
  if (!res.ok) {
    const body = await res.json().catch(() => ({ detail: res.statusText }));
    throw new ApiError(
      extractErrorMessage(body, `API error ${res.status}`),
      res.status,
      errorCodeOf(body),
      body,
      retryAfterIn(res),
    );
  }
  // Tolerate bodyless 2xx (204s): res.json() would reject on an empty body.
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** `send`'s answer, or the server counted as unreachable once `ms` go by without one; the request is then given up. */
async function answeredWithin<T>(ms: number, send: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = AbortSignal.timeout(ms);
  try {
    return await send(deadline);
  } catch (e) {
    throw deadline.aborted && !(e instanceof ApiError) ? new Error(UNREACHABLE) : e;
  }
}

// ─── Auth Types ───

export interface AuthUser {
  id: string;
  email: string;
  name: string;
}

/** A sign-in provider this instance can offer: Google, GitHub, or its own single sign-on. */
export type SignInProvider = "google" | "github" | "oidc";

/** A door a stranger may make an account through on an instance open to sign-up. */
export type OpenSignUpDoor = "password" | "google" | "github";

/** Whether the account signs in with a provider, and as which address. */
export interface ProviderLink {
  connected: boolean;
  email: string | null;
}

/** Whether the account asks for a code from an authenticator app after its first factor, and how many of its backup codes are unused. */
export interface TwoStepState {
  on: boolean;
  backup_codes_left: number;
}

/** How this account can sign in: its password, each provider the instance offers, and its two-step verification. */
export interface SignInMethods {
  password: boolean;
  providers: Partial<Record<SignInProvider, ProviderLink>>;
  two_step: TwoStepState;
}

/** Signs in only through this instance's identity provider, which sets its address at each sign-in and stays its only way in, as the service's `followsProviderSql` reads it. */
export const followsProvider = (signIn: SignInMethods): boolean => !signIn.password && signIn.providers.oidc?.connected === true;

export interface MeResponse {
  user: AuthUser;
  /** Whether the account's address is confirmed: only a confirmed one is ever emailed a reset. */
  email_verified: boolean;
  /** Whether an invite vouched for the address while this Sarati sent no email, and the account has not confirmed it since. */
  email_vouched: boolean;
  sign_in: SignInMethods;
}

// ─── Auth API Functions ───

export async function authMe(): Promise<MeResponse> {
  return request("/auth/me");
}

// ─── Profile: the signed-in account's name and email ───

/** Mirrors the service's longest name, so a form can refuse a longer one before submitting. */
export const MAX_NAME_LENGTH = 80;

/** Rename the signed-in account; answers the name as the service saved it. */
export function renameAccount(name: string): Promise<{ name: string }> {
  return request("/account/profile", { method: "PATCH", body: JSON.stringify({ name }) });
}

/** Email a code to `newEmail` that moves the signed-in account there, the same answer whether or not another account holds it; 403 `reauth_required` until it's confirmed it's you. */
export function requestEmailChange(newEmail: string): Promise<PendingSignUp> {
  return request("/account/email", { method: "POST", body: JSON.stringify({ new_email: newEmail }) });
}

/** Email an email change's code again; the one before it stops working. */
export function resendEmailChange(challengeId: string): Promise<PendingSignUp> {
  return request("/account/email/resend", { method: "POST", body: JSON.stringify({ challenge_id: challengeId }) });
}

/** Move the signed-in account to the address its emailed code proves; every device stays signed in. */
export function verifyEmailChange(challengeId: string, code: string): Promise<{ email: string }> {
  return request("/account/email/verify", { method: "POST", body: JSON.stringify({ challenge_id: challengeId, code }) });
}

// ─── Account deletion ───

/** Why the account cannot be deleted yet. */
export interface DeletionBlocker {
  code: "last_owner" | "stranded_connections" | "last_account";
  org_id: string | null;
  org_name: string | null;
  message: string;
}

/** What deleting the caller's account would do, and what stops it. */
export interface AccountDeletionPreview {
  email: string;
  own_workspaces: Array<{ org_id: string; name: string; personal: boolean; workflows: number; connections: number }>;
  leaves: Array<{ org_id: string; name: string; role: string; workflows: number; passes_to: string | null }>;
  blockers: DeletionBlocker[];
  reauth_required: boolean;
}

export function previewAccountDeletion(): Promise<AccountDeletionPreview> {
  return request("/account/deletion");
}

/** Deletes the caller's account; `confirmEmail` must be its email. */
export function deleteAccount(confirmEmail: string): Promise<void> {
  return request("/account/deletion", { method: "POST", body: JSON.stringify({ confirm_email: confirmEmail }) });
}

// The next account on this browser must inherit neither an org it can't read, an address this one began a reset for, nor a provider flow or second step it began.
function forgetThisAccount(): void {
  clearLocalSession();
  setActiveOrgId(null);
  forgetResets();
  forgetProviderCallback();
  forgetSecondFactorStep();
}

/** Ends this browser's session after its account is deleted, without the sign-in redirect. */
export function forgetDeletedSession(): void {
  forgetThisAccount();
}

// ─── Local email + password auth ───
// Password registration is never open: the instance's FIRST account, or an invite, proven by an emailed code when the instance sends mail.

/** Mirrors the service's minimum, so the form can refuse a short password before submitting. */
export const MIN_PASSWORD_LENGTH = 12;

/** Mirrors the service's maximum, so the form can refuse a long password before submitting. */
export const MAX_PASSWORD_LENGTH = 200;

/** Why this instance sends no email for now, as a refused code names it, and the seconds until it tries again. */
export interface EmailPause {
  code: "mail_daily_limit_reached" | "mail_monthly_limit_reached" | "mail_unavailable";
  retry_after_s: number;
}

export interface LocalAuthStatus {
  /** This instance offers email + password sign-in at all. */
  enabled: boolean;
  /** True only while the instance has zero users — the first-run window. */
  awaiting_bootstrap: boolean;
  /** The providers this instance offers, in the order its sign-in screen shows them. */
  providers: SignInProvider[];
  /** The doors a stranger may make an account through, where the instance is open to sign-up; empty where it takes invites only. */
  open_signup?: OpenSignUpDoor[];
  /** Whether only addresses at some domains may make an account through those doors; which ones is never said. */
  open_signup_narrowed?: boolean;
  /** The Cloudflare Turnstile widget a sign-up, a provider sign-in and a reset request pass, or null where there is none. */
  bot_check?: { site_key: string } | null;
  /** This instance sends email, so an invite is emailed to the person it names and a sign-up through one confirms its address with an emailed code. */
  email_delivery: boolean;
  /** A forgotten password can be reset by a code emailed to the account: passwords are on and the instance sends mail. */
  password_reset: boolean;
  /** The instance's terms of use, present only when it links one. */
  terms_url?: string;
  /** The instance's privacy policy, present only when it links one. */
  privacy_policy_url?: string;
}

/** An access token, when it lapses, and when its session ends; the response also sets the session's refresh cookie. */
export interface SessionGrant {
  token: string;
  expires_at: string;
  session_expires_at: string;
}

export interface LocalSessionGrant extends SessionGrant {
  user: AuthUser;
  /** Set when the sign-in also accepted an org invite. */
  joined_org_id?: string;
}

/** A sign-in of an account with two-step verification on, waiting for its second factor: no session yet, and nothing about the account. */
export interface SecondFactorRequired {
  second_factor_required: true;
  second_factor_token: string;
  /** Seconds the step can still be finished in. */
  expires_in: number;
  expires_at: string;
}

/** What a door that signs in answers: the session it opened, or the second-factor step its account waits at. */
export type SignInAnswer = LocalSessionGrant | SecondFactorRequired;

export const isSecondFactorRequired = (answer: SignInAnswer | PendingSignUp): answer is SecondFactorRequired =>
  "second_factor_required" in answer;

/** A second factor: a code from the account's authenticator app, or one of its backup codes. */
export type SecondFactor = { totp: string } | { backup_code: string };

// A step sets no session here: a stored placeholder would pass the presence-only route gate.
function landSignIn(answer: SignInAnswer): SignInAnswer {
  return isSecondFactorRequired(answer) ? answer : persistGrant(answer);
}

const SIGNED_OUT: Sender = { token: null, orgId: null };

/** How long the service may take to say what sign-in it offers, to read or accept an invite, or to give up a sign-in, before it counts as unreachable. */
export const ANSWER_DEADLINE_MS = 10_000;

/** How long a sign-in, sign-up or confirmation may take: the service itself waits up to 10 seconds for each answer from a provider or the bot check. */
export const SIGN_IN_DEADLINE_MS = 20_000;

/** Unauthenticated: what sign-in this instance offers; sent signed out, so it never waits on a session's renewal. */
export async function getLocalAuthStatus(): Promise<LocalAuthStatus> {
  return answeredWithin(ANSWER_DEADLINE_MS, (signal) => request("/auth/local/status", { signal }, { as: SIGNED_OUT }));
}

/** Unauthenticated: whether this instance's email is paused — its provider's limit is spent, or the provider is down — so no code can be sent until it ends; null while it sends. */
export async function getEmailPause(): Promise<EmailPause | null> {
  return (await request<{ email_paused: EmailPause | null }>("/auth/local/email-pause", undefined, { redirectOn401: false }))
    .email_paused;
}

/** Sign in with email + password. Persists the session it opens; an account with two-step on answers its second-factor step instead. */
export async function localLogin(email: string, password: string): Promise<SignInAnswer> {
  return landSignIn(
    await request<SignInAnswer>(
      "/auth/local/login",
      { method: "POST", body: JSON.stringify({ email, password }) },
      { redirectOn401: false },
    ),
  );
}

/** Finish a sign-in waiting at its second-factor step with `factor`. Persists the session. */
export async function completeSecondFactor(token: string, factor: SecondFactor): Promise<LocalSessionGrant> {
  return persistGrant(
    await request<LocalSessionGrant>(
      "/auth/session/second-factor",
      { method: "POST", body: JSON.stringify({ second_factor_token: token, ...factor }) },
      { redirectOn401: false },
    ),
  );
}

/** A sign-up, reset or email change waiting for the 6-digit code emailed to its address — the same answer whether or not the address has an account. */
export interface PendingSignUp {
  challenge_id: string;
  /** Seconds until the code may be sent again. */
  resend_after: number;
  /** Seconds the code just sent works for. */
  expires_in: number;
  /** How many more times it may be sent. */
  resends_left: number;
}

export const isPendingSignUp = (answer: SignInAnswer | PendingSignUp): answer is PendingSignUp =>
  "challenge_id" in answer;

/** Create an account — first-run bootstrap, or against an invite token. Persists the session it opens; an instance that sends mail answers an invite sign-up with the code step instead. */
export async function localRegister(body: {
  email: string;
  password: string;
  name?: string;
  invite_token?: string;
  bot_token?: string;
}): Promise<SignInAnswer | PendingSignUp> {
  const answer = await answeredWithin(SIGN_IN_DEADLINE_MS, (signal) =>
    request<SignInAnswer | PendingSignUp>(
      "/auth/local/register",
      { method: "POST", body: JSON.stringify(body), signal },
      { redirectOn401: false },
    ),
  );
  return isPendingSignUp(answer) ? answer : landSignIn(answer);
}

/** Open the account a sign-up's emailed code proves. Persists the session. */
export async function verifySignUp(challengeId: string, code: string): Promise<SignInAnswer> {
  return landSignIn(
    await answeredWithin(SIGN_IN_DEADLINE_MS, (signal) =>
      request<SignInAnswer>(
        "/auth/local/register/verify",
        { method: "POST", body: JSON.stringify({ challenge_id: challengeId, code }), signal },
        { redirectOn401: false },
      ),
    ),
  );
}

/** Email a sign-up's code again; the one before it stops working. */
export async function resendSignUpCode(challengeId: string): Promise<PendingSignUp> {
  return request(
    "/auth/local/register/resend",
    { method: "POST", body: JSON.stringify({ challenge_id: challengeId }) },
    { redirectOn401: false },
  );
}

/** Email a reset code to `email`'s account; every address gets the same answer. */
export async function requestPasswordReset(email: string, botToken?: string): Promise<PendingSignUp> {
  return request(
    "/auth/local/password-reset",
    { method: "POST", body: JSON.stringify({ email, ...(botToken ? { bot_token: botToken } : {}) }) },
    { redirectOn401: false },
  );
}

/** Email a reset's code again; the one before it stops working. */
export async function resendPasswordReset(challengeId: string): Promise<PendingSignUp> {
  return request(
    "/auth/local/password-reset/resend",
    { method: "POST", body: JSON.stringify({ challenge_id: challengeId }) },
    { redirectOn401: false },
  );
}

/** Set the new password a reset's emailed code allows, signing out every other device. Persists the session it opens; an account with two-step on answers its second-factor step instead. */
export async function completePasswordReset(
  challengeId: string,
  code: string,
  newPassword: string,
): Promise<SignInAnswer> {
  return landSignIn(
    await request<SignInAnswer>(
      "/auth/local/password-reset/complete",
      { method: "POST", body: JSON.stringify({ challenge_id: challengeId, code, new_password: newPassword }) },
      { redirectOn401: false },
    ),
  );
}

/** Change the signed-in account's password with its current one, or add a first one; without a current password the session must have proved who it is recently. */
export async function changePassword(body: { current_password?: string; new_password: string }): Promise<void> {
  await endingOthers("/account/password", { method: "POST", body: JSON.stringify(body) });
}

const signedOutMeanwhile = () => new LeftMeanwhile("This browser signed out before Sarati answered", "Sign in to check.");
const anotherAccountMeanwhile = () =>
  new LeftMeanwhile("This browser signed in to another account before Sarati answered", "Reload the page.");

/** `send`'s answer, which brings a session of the account `held` is a new cookie. It is cancelled once any tab signs out or in to another account, and refused if it came all the same, its session ended, so it never signs this browser back in (constitution row 30). */
async function whileStillHeld<T extends SessionGrant | undefined>(held: string | null, send: (signal: AbortSignal) => Promise<T>, deadline?: AbortSignal): Promise<T> {
  const request = new AbortController();
  let left: LeftMeanwhile | null = null;
  const leaveIf = (why: LeftMeanwhile | null) => {
    left ??= why;
    if (left) request.abort();
  };
  const stops = [
    onSigningOut(() => leaveIf(signedOutMeanwhile())),
    onSessionsChanged(() => leaveIf(leftSince(held))),
  ];
  deadline?.addEventListener("abort", () => request.abort(deadline.reason));
  try {
    const answer = await send(request.signal);
    // Heard or not: with storage off, no tab hears another.
    leaveIf(leftSince(held));
    if (!left) return answer;
    if (answer?.token) void endUnheld(answer.token);
    if (itsPersonLeft()) await forever();
  } catch (e) {
    if (!left) throw e;
  } finally {
    stops.forEach((stop) => stop());
  }
  throw left;
}

// Named by its token alone: the cookie this browser sends may be somebody else's by now.
const endUnheld = (token: string) =>
  fetch(`${API_BASE}/auth/session/sign-out`, {
    method: "POST",
    credentials: "omit",
    // Outlives this page, which may be loading again.
    keepalive: true,
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => undefined);

// Why this browser no longer holds the account `held` was, or null while it does.
function leftSince(held: string | null): LeftMeanwhile | null {
  const now = readLocalSession();
  if (!held) return null;
  if (!now) return signedOutMeanwhile();
  return sameAccount(now, held) ? null : anotherAccountMeanwhile();
}

/** Do `act`, which gives this session a new cookie, in turn with every tab's renewals; it waits for one RENEWAL_WAIT_MS in all, its own included, and is never sent while one may still answer. */
function inTurn<T>(act: (renew: Renew, held: string | null) => Promise<T>): Promise<T> {
  const held = readLocalSession();
  // Asked first, so it has its turn before the act does.
  const renewed = getAuthToken();
  return whileNoneRenews(
    async (renew) => {
      await renewed;
      const now = readLocalSession();
      await onlyAsThisPage(now);
      if (held && now && !sameAccount(now, held)) throw new ApiError(ANOTHER_ACCOUNT, 401);
      return act(renew, held);
    },
    () => Promise.reject(new Error(UNREACHABLE)),
  );
}

/** An act that ends the account's other sessions; this one goes on under the new id and cookie its answer brings, which every tab then hears of. Given up only once this browser signs out or in to another account, since the answer alone keeps it signed in. */
async function endingOthers<T extends SessionGrant>(path: string, options: RequestInit): Promise<T> {
  const answer = await inTurn(async (renew, held) => {
    const answered = await whileStillHeld(held, (signal) => request<T | undefined>(path, { ...options, signal }, { renew }));
    // An older release a rollback brought back answers no session, and leaves this one as it is.
    return answered?.token ? persistGrant(answered) : (answered as T);
  });
  announceSessionsChanged();
  return answer;
}

// A session in this tab finishes any sign-in step it was waiting at.
function persistGrant<G extends SessionGrant>(grant: G): G {
  givePageTo(grant.token);
  writeLocalSession(grant.token, grant.session_expires_at);
  dropRenewal();
  tellOtherTabs();
  forgetSecondFactorStep();
  return grant;
}

// ─── Sign-in providers: Google, GitHub and single sign-on ───
// The browser only carries the provider's answer back; the service holds the state, nonce and verifier.

export interface ProviderFlowStart {
  authorize_url: string;
  state: string;
}

/** The provider's answer at the callback, plus the binding only the tab that started the flow holds. */
export interface ProviderAnswer {
  code: string;
  state: string;
  binding: string;
  iss?: string;
}

const providerPath = (provider: SignInProvider, path: string) => `/auth/${provider}/${path}`;

export async function startProviderSignIn(
  provider: SignInProvider,
  bindingHash: string,
  options: { inviteToken?: string; chooseAccount?: boolean; botToken?: string } = {},
): Promise<ProviderFlowStart> {
  return request(
    providerPath(provider, "start"),
    {
      method: "POST",
      body: JSON.stringify({
        binding_hash: bindingHash,
        ...(options.inviteToken ? { invite_token: options.inviteToken } : {}),
        ...(options.chooseAccount ? { choose_account: true } : {}),
        ...(options.botToken ? { bot_token: options.botToken } : {}),
      }),
    },
    { redirectOn401: false },
  );
}

/** Finish signing in. Persists the session it opens; an account with two-step on answers its second-factor step instead. */
export async function completeProviderSignIn(
  provider: SignInProvider,
  answer: ProviderAnswer,
): Promise<SignInAnswer> {
  return landSignIn(
    await answeredWithin(SIGN_IN_DEADLINE_MS, (signal) =>
      request<SignInAnswer>(
        providerPath(provider, "complete"),
        { method: "POST", body: JSON.stringify(answer), signal },
        { redirectOn401: false },
      ),
    ),
  );
}

/** Give up on a sign-in whose answer never reached this tab: the service ends the session it opened, unless it is `keepSessionId`, the one this browser holds, and opens none if it is still signing in. */
export async function abandonProviderSignIn(
  provider: SignInProvider,
  flow: { state: string; binding: string; keepSessionId: string | null },
): Promise<void> {
  await answeredWithin(ANSWER_DEADLINE_MS, (signal) =>
    request(
      providerPath(provider, "abandon"),
      {
        method: "POST",
        body: JSON.stringify({
          state: flow.state,
          binding: flow.binding,
          ...(flow.keepSessionId ? { keep_session_id: flow.keepSessionId } : {}),
        }),
        signal,
      },
      { redirectOn401: false },
    ),
  );
}

/** Connect a provider to the signed-in account; it needs a confirmation within 10 minutes (403 `reauth_required`). */
export async function startProviderLink(provider: SignInProvider, bindingHash: string): Promise<ProviderFlowStart> {
  return request(
    providerPath(provider, "link/start"),
    { method: "POST", body: JSON.stringify({ binding_hash: bindingHash }) },
    { redirectOn401: false },
  );
}

export async function completeProviderLink(provider: SignInProvider, answer: ProviderAnswer): Promise<ProviderLink> {
  return request(
    providerPath(provider, "link/complete"),
    { method: "POST", body: JSON.stringify(answer) },
    { redirectOn401: false },
  );
}

/** Disconnect a provider, ending the other sessions it opened; 403 `reauth_required` until it's confirmed it's you, 409 while it is the last way in. */
export async function unlinkProvider(provider: SignInProvider): Promise<void> {
  await endingOthers(providerPath(provider, "link"), { method: "DELETE" });
}

// ─── Sessions: confirming it's you, and where you're signed in ───

async function confirmAt(path: string, body: unknown): Promise<void> {
  await inTurn(async (renew, held) =>
    persistGrant(
      await answeredWithin(SIGN_IN_DEADLINE_MS, (deadline) =>
        whileStillHeld(
          held,
          (signal) => request<SessionGrant>(path, { method: "POST", body: JSON.stringify(body), signal }, { redirectOn401: false, renew }),
          deadline,
        ),
      ),
    ),
  );
}

/** Confirm it's you by the account's password; a wrong one is a 401 the dialog shows, never a sign-out. */
export async function reverifyPassword(password: string): Promise<void> {
  await confirmAt("/auth/session/reverify", { password });
}

/** Confirm it's you by a second factor, the only way an account with two-step on can. Persists the renewed session. */
export async function reverifySecondFactor(factor: SecondFactor): Promise<void> {
  await confirmAt("/auth/session/reverify", factor);
}

// ─── Two-step verification: an authenticator app and backup codes ───

/** A set-up begun: the authenticator secret, and the otpauth link an app reads it from as a QR code. */
export interface TwoStepSetUp {
  otpauth_uri: string;
  secret: string;
}

/** Begin turning two-step on; 403 `reauth_required` until it's confirmed it's you. */
export function startTwoStep(): Promise<TwoStepSetUp> {
  return request("/account/two-step/totp", { method: "POST" });
}

/** Turn two-step on with the set-up's first code: its backup codes, shown once, and every other device signed out. */
export async function confirmTwoStep(code: string): Promise<{ backup_codes: string[] }> {
  return endingOthers<SessionGrant & { backup_codes: string[] }>("/account/two-step/totp/confirm", {
    method: "POST",
    body: JSON.stringify({ code }),
  });
}

/** New backup codes once `factor` proves the account; the old ones stop working. */
export function regenerateBackupCodes(factor: SecondFactor): Promise<{ backup_codes: string[] }> {
  return request("/account/two-step/backup-codes", { method: "POST", body: JSON.stringify(factor) });
}

/** Turn two-step off once `factor` proves the account; with none, discard a set-up never confirmed. */
export async function turnOffTwoStep(factor: SecondFactor | null): Promise<void> {
  await request("/account/two-step", { method: "DELETE", body: JSON.stringify(factor ?? {}) });
}

// ─── The emails that say a workflow failed ───

/** Whether the signed-in person wants these emails, and why this instance sends none, if it doesn't. */
export interface FailureEmailSetting {
  on: boolean;
  unavailable: "no_mail" | "turned_off" | null;
  /** Whether a mail server refused this person's address for good; an older service doesn't say. */
  address_refused?: boolean;
}

/** The same for one workflow: `sent_as` is why its emails go to this person, null when they don't; `all_off` when they turned them off for every workflow. */
export interface WorkflowFailureEmailSetting {
  on: boolean;
  sent_as: "maker" | "owner" | null;
  all_off: boolean;
}

export function getFailureEmails(): Promise<FailureEmailSetting> {
  return request("/account/failure-emails");
}

export function setFailureEmails(on: boolean): Promise<FailureEmailSetting> {
  return request("/account/failure-emails", { method: "PUT", body: JSON.stringify({ on }) });
}

export function getWorkflowFailureEmails(workflowId: string): Promise<WorkflowFailureEmailSetting> {
  return request(`/workflows/${workflowId}/failure-emails`);
}

export function setWorkflowFailureEmails(workflowId: string, on: boolean): Promise<WorkflowFailureEmailSetting> {
  return request(`/workflows/${workflowId}/failure-emails`, { method: "PUT", body: JSON.stringify({ on }) });
}

export async function startProviderReverify(provider: SignInProvider, bindingHash: string): Promise<ProviderFlowStart> {
  return request(providerPath(provider, "reverify/start"), {
    method: "POST",
    body: JSON.stringify({ binding_hash: bindingHash }),
  });
}

/** Finish confirming it's you through a provider. Persists the renewed session. */
export async function completeProviderReverify(provider: SignInProvider, answer: ProviderAnswer): Promise<void> {
  await confirmAt(providerPath(provider, "reverify/complete"), answer);
}

/** A browser signed in to this account. */
export interface DeviceSession {
  id: string;
  /** This browser. */
  current: boolean;
  method: "password" | "oidc";
  idp: string | null;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  user_agent: string | null;
  /** Its browser and system by name, or null when the service knows neither. */
  device: string | null;
  ip: string | null;
}

export function listSessions(): Promise<DeviceSession[]> {
  return request("/account/sessions");
}

/** Sign another device out; 403 `reauth_required` until it's confirmed it's you. */
export async function endSession(id: string): Promise<void> {
  await request(`/account/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Sign out every device but this one; 403 `reauth_required` until it's confirmed it's you. */
export function endOtherSessions(): Promise<{ revoked: number }> {
  return endingOthers<SessionGrant & { revoked: number }>("/account/sessions/revoke-others", { method: "POST" });
}

// ─── Organizations (tenancy) ───
// An invite is a {origin}/join/{token} link: emailed when the instance sends mail, and always returned to share.

export type OrgRole = "owner" | "admin" | "member";

export interface OrgSummary {
  id: string;
  name: string;
  is_personal: boolean;
  /** MY role in this org — drives which management controls render. */
  role: OrgRole;
}

export interface OrgMember {
  user_id: string;
  email: string;
  name: string;
  role: OrgRole;
  joined_at?: string | null;
}

export interface OrgInvite {
  id: string;
  email: string;
  role: OrgRole;
  /** Raw invite token — present at least on the create response (link UI). */
  token?: string | null;
  /** Whether the invite was emailed to its address — only on the create response. */
  emailed?: boolean;
  expires_at?: string | null;
  created_at?: string | null;
}

export async function listOrgs(): Promise<{ orgs: OrgSummary[] }> {
  return request("/orgs");
}

export async function createOrg(name: string): Promise<OrgSummary> {
  return request("/orgs", { method: "POST", body: JSON.stringify({ name }) });
}

export async function renameOrg(orgId: string, name: string): Promise<void> {
  await request(`/orgs/${encodeURIComponent(orgId)}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

/** Delete a whole organization (owner-only; refuses while workflows remain). */
export async function deleteOrg(orgId: string): Promise<void> {
  await request(`/orgs/${encodeURIComponent(orgId)}`, { method: "DELETE" });
}

export async function listOrgMembers(
  orgId: string,
): Promise<{ members: OrgMember[] }> {
  return request(`/orgs/${encodeURIComponent(orgId)}/members`);
}

export async function updateOrgMemberRole(
  orgId: string,
  userId: string,
  role: OrgRole,
): Promise<void> {
  await request(
    `/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
    {
      method: "PATCH",
      body: JSON.stringify({ role }),
    },
  );
}

/** Remove a member; removing yourself = leaving the organization. */
export async function removeOrgMember(
  orgId: string,
  userId: string,
): Promise<void> {
  await request(
    `/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}

/** Hand off ownership: the caller (an owner) becomes admin; `userId` becomes the sole owner. */
export async function transferOrgOwnership(
  orgId: string,
  userId: string,
): Promise<OrgSummary> {
  return request(`/orgs/${encodeURIComponent(orgId)}/transfer-ownership`, {
    method: "POST",
    body: JSON.stringify({ user_id: userId }),
  });
}

export async function listOrgInvites(
  orgId: string,
): Promise<{ invites: OrgInvite[] }> {
  return request(`/orgs/${encodeURIComponent(orgId)}/invites`);
}

export async function createOrgInvite(
  orgId: string,
  email: string,
  role: OrgRole,
): Promise<OrgInvite> {
  return request(`/orgs/${encodeURIComponent(orgId)}/invites`, {
    method: "POST",
    body: JSON.stringify({ email, role }),
  });
}

export async function revokeOrgInvite(
  orgId: string,
  inviteId: string,
): Promise<void> {
  await request(
    `/orgs/${encodeURIComponent(orgId)}/invites/${encodeURIComponent(inviteId)}`,
    { method: "DELETE" },
  );
}

// ── Personal API keys (ork_) — for CI / service calls ──────────────────────
export interface ApiKeySummary {
  id: string;
  name: string;
  prefix: string;
  scopes: string[] | null;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string | null;
}

/** The plaintext `key` is returned ONCE by create and never again. */
export interface IssuedApiKey {
  id: string;
  name: string;
  key: string;
  prefix: string;
  created_at: string | null;
}

export async function listApiKeys(): Promise<{
  api_keys: ApiKeySummary[];
  grantable_scopes: string[];
}> {
  return request("/api-keys");
}

/** Sent again with the same `idempotencyKey`, it makes no second key, however late: a retry of one that ran is refused `answer_shown_once`, and of one still running, `idempotency_in_progress`. */
export async function createApiKey(name: string, scopes: string[], idempotencyKey?: string): Promise<IssuedApiKey> {
  return request("/api-keys", {
    method: "POST",
    body: JSON.stringify({ name, scopes }),
    ...(idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : {}),
  });
}

export async function revokeApiKey(keyId: string): Promise<void> {
  await request(`/api-keys/${encodeURIComponent(keyId)}`, { method: "DELETE" });
}

/** Revokes the key a create sent with `idempotencyKey` made: "none" when it made no key, or that key is already revoked. */
export async function revokeApiKeyMadeBy(idempotencyKey: string): Promise<"revoked" | "none"> {
  const { status } = await request<{ status: "revoked" | "none" }>("/api-keys/revoke-by-idempotency-key", {
    method: "POST",
    body: JSON.stringify({ idempotency_key: idempotencyKey }),
  });
  return status;
}

/** An agent waiting for a person to answer it: its name is its own, unverified. */
export interface AgentRequest {
  client_id: string;
  client_name: string | null;
  redirect_host: string;
  expires_at: string;
  /** The shared workspaces you may let it work in instead of your personal one; none where that is closed. */
  workspaces: AgentWorkspace[];
}

/** A shared workspace an agent works in, or may be let into. */
export interface AgentWorkspace {
  id: string;
  name: string;
  /** Whether an owner or admin of it has turned its agents off. */
  agents_paused: boolean;
}

/** An agent a person connected by signing in, as Settings lists it. */
export interface ConnectedAgent {
  id: string;
  client_name: string | null;
  client_id: string;
  scopes: string[];
  /** The shared workspace it works in, or null for your personal one. */
  workspace: AgentWorkspace | null;
  created_at: string;
  last_used_at: string | null;
}

/** An agent a member let work in a shared workspace, as every member sees it. */
export interface WorkspaceAgent {
  id: string;
  name: string | null;
  user_id: string;
  user_name: string;
  scopes: string[];
  connected_at: string;
  last_used_at: string | null;
  can_revoke: boolean;
}

/** A shared workspace's agents: whether members may let one in at all, whether they are turned off, and each. */
export interface WorkspaceAgents {
  open: boolean;
  paused: boolean;
  agents: WorkspaceAgent[];
}

// Where an agent is let in is named by the approval, whichever workspace is active, so a stale active one must not refuse it.
const ANY_WORKSPACE = { workspace: null };

export async function readAgentRequest(handle: string): Promise<AgentRequest> {
  return request(`/oauth/requests/${encodeURIComponent(handle)}`, undefined, ANY_WORKSPACE);
}

/** Approves an agent's request with `scopes`, in the shared workspace `workspaceId` or your personal one: where to send the browser back to the agent. */
export async function approveAgentRequest(handle: string, scopes: readonly string[], workspaceId?: string): Promise<{ redirect_to: string }> {
  const body = JSON.stringify({ scopes, workspace_id: workspaceId });
  return request(`/oauth/requests/${encodeURIComponent(handle)}/approve`, { method: "POST", body }, ANY_WORKSPACE);
}

export async function denyAgentRequest(handle: string): Promise<{ redirect_to: string }> {
  return request(`/oauth/requests/${encodeURIComponent(handle)}/deny`, { method: "POST" }, ANY_WORKSPACE);
}

export async function listConnectedAgents(): Promise<{ connected_agents: ConnectedAgent[] }> {
  return request("/connected-agents");
}

export async function disconnectAgent(agentId: string): Promise<void> {
  await request(`/connected-agents/${encodeURIComponent(agentId)}`, { method: "DELETE" });
}

export async function listWorkspaceAgents(orgId: string): Promise<WorkspaceAgents> {
  return request(`/orgs/${encodeURIComponent(orgId)}/agents`);
}

/** Turns every agent of a shared workspace off, or on again. */
export async function setWorkspaceAgentsPaused(orgId: string, paused: boolean): Promise<{ paused: boolean }> {
  return request(`/orgs/${encodeURIComponent(orgId)}/agents`, { method: "PUT", body: JSON.stringify({ paused }) });
}

export async function revokeWorkspaceAgent(orgId: string, agentId: string): Promise<void> {
  await request(`/orgs/${encodeURIComponent(orgId)}/agents/${encodeURIComponent(agentId)}`, { method: "DELETE" });
}

/** Peek an invite (org + role) without consuming it — powers the join preview. */
export async function previewOrgInvite(
  token: string,
): Promise<{ org_id: string; org_name: string; role: OrgRole }> {
  return answeredWithin(ANSWER_DEADLINE_MS, (signal) =>
    request(`/orgs/invites/${encodeURIComponent(token)}`, { signal }, { as: SIGNED_OUT }),
  );
}

/** The org an invite names, spent or not, when whoever is signed in already belongs to it; null for anyone else, whom the service tells nothing more than the preview does. */
export async function memberThroughInvite(token: string): Promise<{ org_id: string; name: string } | null> {
  try {
    return await answeredWithin(ANSWER_DEADLINE_MS, (signal) =>
      request<{ org_id: string; name: string }>(
        `/orgs/invites/${encodeURIComponent(token)}/membership`,
        { signal },
        { redirectOn401: false },
      ),
    );
  } catch (e) {
    if (e instanceof ApiError && e.status < 500 && e.status !== 429) return null;
    throw e;
  }
}

export async function acceptOrgInvite(
  token: string,
): Promise<{ org_id: string; name: string }> {
  return answeredWithin(ANSWER_DEADLINE_MS, (signal) =>
    request(`/orgs/invites/${encodeURIComponent(token)}/accept`, { method: "POST", signal }),
  );
}

// ─── Types ───

export interface TriggerInfo {
  event: string;
  system: string;
  type: string;
}

export interface StepInfo {
  order: number;
  action: string;
  system: string;
  category: string;
}

export interface VariableInfo {
  name: string;
  description: string;
  example: string;
}

export interface ExtractionResult {
  trigger: TriggerInfo;
  steps: StepInfo[];
  variables: VariableInfo[];
  summary: string;
}

export interface DiscoveredNode {
  name: string;
  type: string;
  node_type: string;
  description: string;
  match_score: number;
  example_config?: Record<string, unknown>;
  parameters?: Record<string, unknown>;
}

/** Something the service flagged about a document it saved anyway, as its author gate names it. */
export interface SaveWarning {
  code: string;
  message: string;
  node_id?: string;
}

export interface DeployResult {
  workflow_id: string;
  workflow_url: string;
  name: string;
  version_number?: number;
  /** False when a member of a shared org created it: saved, and an owner or admin publishes it. */
  is_live?: boolean;
  activated?: boolean;
  activation_error?: string | null;
  ref_warnings?: string[];
  warnings?: SaveWarning[];
}

// ─── Dashboard Types ───

export interface WorkflowSummary {
  id: string;
  name: string;
  active: boolean;
  source?: string;
  node_count: number;
  node_types: string[];
  version_count?: number;
  /** Environments beyond prod this workflow is promoted to (H1) — chips only when non-empty. */
  environments?: string[];
  /** How its triggers stand, one entry for each environment that has one. */
  triggers?: TriggerActivationHealth[];
  /** Since when it is switched off; null while it is on. */
  off_since?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface WorkflowListResponse {
  workflows: WorkflowSummary[];
  total: number;
  has_more: boolean;
  limit: number;
  offset: number;
}

/** One per-environment live pointer (H1): which version this environment runs. */
export interface EnvPointer {
  environment: string;
  version_id: string;
  version_number: number;
}

/** How a workflow's one on/off switch, for all its environments, stands. */
export interface WorkflowSwitchView {
  /** Null while it is on. */
  off_since: string | null;
  /** Who switched it off, and the key or assistant that did it for them. */
  off_by: string | null;
  off_made_by: MadeBy | null;
  /** Whether there is anything to switch: no when running it by hand is its only live start. */
  can_switch: boolean;
}

/** Absent switch fields mean a service from before the switch: it is on, with nothing to switch. */
export interface WorkflowDetailResponse extends Partial<WorkflowSwitchView> {
  id: string;
  name: string;
  description?: string;
  /** The workspace the workflow belongs to, which need not be the active one; null for one made before workspaces. */
  org_id?: string | null;
  /** How it came to be; `example` for the one saving the example makes. */
  source?: string;
  /** The template it was first saved from; null for any other. */
  template_slug?: string | null;
  active: boolean;
  nodes: Record<string, unknown>[];
  edges: Record<string, unknown>[];
  /** The displayed version's number (the live version when one is published). */
  current_version?: number;
  /** Save ≠ Live: the version running now (null when nothing is published yet). */
  live_version?: number | null;
  /** The newest saved version on the default branch. latest > live ⇒ unpublished changes. */
  latest_version?: number;
  /** Per-environment live pointers, prod first (H1). live_version mirrors the prod entry. */
  env_pointers?: EnvPointer[];
  created_at?: string | null;
  updated_at?: string | null;
}

export interface CredentialRequirement {
  node_name: string;
  node_type: string;
  auth_type: string;
  description: string;
  configured: boolean;
}

export interface WebhookInput {
  name: string;
  description: string;
  example: string;
  required: boolean;
  /** A hint that this field feeds a known resource (e.g. "slack_channel") → the UI shows a picker. */
  resource?: string | null;
}

export interface ConfigurationResponse {
  workflow_id: string;
  credentials: CredentialRequirement[];
  webhook_inputs: WebhookInput[];
  has_webhook_trigger: boolean;
  webhook_path?: string | null;
}

// ─── API Functions ───

/** Create a workflow; `live: false` saves v1 as a draft whoever saves it. */
export async function deployWorkflow(
  workflow_json: Record<string, unknown>,
  opts: { live?: boolean; template?: string } = {},
): Promise<DeployResult> {
  return request("/deploy", {
    method: "POST",
    body: JSON.stringify({
      workflow_json,
      ...(opts.live === false ? { live: false } : {}),
      ...(opts.template ? { template_slug: opts.template } : {}),
    }),
  });
}

export interface RunSample {
  run_id: string;
  finished_at: string | null;
  /** `trigger` + one key per executed step — the roots `{{ref}}`s resolve against. */
  outputs: Record<string, unknown>;
}

/** The caller's latest completed run of a workflow, as editor sample data (W3). */
export async function getRunSamples(
  workflowId: string,
): Promise<{ sample: RunSample | null }> {
  return request(`/runs/samples?workflow_id=${encodeURIComponent(workflowId)}`);
}

export interface CatchHandle {
  catch_id: string;
  /** Service-relative intake path; make it absolute with `absoluteApiUrl`. */
  path: string;
  expires_at: string;
}

export async function createCatch(): Promise<CatchHandle> {
  return request("/catch", { method: "POST" });
}

export interface CatchPoll {
  received: boolean;
  /** The trigger a webhook run of the last event would see; null until one lands. */
  payload: unknown;
  /** How many events have landed, so each is applied once. */
  deliveries: number;
}

export async function getCatch(
  catchId: string,
): Promise<CatchPoll> {
  return request(`/catch/${encodeURIComponent(catchId)}`);
}

/** Pasted JSON text read as a webhook delivery's body, answered as the trigger its run would see. */
export async function shapeWebhookSample(json: string): Promise<{ payload: Record<string, unknown> }> {
  return request("/triggers/webhook-sample", { method: "POST", body: json });
}

/** The API host a sender outside the browser reaches, with no trailing slash: the configured base, resolved against this page when it is relative (a same-origin or path-mounted build). */
export function apiOrigin(
  base: string = apiBaseUrl,
  page: string = typeof window === "undefined" ? "http://localhost:8001" : window.location.origin,
): string {
  return new URL(base || "/", page).href.replace(/\/+$/, "");
}

let signInResource: Promise<string | null> | null = null;

/** The MCP address an agent signs in to, or null when this Sarati has agent sign-in off; asked once a page load, again after a failure. */
export function agentSignInResource(): Promise<string | null> {
  signInResource ??= fetch(`${apiOrigin()}/.well-known/oauth-protected-resource/mcp`)
    .then(async (res) => {
      if (!res.ok) return null;
      const { resource } = (await res.json()) as { resource?: unknown };
      return typeof resource === "string" ? resource : null;
    })
    .catch(() => {
      signInResource = null;
      return null;
    });
  return signInResource;
}

/** Absolute URL on the API host for a service-relative path like `/api/hooks/catch/:id`. */
export function absoluteApiUrl(path: string): string {
  return apiOrigin() + path;
}

// ─── Dashboard API Functions ───

export async function listWorkflows(params?: {
  limit?: number;
  offset?: number;
}): Promise<WorkflowListResponse> {
  const limit = params?.limit ?? 50;
  const offset = params?.offset ?? 0;
  return request(`/workflows?limit=${limit}&offset=${offset}`);
}

/** One argument a callable workflow declares. */
export interface CallableWorkflowInput {
  name: string;
  type: "string" | "number" | "boolean" | "object";
  description: string;
  required: boolean;
}

/** A workflow that declared itself callable, with what it expects to be sent. */
export interface CallableWorkflow {
  workflow_id: string;
  name: string;
  description: string;
  inputs: CallableWorkflowInput[];
  /** Another of them comes out with the same tool name, so MCP offers neither. */
  name_shared: boolean;
}

/** The workflows an agent may call — those whose production-live version declares a contract — in the active workspace, or `workspace` (null for personal). */
export async function listCallableWorkflows(options?: { workspace?: string | null }): Promise<{ workflows: CallableWorkflow[] }> {
  return request(`/workflows/callable`, undefined, options);
}

/** Why a step calling a workflow fails in one environment. */
export type UncallableReason = "switched_off" | "not_live" | "not_callable" | "cannot_run" | "waits_for_event";

export interface StepCallableEnvironment {
  environment: string;
  /** Null where a step can call it. */
  unavailable: UncallableReason | null;
}

/** A workflow some environment's live version declares callable. */
export interface StepCallableWorkflow {
  workflow_id: string;
  name: string;
  description: string;
  inputs: CallableWorkflowInput[];
  /** Production, then each other environment of the workspace that runs anything. */
  environments: StepCallableEnvironment[];
}

/** The workflows a step may call in the active workspace, judged in each environment, since a step calls what is live where its run is. */
export async function listWorkflowsCallableBySteps(): Promise<{ workflows: StepCallableWorkflow[] }> {
  return request(`/workflows/callable-by-steps`);
}

export async function getWorkflow(id: string): Promise<WorkflowDetailResponse> {
  return request(`/workflows/${id}`);
}

/** What switching a workflow off now would leave running, how many waiting events it would throw away, and which workflows that are on call it. */
export async function getSwitchOffEffects(id: string): Promise<{
  runs_under_way: number;
  waiting_events: number;
  callers: Array<{ workflow_id: string; workflow_name: string }>;
}> {
  return request(`/workflows/${id}/switch`);
}

/** Switches a workflow on or off in every environment. Idempotent: one that already stands so keeps since when and by whom. */
export async function switchWorkflow(
  id: string,
  on: boolean,
): Promise<
  WorkflowSwitchView & {
    /** How its triggers stand now: empty when off or without one to set up, null while that goes on. */
    triggers: TriggerActivationHealth[] | null;
  }
> {
  return request(`/workflows/${id}/switch`, { method: "PUT", body: JSON.stringify({ on }) });
}

export async function updateWorkflow(
  id: string,
  data: { name?: string; description?: string },
): Promise<WorkflowDetailResponse> {
  return request(`/workflows/${id}`, {
    method: "PUT",
    body: JSON.stringify(data),
  });
}

export async function deleteWorkflow(id: string): Promise<{ status: string }> {
  return request(`/workflows/${id}`, { method: "DELETE" });
}

export async function getWorkflowConfig(
  id: string,
): Promise<ConfigurationResponse> {
  return request(`/workflows/${id}/config`);
}

// ─── Node Icons API ───

export async function getNodeIconsBatch(
  nodeTypes: string[],
): Promise<Record<string, string | null>> {
  const data = await request<{ icons: Record<string, string | null> }>(
    "/node-icons/batch",
    {
      method: "POST",
      body: JSON.stringify({ node_types: nodeTypes }),
    },
  );
  return data.icons;
}

// ─── Version Types & API ───

export interface WorkflowVersionSummary {
  id: string;
  version_number: number;
  ref_warnings?: string[];
  warnings?: SaveWarning[];
  /** True when the save matched the head exactly — nothing was minted. */
  no_changes?: boolean;
  workflow_json: Record<string, unknown>;
  workflow_ir?: Record<string, unknown> | null;
  diff?: string | null;
  ir_diff?: Record<string, unknown> | null;
  commit_message?: string | null;
  author?: string | null;
  made_by?: MadeBy | null;
  branch_name?: string | null;
  parent_id?: string | null;
  created_at?: string | null;
  tags?: string[];
  inactive_tags?: string[];
  is_fork_point?: boolean;
  fork_source_branch?: string | null;
}

export interface WorkflowVersionListResponse {
  workflow_id: string;
  active_version_id?: string | null;
  /** Per-environment live pointers, prod first (H1) — env badges' data source. */
  env_pointers?: EnvPointer[];
  versions: WorkflowVersionSummary[];
  /** Asked for a branch: main already has everything on it, so nothing is left to review or merge. */
  up_to_date?: boolean;
}

export async function listVersions(
  workflowId: string,
  branch?: string,
): Promise<WorkflowVersionListResponse> {
  const params = branch ? `?branch=${encodeURIComponent(branch)}` : "";
  return request(`/workflows/${workflowId}/versions${params}`);
}

// ─── Branch Types & API ───

export interface BranchSummary {
  id: string;
  name: string;
  head_version_id?: string | null;
  is_default: boolean;
  is_protected: boolean;
  created_at?: string | null;
}

export interface BranchListResponse {
  workflow_id: string;
  branches: BranchSummary[];
}

/** One unresolved point in a three-way merge; `kind` decides which `choice` values are legal. */
export interface ConflictInfo {
  node_id: string;
  node_name: string;
  /** Whether another step of either branch has this name too, one without a conflict included. */
  name_shared?: boolean;
  /** `field` = changed on both sides; `edit_delete` = edited on one branch, deleted on the other. */
  kind: "field" | "edit_delete";
  /** The conflicting place as text (e.g. "parameters.texts"), read by `keysOfPath`; null for edit_delete. */
  field_path: string | null;
  /** edit_delete only: which side deleted the node. */
  deleted_on?: "source" | "target";
  /** Left out where that side has no such key; null means null. */
  source_value?: unknown;
  target_value?: unknown;
  ancestor_value?: unknown;
}

/** A step that only deletions asked about lead to; once all of those are accepted it runs on every start. */
export interface StepLeftAlone {
  node_id: string;
  node_name: string;
  name_shared?: boolean;
  /** The deletions that lead to it, by node id. */
  from: string[];
  /** Steps both branches added whose version from that side, or one written by hand, brings something that leads to it. */
  unless_picked: Array<{ node_id: string; side: "source" | "target" }>;
}

/** What a merge refused for one of its resolutions says about itself; without `conflict`, it is about the whole merge. */
export interface RefusedChoice {
  conflict?: Pick<ConflictInfo, "node_id" | "field_path">;
}

/** One decision per conflict, re-POSTed to the merge endpoint; `field_path` must equal the conflict's. */
export interface MergeResolution {
  node_id: string;
  field_path: string | null;
  choice: "source" | "target" | "custom" | "keep" | "delete";
  value?: unknown;
}

/** The heads the person merging or testing was shown; either is refused with `review_moved` once a branch has moved. */
export interface ShownVersions {
  source?: string | null;
  target?: string | null;
}

/** Whether a branch has changed since the version the caller named, so what they asked for was not done. */
export const isReviewMoved = (e: unknown): boolean => e instanceof ApiError && e.code === "review_moved";

const shownBody = (shown: ShownVersions) => ({
  source_version_id: shown.source ?? undefined,
  target_version_id: shown.target ?? undefined,
});

/** What a merge that stopped on conflicts carries: the conflicts, the steps their deletions can leave alone, and the versions they were read from. */
export interface MergeConflicts {
  conflicts?: ConflictInfo[];
  steps_left_alone?: StepLeftAlone[];
  source_version_id?: string;
  target_version_id?: string;
}

export interface MergeResultResponse extends MergeConflicts {
  status: "merged" | "conflicts";
  merged_version_id?: string | null;
  /** Set when Merge into main deleted the source branch afterwards — it keeps it while a review of it is open. */
  cleaned_up?: { branch_deleted: string } | null;
  warnings?: SaveWarning[];
}

/** Layout is presentation, not history: PATCH the branch head's node positions in place. */
export async function patchWorkflowLayout(
  workflowId: string,
  branch: string | undefined,
  positions: Record<string, { x: number; y: number }>,
): Promise<{ updated: number }> {
  return request(`/workflows/${workflowId}/layout`, {
    method: "PATCH",
    body: JSON.stringify({
      ...(branch && branch !== "main" ? { branch } : {}),
      positions,
    }),
  });
}

export async function listBranches(
  workflowId: string,
): Promise<BranchListResponse> {
  return request(`/workflows/${workflowId}/branches`);
}

export async function createBranch(
  workflowId: string,
  name: string,
  fromVersionId?: string,
): Promise<BranchSummary> {
  return request(`/workflows/${workflowId}/branches`, {
    method: "POST",
    body: JSON.stringify({ name, from_version_id: fromVersionId }),
  });
}

export async function deleteBranch(
  workflowId: string,
  branchName: string,
): Promise<void> {
  return request(
    `/workflows/${workflowId}/branches/${encodeURIComponent(branchName)}`,
    {
      method: "DELETE",
    },
  );
}

/** Protect/unprotect a branch; a protected branch only accepts merges through an approved review. */
export async function setBranchProtection(
  workflowId: string,
  branchName: string,
  isProtected: boolean,
): Promise<BranchSummary> {
  return request(
    `/workflows/${workflowId}/branches/${encodeURIComponent(branchName)}/protection`,
    {
      method: "PATCH",
      body: JSON.stringify({ is_protected: isProtected }),
    },
  );
}

/** Merge a branch; a first call may return `status:'conflicts'` — re-call with one resolution per conflict. */
export async function mergeBranch(
  workflowId: string,
  sourceBranch: string,
  targetBranch: string,
  shown: ShownVersions,
  resolutions?: MergeResolution[],
): Promise<MergeResultResponse> {
  return request(
    `/workflows/${workflowId}/branches/${encodeURIComponent(sourceBranch)}/merge`,
    {
      method: "POST",
      body: JSON.stringify({ target_branch: targetBranch, ...shownBody(shown), resolutions }),
    },
  );
}

export async function commitVersion(
  workflowId: string,
  data: {
    workflow_json?: Record<string, unknown>;
    workflow_ir?: Record<string, unknown>;
    branch?: string;
    commit_message?: string;
    /** Optimistic-concurrency base: a moved branch head rejects with 409 `branch_moved`. */
    base_version_id?: string | null;
  },
): Promise<WorkflowVersionSummary> {
  return request(`/workflows/${workflowId}/commit`, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

/** Saves an older version as it is as the branch's newest; the one save a protected branch takes. */
export async function rollbackVersion(
  workflowId: string,
  versionNumber: number,
  { branch, ...data }: { branch: string; commit_message?: string; base_version_id?: string },
): Promise<WorkflowVersionSummary> {
  const { version, no_changes } = await request<{ version: WorkflowVersionSummary; no_changes?: boolean }>(
    `/workflows/${workflowId}/versions/${versionNumber}/rollback?branch=${encodeURIComponent(branch)}`,
    { method: "POST", body: JSON.stringify(data) },
  );
  return { ...version, no_changes };
}

/** The 409 body (on `ApiError.body`) when the branch head advanced past `base_version_id`. */
export interface BranchMoved {
  code: "branch_moved";
  detail?: string;
  current_head_version_id: string;
  current_head_version_number: number;
  base_version_id: string | null;
  /** Of a rollback only: who saved that head, and with what message. */
  current_head_author?: string | null;
  current_head_message?: string | null;
}

/** Narrow an ApiError's body to the branch_moved 409 payload (null if it isn't one). */
export function asBranchMoved(err: unknown): BranchMoved | null {
  if (!(err instanceof ApiError) || err.status !== 409 || err.code !== "branch_moved") {
    return null;
  }
  const b = err.body;
  if (
    b &&
    typeof b === "object" &&
    typeof (b as BranchMoved).current_head_version_id === "string" &&
    typeof (b as BranchMoved).current_head_version_number === "number"
  ) {
    return b as BranchMoved;
  }
  return null;
}

/** Narrow an ApiError to the protected_merge_conflicts 409 (null if it isn't one); a protected source can't take the update itself. */
export function asProtectedMergeConflicts(err: unknown): { source_protected: boolean } | null {
  if (!(err instanceof ApiError) || err.code !== "protected_merge_conflicts") return null;
  const b = err.body;
  return { source_protected: !!b && typeof b === "object" && (b as { source_protected?: unknown }).source_protected === true };
}

// ─── Diff Types & API ───

export interface DiffEntry {
  operation: string;
  target_id: string;
  target_name?: string | null;
  /** Another step has the name too, in either version; on a connection, the name of one of its two steps. */
  name_shared?: boolean;
  path?: string | null;
  /** Left out where that side has no such key; null means null. */
  old_value?: unknown;
  new_value?: unknown;
}

/** A step shown as renamed although the new version has it under another id. */
export interface RenamePair {
  old_id: string;
  old_name: string;
  new_id: string;
  new_name: string;
}

export interface DiffResponse {
  from_version: number;
  to_version: number;
  /** The branch each side actually resolved to — the only truthful label when the sides differ. */
  from_branch?: string | null;
  to_branch?: string | null;
  from_version_id?: string;
  to_version_id?: string;
  entries: DiffEntry[];
  summary: string;
  renames?: RenamePair[];
  /** The workspace variables the newer side reads and neither the older one nor their common version does, once for each step that does. */
  variables_added?: Array<{ name: string; node_id: string; node_name: string }>;
  /** The newer side's Code steps that mention `$vars`, which `variables_added` can't cover. */
  code_steps_with_variables?: Array<{ node_id: string; node_name: string }>;
}

/** Version numbers are per-branch, so each side needs an id or a branch — the service 400s a bare ambiguous number. */
export async function getVersionDiff(
  workflowId: string,
  fromVersion: number,
  toVersion: number,
  opts?: {
    branch?: string;
    fromBranch?: string;
    toBranch?: string;
    fromVersionId?: string | null;
    toVersionId?: string | null;
  },
): Promise<DiffResponse> {
  const params = new URLSearchParams({
    from_version: String(fromVersion),
    to_version: String(toVersion),
  });
  if (opts?.branch) params.set("branch", opts.branch);
  if (opts?.fromBranch) params.set("from_branch", opts.fromBranch);
  if (opts?.toBranch) params.set("to_branch", opts.toBranch);
  // An id wins over the number+branch pair server-side, so sending both is a safe fallback.
  if (opts?.fromVersionId) params.set("from_version_id", opts.fromVersionId);
  if (opts?.toVersionId) params.set("to_version_id", opts.toVersionId);
  return request(`/workflows/${workflowId}/diff?${params}`);
}

// ─── Review Types & API ───

/** What made something for the person it names: themselves, or a key or agent of theirs, by the name it had then. */
export interface MadeBy {
  kind: "person" | "api_key" | "agent";
  name: string | null;
  client_id: string | null;
}

export interface ReviewSummary {
  id: string;
  title: string;
  status: string;
  source_branch: string;
  target_branch: string;
  author_name?: string | null;
  made_by?: MadeBy | null;
  created_at?: string | null;
  updated_at?: string | null;
  comment_count: number;
  approval_count: number;
  /** Whether the target branch is protected — only then must an approval cover the source's head, and can a test block the merge. */
  target_protected?: boolean;
  /** Whether the approval covers the source's current head; a later commit needs approving again. */
  approval_current?: boolean;
  /** Why an approval no longer covers the head: `moved` — the source changed since; `unversioned` — given before approvals named a version. */
  approval_stale_reason?: StaleApproval | null;
}

type StaleApproval = "moved" | "unversioned";

export interface ReviewComment {
  id: string;
  author_name?: string | null;
  made_by?: MadeBy | null;
  body: string;
  node_id?: string | null;
  created_at?: string | null;
}

export interface ReviewApproval {
  id: string;
  reviewer_name?: string | null;
  decision: string;
  comment?: string | null;
  created_at?: string | null;
  /** Why it no longer counts: out of date, `replaced` by a later decision, or `left` — its maker can't decide reviews here any more. */
  lapsed?: StaleApproval | "replaced" | "left" | null;
  /** Given though a rule stops its maker, because it stopped everybody else who may approve as well: everybody's work is in the review. */
  nobody_else_could?: boolean;
}

// ─── Pre-merge "Test this branch" ───
// One test really replays both sides: `base` = target branch, `head` = source. RED = head errors, baseline passed.

/** One side of a test replay — a real run and how it landed. */
export interface ReviewTestRun {
  run_id: string;
  status: "completed" | "error";
  error: string | null;
}

/** A single changed output field between baseline and head. */
export interface ReviewTestChange {
  node_id: string;
  path: string;
  before: unknown;
  after: unknown;
  /** Set when the row collapses a contiguous run of added/removed array entries: how many. */
  count?: number;
}

/** Field-level output delta head-vs-baseline (node ids for whole add/remove). */
export interface ReviewTestRegression {
  changed: ReviewTestChange[];
  added: string[];
  removed: string[];
}

/** A version by its number on its own branch; no branch once that one is deleted. */
export interface NamedVersion {
  version_id: string;
  version_number: number;
  branch: string | null;
}

/** The result of a pre-merge test; a review's `last_test` is the latest one run from it, and every result is kept for the merge gate. */
export interface ReviewTestSummary {
  verdict: "green" | "red";
  tested_at: string;
  environment_id: string | null;
  source_version_id: string | null;
  target_version_id: string | null;
  /** What those versions are called; null once one is gone. */
  source_version?: NamedVersion | null;
  target_version?: NamedVersion | null;
  base: ReviewTestRun;
  head: ReviewTestRun;
  regression: ReviewTestRegression;
  /** The steps the regression speaks of, by id, as the tested versions name them; one that is gone from both isn't here. */
  steps?: Record<string, { name: string; name_shared: boolean }>;
}

/** A step a test would refuse for want of an account. */
export interface BlockedStep {
  node_id: string;
  node_name: string;
  app: string;
  /** A `_slot` reason under an environment; a {@link StepAccountRefusal} on Default. */
  reason: "empty_slot" | "wrong_app_slot" | "needs_managed_slot" | "inactive_slot" | StepAccountRefusal;
  /** What the run would fail with. */
  message: string;
  /** Your pasted key whose replacement puts it right; absent from a service that doesn't say. */
  refused_key?: RefusedKey | null;
}

/** What "Test this branch" already knows before it runs, for you and the chosen environment. */
export interface ReviewTestReadiness {
  environment: { id: string; name: string } | null;
  blocked: BlockedStep[];
}

/** A request for changes that still holds a review: its reviewer's own approval clears it, or anybody else's while they may not approve it themselves. */
export interface ChangesRequest {
  reviewer_name: string | null;
  is_author: boolean;
  /** Whether anybody else's next approval clears it. */
  cleared_by_others: boolean;
  /** Whether it is the person asking. */
  is_you: boolean;
}

export interface ReviewDetail extends ReviewSummary {
  description?: string | null;
  comments: ReviewComment[];
  approvals: ReviewApproval[];
  /** The most recent pre-merge test, or null if never tested. */
  last_test?: ReviewTestSummary | null;
  /** Whether `last_test` ran on the content the branches hold now, compared as the merge gate compares; null when never tested. */
  last_test_current?: boolean | null;
  /** The source branch's head — the version the review proposes. */
  source_head_version_id?: string | null;
  /** The target branch's head — the version the review is held against. */
  target_head_version_id?: string | null;
  /** The version its merge made on the target; null while unmerged, when the merge brought nothing, and once that version is gone. */
  merged_version_id?: string | null;
  /** True when the target already has every change on the source: nothing is left to review. */
  up_to_date?: boolean;
  /** Whose request for changes still holds the review; empty when nobody's does. */
  changes_requested_by?: ChangesRequest[];
  /** Why the viewer can't approve, by whose work the change is; null when that doesn't stop them, or couldn't be told. */
  approval_refused?: string | null;
  /** The conclusive failing test that refuses this merge right now, as the service's merge gate answers it. */
  merge_blocked_by_test?: {
    /** The review it ran from, and its branches — null once that review's branch has been deleted. */
    review_id: string | null;
    title: string | null;
    source_branch: string | null;
    target_branch: string | null;
    error: string | null;
    tested_at: string;
  } | null;
}

export interface ReviewListResponse {
  workflow_id: string;
  reviews: ReviewSummary[];
}

export async function listReviews(
  workflowId: string,
  status?: string,
): Promise<ReviewListResponse> {
  const params = status ? `?status=${encodeURIComponent(status)}` : "";
  return request(`/workflows/${workflowId}/reviews${params}`);
}

export async function createReview(
  workflowId: string,
  data: {
    source_branch: string;
    target_branch?: string;
    title: string;
    description?: string;
  },
): Promise<ReviewSummary> {
  return request(`/workflows/${workflowId}/reviews`, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export async function getReview(
  workflowId: string,
  reviewId: string,
): Promise<ReviewDetail> {
  return request(`/workflows/${workflowId}/reviews/${reviewId}`);
}

export async function addReviewComment(
  workflowId: string,
  reviewId: string,
  body: string,
  nodeId?: string,
): Promise<ReviewComment> {
  return request(`/workflows/${workflowId}/reviews/${reviewId}/comments`, {
    method: "POST",
    body: JSON.stringify({ body, node_id: nodeId }),
  });
}

/** `sourceVersionId` is the source head the reviewer was shown; if the branch has moved since, it is refused with `review_moved`. `review_status` is what the decision leaves the review as. */
export async function approveReview(
  workflowId: string,
  reviewId: string,
  decision: string,
  comment?: string,
  sourceVersionId?: string | null,
): Promise<ReviewApproval & { review_status: string }> {
  return request(`/workflows/${workflowId}/reviews/${reviewId}/approve`, {
    method: "POST",
    body: JSON.stringify({ decision, comment, source_version_id: sourceVersionId ?? undefined }),
  });
}

/** The outcome of bringing another branch's changes into a branch: merged, nothing to bring, or conflicts to resolve. */
export interface UpdateBranchResult extends MergeConflicts {
  status: "merged" | "conflicts" | "up_to_date";
  merged_version_id?: string | null;
  warnings?: SaveWarning[];
}

/** Bring `fromBranch`'s changes into `branch` — where a merge into a protected branch has its conflicts resolved. */
export async function updateBranch(
  workflowId: string,
  branch: string,
  fromBranch: string,
  shown: ShownVersions = {},
  resolutions?: MergeResolution[],
): Promise<UpdateBranchResult> {
  return request(`/workflows/${workflowId}/branches/${encodeURIComponent(branch)}/update`, {
    method: "POST",
    body: JSON.stringify({ from_branch: fromBranch, ...shownBody(shown), resolutions }),
  });
}

/** Merge an approved review; like mergeBranch, a `conflicts` result is re-called with `resolutions`. */
export async function mergeReview(
  workflowId: string,
  reviewId: string,
  shown: ShownVersions,
  resolutions?: MergeResolution[],
): Promise<MergeResultResponse> {
  return request(`/workflows/${workflowId}/reviews/${reviewId}/merge`, {
    method: "POST",
    body: JSON.stringify({ ...shownBody(shown), resolutions }),
  });
}

export async function closeReview(
  workflowId: string,
  reviewId: string,
): Promise<{ status: string }> {
  return request(`/workflows/${workflowId}/reviews/${reviewId}/close`, {
    method: "POST",
  });
}

/** Pre-merge test. REALLY executes both versions in `shown` — confirm live effects before calling. If either branch has moved since, nothing runs and it is refused with `review_moved`. */
export async function testReviewBranch(
  workflowId: string,
  reviewId: string,
  shown: ShownVersions,
  body: {
    environment_id?: string;
    trigger_payload?: unknown;
  } = {},
): Promise<ReviewTestSummary> {
  return request(`/workflows/${workflowId}/reviews/${reviewId}/test`, {
    method: "POST",
    body: JSON.stringify({ ...shownBody(shown), ...body }),
  });
}

/** The steps of the version in `shown` a test would refuse for want of an account — asked before anything runs. */
export async function getReviewTestReadiness(
  workflowId: string,
  reviewId: string,
  shown: ShownVersions,
  environmentId?: string,
): Promise<ReviewTestReadiness> {
  const query = new URLSearchParams();
  if (shown.source) query.set("source_version_id", shown.source);
  if (environmentId) query.set("environment_id", environmentId);
  return request(`/workflows/${workflowId}/reviews/${reviewId}/test/readiness${query.size > 0 ? `?${query}` : ""}`);
}

// ── Built-in engine runs (the Sarati runtime) ──

/** One executed step in a sync run's trace; `nodeId` includes the loop/branch path when inside one. */
export interface RunTraceEntry {
  /** The step's key: its node id under the branch, loop round or error lane it ran in. */
  nodeId: string;
  /** The node's own id; absent from a service before it carried one. */
  node?: string;
  /** What a dry run's step returned, or did instead; a real run's are in its outputs alone. */
  output?: unknown;
  /** Non-fatal honesty notes: inputs the rail ignored, or `{{refs}}` that resolved to nothing. */
  warnings?: string[];
}

/** The sync run response — it resolves only once the run has finished. */
export interface RunIrResult {
  outputs?: Record<string, unknown>;
  /** Ordered per-step log with non-fatal honesty warnings, and in a dry run each step's output. */
  trace?: RunTraceEntry[];
  error?: string | null;
  run_id?: string;
  status?: string;
}

export interface RunIrOptions {
  /** Attach the run to a workflow so it lands in that workflow's run history. */
  workflowId?: string;
  /** Client-chosen run id — lets the caller poll GET /runs/:id while the sync call is in flight. */
  runId?: string;
  /** True pinning: `{ [nodeId]: output }` a step REPLAYS instead of executing (no provider hit). */
  pins?: Record<string, unknown>;
  /** Dry run: reads execute, state-changing requests are withheld and reported per step. */
  dryRun?: boolean;
}

/** Run a WorkflowIR document synchronously on the built-in runtime. */
export async function runWorkflowIr(
  workflowIr: Record<string, unknown>,
  triggerPayload?: Record<string, unknown>,
  opts?: RunIrOptions,
): Promise<RunIrResult> {
  return request(`/runs/from-ir`, {
    method: "POST",
    body: JSON.stringify({
      workflow_ir: workflowIr,
      trigger_payload: triggerPayload ?? {},
      workflow_id: opts?.workflowId,
      run_id: opts?.runId,
      pins: opts?.pins,
      dry_run: opts?.dryRun,
    }),
  });
}

/** The single IR node the editor sends to test one step in isolation. */
export interface TestStepNode {
  id: string;
  node_type: string;
  name?: string;
  parameters?: Record<string, unknown>;
}

/**
 * Run ONE step for real and return `outputs[node.id]`; `sampleScope` seeds `{{stepId.path}}` refs
 * from previously observed step samples (keyed by node id, plus `trigger`).
 */
export async function testStep(
  node: TestStepNode,
  sampleScope?: Record<string, unknown>,
): Promise<{ outputs: Record<string, unknown>; trace?: RunTraceEntry[] }> {
  return request(`/runs/test-step`, {
    method: "POST",
    body: JSON.stringify({ node, sample_scope: sampleScope ?? {} }),
  });
}

/** Pseudo-env a "Test this agent" run streams under — must stay in lockstep with the service's AGENT_TEST_ENV. */
export const AGENT_TEST_ENV = "draft";

/**
 * Test ONE agent node with its real tools: the FULL draft doc is sent (tool edges are lost in a
 * single-node doc). With `workflow_id` + `session_id` it streams to chat-events — subscribe BEFORE posting.
 */
export async function testAgentStep(body: {
  workflow_ir: Record<string, unknown>;
  node_id: string;
  input?: string;
  sample_scope?: Record<string, unknown>;
  workflow_id?: string;
  session_id?: string;
}): Promise<{ outputs: Record<string, unknown> }> {
  return request(`/runs/test-agent`, { method: "POST", body: JSON.stringify(body) });
}

// ─── Run history & approvals (built-in runtime) ───

/** The service's own words: `error` is a run that failed, `cancelled` one a person stopped. */
export type RunStatus = "running" | "waiting" | "completed" | "error" | "cancelled";

export interface RunSummary {
  run_id: string;
  workflow_id: string | null;
  workflow_name: string | null;
  status: RunStatus;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  error: string | null;
  /** How the run started — e.g. "manual", "trigger", "webhook". */
  source: string | null;
  /** A dry run fired no state-changing call — absent from a service that predates the field. */
  dry_run?: boolean;
  /** Environment the run executed under — null = Default (the user's own connections). */
  environment?: string | null;
  /** Workflow version the run executed — absent until the service reports it. */
  version_number?: number | null;
}

/** One row of the Runs list, which holds teammates' runs too. */
export interface ListedRun extends RunSummary {
  /** Unique run handle (`<owner>:<run>`) — opens it whoever started it; `run_id` alone finds only the caller's own. */
  id: string;
  /** Whose run it is: who started it, or who set up the trigger that did. */
  triggered_by: { id: string; email: string | null; name: string | null };
  /** Whether they started it themselves or a key or agent of theirs did; null for a trigger's, or where nobody recorded it. */
  started_by?: (Pick<MadeBy, "kind" | "name"> & { id?: string | null; email?: string | null }) | null;
}

export interface RunStepInfo {
  /** The step's own key in its run: a step in a loop has one for each round. */
  step_key: string;
  node_id: string;
  /** The name the step had in what the run ran; null for a run recorded before runs kept them. */
  name?: string | null;
  status: string;
  /** Whether a test run replayed its pinned output instead of carrying it out. */
  pinned?: boolean;
  /** Whether the run went on after its error. */
  continued?: boolean;
  /** Whether its result is the earlier run's, which this run goes on from. */
  taken_over?: boolean;
  /** Whether a cancel stopped it, so it didn't fail though its status is `error`. */
  cancelled?: boolean;
  /** Whether a restart cut it off and the run, started over, ended without it; `continued` too, though it didn't fail. */
  cut_off?: boolean;
  started_at?: string | null;
  finished_at?: string | null;
  /** Whether the step returned anything — {@link getStepOutput} reads it. */
  has_output?: boolean;
  /** What a dry run recorded in place of an output, for a step it did not carry out. */
  withheld?: DryRunMarker | null;
  error?: string | null;
  /** The pasted key it failed for, told to that key's owner only. */
  refused_key?: RefusedKey | null;
  /** What puts it right: `key` a new one from its owner, whoever reads this; absent from a service that doesn't say. */
  fix?: "key" | null;
  /** Non-fatal honesty warnings: inputs the action ignored, or `{{refs}}` that resolved to nothing. */
  warnings?: string[] | null;
  /** Set while this step is parked — a run can wait on several steps at once. */
  waiting?: RunWaiting | null;
  /** Who answered this wait, and when — each approval names its own; null until the run takes an answer. */
  decided_by?: RunDecider | null;
  decided_at?: string | null;
}

/** What one step of a run returned. */
export interface StepOutput {
  step_key: string;
  output: unknown;
  /** The start of the output's JSON. */
  output_preview: string | null;
  /** Set when the output was too large to store whole: `output_preview` is its head. */
  output_truncated: { size_chars: number; max_chars: number } | null;
}

/** What is told of a loop's rounds, which count from 0. */
export interface LoopRounds {
  /** How many it has; null where that isn't known, and for a loop that repeats until a condition. */
  rounds: number | null;
  /** What each round asked about worked on, in a word; none for one that has no word. */
  words: Record<number, string>;
  /** Every round whose word holds the text looked for. */
  found?: number[];
}

/** One end of a sub-workflow call — the run that called this one, or one it called. */
export interface SubWorkflowRunLink {
  run_id: string;
  /** The calling step's key in the parent run. */
  step_key: string | null;
  /** That step's name; null for a run recorded before runs kept them. */
  step_name?: string | null;
  workflow_id: string | null;
  workflow_name: string | null;
  status: string;
}

/** A run that runs another again, or is run again by one. */
export interface RunLink {
  /** Null once it is deleted. */
  run_id: string | null;
  status: RunStatus | null;
  started_at: string | null;
}

/** An unfinished step of a run, with what of its work is done. */
export interface AgainPart {
  name: string;
  parts: string[];
}

/** One version a failed run can be run again with. */
export interface AgainVersion {
  /** Null for a run of a draft, which has no version. */
  version_id: string | null;
  version_number: number | null;
  live: boolean;
  /** What is different in going on from where the run stopped; null where it can only start over. */
  goes_on: { changed: string[]; added: string[]; gone: string[]; asked_again: string[] } | null;
  /** The step this version can't go on for. */
  in_the_way: { why: "changed" | "new_value" | "moved" | "asked_again" | "too_large"; step: string; rounds: number | null } | null;
  /** The variables whose values are others than the run had. */
  variables: string[];
  /** Why no run of it can start now. */
  cannot_start: string | null;
}

/** What running a failed run again would do, or why it can't be. */
export interface AgainOffer {
  refusal:
    | "not_failed"
    | "again"
    | "switched_off"
    | "at_work"
    | "called"
    | "test"
    | "no_right"
    | "no_promote"
    | "no_workflow"
    | "personal"
    | "environment_deleted"
    | "never_began"
    | "no_data"
    | "cannot_tell"
    | null;
  /** The steps it waits for, where it is refused as `at_work`. */
  at_work: string[];
  /** The live one first. */
  versions: AgainVersion[];
  /** What is done, in the order it began: a step, or so many rounds of a loop. */
  done: { name: string; rounds: number | null }[];
  /** The steps that failed and that the run went on from: only a run from the beginning runs them again. `parts` is what of them is done. */
  failed: { name: string; app: string | null; may_have_worked: boolean; no_answer: boolean; parts: string[] }[];
  /** The step it goes on from, and the round of its loop. */
  from: { name: string; round: number | null } | null;
  /** The unfinished steps that may have worked all the same; `app` is what they write to. One that is `too_large` did work, and its result couldn't be kept. */
  unsure: { name: string; app: string | null; no_answer: boolean; too_large: boolean }[];
  /** The called workflows that start over, with their steps that are done. */
  called: AgainPart[];
  /** The AI Agents that go on half-way, with their calls that are done. */
  agents: AgainPart[];
  /** The apps it failed for the key of, where that key's place was taken since by one that is, or may be, another account's. */
  other_account: string[];
}

/** Someone who decided a wait; `name` and `email` are null once their account is gone. */
export interface RunDecider {
  id: string;
  name: string | null;
  email: string | null;
}

/** What a waiting run waits for — the service's call: its own clock, someone deciding, or a decision on its way. */
export interface RunWaiting {
  kind: "timer" | "event" | "decided";
  /** When a timer wakes, or when an event wait times out. */
  until: string | null;
  /** Who made the decision the run has yet to take — only on `decided`. */
  decided_by?: RunDecider | null;
}

export interface RunDetail extends RunSummary {
  steps: RunStepInfo[];
  /** The names of the loops its steps ran in, by id. */
  loop_names?: Record<string, string>;
  /** The loops known to have gone through all their rounds, by key. */
  loops_ended?: string[];
  outputs?: Record<string, unknown> | null;
  /** The one person every decision on the run names, at the latest — null when they differ. */
  decided_by?: RunDecider | null;
  decided_at?: string | null;
  /** A decision the run recorded that no step holds, made on a version before steps kept their deciders. */
  unattributed_decision?: { decided_by: RunDecider | null; decided_at: string | null } | null;
  /** Set while the run is waiting: a decision a person owes before a timer, then whichever is due first. */
  waiting?: RunWaiting | null;
  /** The run this one runs again. */
  again_of?: RunLink | null;
  /** The run that runs this one again; null while none does, or it was cancelled. */
  run_again?: RunLink | null;
  /** The run that called this one, when another workflow started it. */
  called_by?: SubWorkflowRunLink | null;
  /** The runs this one started by calling other workflows. */
  calls?: SubWorkflowRunLink[];
}

/** One wait parked on a person — a run waiting on several is listed once per wait. */
export interface WaitingRun {
  /** Unique run handle (`<owner>:<run>`) — echo this back to resume/view. */
  id: string;
  run_id: string;
  workflow_id: string | null;
  workflow_name: string | null;
  /** The parked step to send as `step_key`; null when several waits share one receive, answered by topic alone. */
  step_key: string | null;
  node_id: string | null;
  /** That step's name; null for a run recorded without one. */
  step_name?: string | null;
  /** How many waits this entry stands for — more than one when they share a receive, and only one of them takes the decision. */
  waits: number;
  topic: string;
  waiting_since: string | null;
  timeout_at: string | null;
  /** Who kicked off the run — approvals are org-wide, so this may not be you. */
  triggered_by: { id: string; email: string | null; name: string | null };
}

export async function listRuns(params?: {
  workflowId?: string;
  limit?: number;
  /** Only the runs the caller started, not those a trigger of theirs did. */
  startedByMe?: boolean;
  /** Only the runs of this `id` or `run_id`. */
  run?: string;
}): Promise<{ runs: ListedRun[] }> {
  const q = new URLSearchParams();
  if (params?.workflowId) q.set("workflow_id", params.workflowId);
  if (params?.startedByMe) q.set("started_by", "me");
  if (params?.run) q.set("run", params.run);
  if (params?.limit != null) q.set("limit", String(params.limit));
  const qs = q.toString();
  return request(`/runs${qs ? `?${qs}` : ""}`);
}

/** A run and its steps; `stepOutputs: false` leaves out everything the steps returned, `outputs` too. */
export async function getRun(runId: string, opts?: { stepOutputs: boolean }): Promise<RunDetail> {
  return request(`/runs/${encodeURIComponent(runId)}${opts?.stepOutputs === false ? "?step_outputs=false" : ""}`);
}

/** What running a failed run again would do; `runId` is its handle in the list. */
export async function getRunAgainOffer(runId: string): Promise<AgainOffer> {
  return request(`/runs/${encodeURIComponent(runId)}/again`);
}

/** Runs a failed run again as a new run: from where it stopped, or from the beginning. */
export async function runAgain(runId: string, choice: { version_id: string | null; from: "failure" | "beginning"; variables: string[] }): Promise<{ run_id: string }> {
  return request(`/runs/${encodeURIComponent(runId)}/again`, { method: "POST", body: JSON.stringify(choice) });
}

export async function getStepOutput(runId: string, stepKey: string): Promise<StepOutput> {
  return request(`/runs/${encodeURIComponent(runId)}/step-output?step_key=${encodeURIComponent(stepKey)}`);
}

/** How many rounds a loop of a run has, with a word for each of `rounds`, and the rounds whose word holds `text`. */
export async function getLoopRounds(
  runId: string,
  loop: string,
  asked: { rounds?: readonly number[]; text?: string },
): Promise<LoopRounds> {
  return request(`/runs/${encodeURIComponent(runId)}/loop-rounds`, {
    method: "POST",
    body: JSON.stringify({ loop, ...asked }),
  });
}

/** Cancels a run, so no further step starts; the answer is how it ended, which for one that had ended already is not `cancelled`. */
export async function cancelRun(runId: string): Promise<{ status: RunStatus }> {
  return request(`/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" });
}

/** Waits parked on a wait-for-event step (approvals inbox), oldest first. */
export async function listWaitingRuns(
  workflowId?: string,
): Promise<{ runs: WaitingRun[] }> {
  const q = workflowId ? `?workflow_id=${encodeURIComponent(workflowId)}` : "";
  return request(`/runs/waiting${q}`);
}

/** How a run event is sent: as whom, and whether it must outlive the page. */
export interface RunEventOptions {
  /** Who decided, and where; left out, the live session in the active workspace. */
  as?: Sender;
  /** Sent even as the page unloads. */
  keepalive?: boolean;
}

/** Answer one of a run's waits (e.g. an approval decision): the named step, else the oldest on the topic. */
export async function sendRunEvent(
  runId: string,
  body: { topic: string; step_key?: string; payload?: unknown },
  opts?: RunEventOptions,
): Promise<void> {
  await request(
    `/runs/${encodeURIComponent(runId)}/events`,
    { method: "POST", body: JSON.stringify(body), keepalive: opts?.keepalive },
    { as: opts?.as },
  );
}

// ─── Publish / Restore (Save ≠ Live) ───
// Save (commit) advances `latest` but never what runs; publish/restore move the live POINTER, minting no version.

/** A3 co-editing reconciliation: field-level three-way merge (user-wins provisional). */
export interface ComposerMergeConflict {
  node_id: string;
  node_name: string;
  kind: "field" | "edit_delete";
  field_path: string | null;
  /** Left out where that side has no such key; null means null. */
  ours?: unknown;
  theirs?: unknown;
  base?: unknown;
}

export async function composeMerge(
  base: Record<string, unknown>,
  ours: Record<string, unknown>,
  theirs: Record<string, unknown>,
): Promise<{
  merged: Record<string, unknown>;
  conflicts: ComposerMergeConflict[];
}> {
  return request("/compose/merge", {
    method: "POST",
    body: JSON.stringify({ base, ours, theirs }),
  });
}

/** What a save of `workflow_json` would warn of, each at its step; nothing is saved. `workflowId` is null for one never saved. */
export async function checkWorkflow(
  workflowId: string | null,
  workflow_json: Record<string, unknown>,
): Promise<{ warnings: SaveWarning[] }> {
  return request(
    `/workflows/${workflowId === null ? "" : `${workflowId}/`}check`,
    { method: "POST", body: JSON.stringify({ workflow_json }) },
    // Asked while the person types: a session that ended is theirs to notice at the next save.
    { redirectOn401: false },
  );
}

/** An account a release sets in its environment; `replaces` is the one shown as set there, null for none. */
export interface AccountToSet {
  app: string;
  connection_id: string;
  replaces: string | null;
}

/** Move the live pointer to a version (default: head), setting `accounts` in production with it or neither. Returns the now-live number. */
export async function publishWorkflow(
  workflowId: string,
  versionNumber?: number,
  accounts: AccountToSet[] = [],
): Promise<{
  status: string;
  workflow_id: string;
  live_version: number;
  /** The workflow is switched off, and publishing leaves it so. */
  switched_off?: boolean;
  warnings?: SaveWarning[];
  /** How production's trigger stands now: empty without one to set up, null while that goes on. */
  triggers?: TriggerActivationHealth[] | null;
}> {
  return request(`/workflows/${workflowId}/publish`, {
    method: "POST",
    body: JSON.stringify({
      ...(versionNumber != null ? { version_number: versionNumber } : {}),
      ...(accounts.length > 0 ? { accounts } : {}),
    }),
  });
}

/** Point an environment the workspace has at a version (publish ≡ promote-to-prod), setting `accounts` there with it or neither; 404 once it is gone. Idempotent. */
export async function promoteToEnvironment(
  workflowId: string,
  target: { environment_id: string } | { environment: string },
  versionId: string,
  accounts: AccountToSet[] = [],
): Promise<{
  status: string;
  workflow_id: string;
  environment: string;
  version_id: string;
  version_number: number;
  /** What the env ran before this call (equals version_number on a re-promote). */
  previous_version_number: number | null;
  /** The workflow is switched off, and promoting leaves it so. */
  switched_off?: boolean;
  warnings?: SaveWarning[];
  /** How the environment's trigger stands now: empty without one to set up, null while that goes on. */
  triggers?: TriggerActivationHealth[] | null;
}> {
  return request(`/workflows/${workflowId}/promote`, {
    method: "POST",
    body: JSON.stringify({ ...target, version_id: versionId, ...(accounts.length > 0 ? { accounts } : {}) }),
  });
}

// ─── Node catalog & credentials ───

export interface NodeParamSchema {
  type: string;
  /** SDK-authored display label (e.g. "System prompt"); falls back to a humanized key. */
  label?: string;
  description?: string;
  required?: boolean;
  default?: unknown;
  /** Catalog default under an alternate key (some entries emit `defaultValue` instead of `default`). */
  defaultValue?: unknown;
  /** Static dropdown choices, inlined by the catalog: `[{ label, value }]`. */
  options?: unknown[];
  /** Read when the workflow is saved, so data from an earlier step can't fill it. */
  literal?: boolean;
  /** Array element schema (catalog `items`) — sharpens the JSON textarea's example placeholder. */
  items?: { type?: string; enum?: unknown[] };
  /** Catalog-published numeric bounds; absent → the inspector falls back to a per-field default band. */
  min?: number;
  max?: number;
  step?: number;
}

/** One choice in a dropdown/enum param — from the manifest or the live loader. */
export interface DropdownOption {
  label: string;
  value: unknown;
}

/** Result of the live options loader (`POST /node-types/:type/options`). */
export interface NodeTypeOptions {
  options: DropdownOption[];
  /** True when options can't be loaded yet (e.g. no connection) — render text. */
  disabled: boolean;
  placeholder?: string;
}

/** Derived support tier for a built-in-engine app/action (H7): how ready it is to run. */
export interface NodeTypeSupport {
  tier: "instant" | "needs_setup" | "limited";
  reason?: string;
}

/** The app's auth SHAPE, driving the BYO-credentials form; SDK rows only — Composio rows carry none. */
export type AuthScheme =
  | { type: "apiKey"; in: "header" | "query"; name: string; prefix: string }
  | { type: "oauth2"; authUrl?: string; tokenUrl?: string; scopes: string[] }
  | {
      type: "basic";
      /** What the app wants as the username, when "Username" alone would mislead. */
      usernameHint?: string;
      /** What the app wants as the password, e.g. an API token. */
      passwordHint?: string;
    }
  | { type: "custom" }
  | { type: "none" };

export interface NodeTypeEntry {
  name: string;
  type: string;
  category: string;
  description: string;
  auth: string;
  parameters: Record<string, NodeParamSchema>;
  example_config?: Record<string, unknown>;
  /** Support tier for this action, when the catalog publishes one. */
  support?: NodeTypeSupport;
  /** BYO-authable scheme (BYO-auth) — absent on Composio (managed-only) rows. */
  authScheme?: AuthScheme;
}

export async function listNodeTypes(
  engine?: string,
): Promise<{ node_types: NodeTypeEntry[] }> {
  return request(
    `/node-types${engine ? `?engine=${encodeURIComponent(engine)}` : ""}`,
  );
}

/** Live dropdown options; only SDK action types have a loader — a non-SDK type 404s and the caller falls back to text. */
export async function loadNodeTypeOptions(
  nodeType: string,
  body: { prop: string; connection_id?: string; search?: string },
): Promise<NodeTypeOptions> {
  return request(`/node-types/${encodeURIComponent(nodeType)}/options`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

// ─── Integration connections ───
// Service-stored app accounts attached to steps by id (`parameters.connectionId`); secrets never reach the client.
// Minted by two flows: managed/Composio (hosted popup + status polling) and BYO OAuth (authorize → consent → callback).

/** A provider with a configured OAuth app — GET /connections/oauth/providers. */
export interface IntegrationProvider {
  provider: string;
  scopes: string[];
}

/** Which account a connection is authorized against, as its provider said; a `workspace` names only where it is. */
export interface AccountIdentity {
  subject: "user" | "workspace";
  name: string | null;
  id: string | null;
  email: string | null;
  /** The login or username the provider addresses the account by. */
  handle: string | null;
}

/** Secret-free view of a stored connection — GET /connections. */
export interface Connection {
  id: string;
  provider: string;
  display_name: string | null;
  auth_type: string;
  /** Managed rows start `pending`; any row can later flip to expired/failed on a renewal or health-check failure. */
  status?: "pending" | "active" | "expired" | "failed";
  /** Plain-language reason when the connection is expired/failed; of an active one, what its last check left open, if anything. */
  status_reason?: string | null;
  /** ISO time health was last verified (Test button, connect poll, or a run-time renewal). */
  last_checked_at?: string | null;
  created_at?: string | null;
  /** Which account the provider says this is; null until it has answered. */
  account?: AccountIdentity | null;
  /** False where a test would learn nothing: a pasted key of an app that can't be asked about it. */
  checkable?: boolean;
  /** True of a pasted key that a test could ask about and none has yet. */
  never_checked?: boolean;
  /** Of one made through the person's own OAuth app: that app without its secret, or `{}` when it can't be read. */
  oauth_client?: Partial<Omit<ByoOAuthClient, "client_secret">>;
}

export async function listIntegrationProviders(): Promise<{
  providers: IntegrationProvider[];
}> {
  // The service returns a bare array; wrap for call-site uniformity.
  const providers = await request<IntegrationProvider[]>(
    "/connections/oauth/providers",
  );
  return { providers };
}

/** Which account a connection is authorized against — GET /connections/:id/account. */
export interface ConnectionAccount {
  account: AccountIdentity | null;
  detail: string;
}

export async function connectionAccount(id: string, refresh = false): Promise<ConnectionAccount> {
  const query = refresh ? "?refresh=1" : "";
  return request<ConnectionAccount>(`/connections/${encodeURIComponent(id)}/account${query}`);
}

/** Your connections; with `app`, only those that serve it — the service's matching rule, never a local copy. */
export async function listConnections(app?: string): Promise<{
  connections: Connection[];
}> {
  const query = app ? `?app=${encodeURIComponent(app)}` : "";
  const connections = await request<Connection[]>(`/connections${query}`);
  return { connections };
}

/** Why a step has no account to run as on a Default run. */
export type StepAccountRefusal = "none" | "several" | "stale" | "inactive" | "wrong_app" | "needs_managed";

/** How a step gets its account on a Default run, or why it has none. */
/** A pasted key of yours that its app refused, or that can no longer be read. */
export interface RefusedKey {
  connection_id: string;
  /** Which of the connection's keys it was, by how often that was replaced; absent from a service that doesn't say. */
  key_revision?: number;
  /** The app's name, as people read it. */
  app: string;
  /** What you know the account by; null when nothing names it, and once the key was replaced. */
  account: string | null;
  trouble: "refused" | "unreadable";
  /** Whether the connection has had a new key since. */
  replaced: boolean;
  /** What the app answered, or what a trigger does meanwhile. */
  note: string | null;
}

export type StepAccountState = "chosen" | "only" | StepAccountRefusal;

/** One step's account on a Default run, as the run would decide it. */
export interface StepAccount {
  /** Your pasted key whose replacement puts it right; absent from a service that doesn't say. */
  refused_key?: RefusedKey | null;
  node_id: string;
  node_name: string;
  app: string;
  state: StepAccountState;
  /** The account it runs as; null when it has none. */
  connection_id: string | null;
  /** Your active accounts that can run it, newest first — what a pick may offer. */
  accounts: string[];
  /** It runs only on a one-click (managed) account. */
  managed_only: boolean;
  /** What a run would fail with; null when it runs. */
  message: string | null;
}

/** What each step of a canvas runs as for you — the service decides, so the canvas never guesses. */
export async function runAsAccounts(workflowJson: Record<string, unknown>): Promise<{ steps: StepAccount[] }> {
  return request("/connections/run-as", {
    method: "POST",
    body: JSON.stringify({ workflow_json: workflowJson }),
  });
}

/** Whether the managed rail is configured here — the managed-first vs BYO-only switch for the connect UI. */
export async function getConnectionCapabilities(): Promise<{ managed_available: boolean }> {
  return request("/connections/capabilities");
}

/** Store a BYO credential (API key, bearer token, or `{ username, password }`); write-only — never read back. */
export async function createTokenConnection(body: {
  provider: string;
  credential: unknown;
  display_name?: string;
}): Promise<Connection> {
  return request("/connections", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** A user-supplied ("bring your own") OAuth app A2. */
export interface ByoOAuthClient {
  client_id: string;
  client_secret: string;
  auth_url: string;
  token_url: string;
  scopes?: string[];
  use_pkce?: boolean;
}

/** The OAuth app one of the person's own connections was made with, in place of its details. */
export interface SameOAuthApp {
  same_app_as: string;
}

/** Rename a personal connection — the label that tells two accounts apart. */
export async function renameConnection(
  id: string,
  displayName: string | null,
): Promise<Connection> {
  return request(`/connections/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ display_name: displayName ?? "" }),
  });
}

/** What a person has to say yes to before a key is replaced: the 409 of {@link replaceKey}. */
export interface KeyQuestion {
  code: "KEY_UNCHECKED" | "CONFIRM_ACCOUNT" | "KEY_MODE" | "ACCOUNT_UNKNOWN";
  /** Sent back as `confirmed`, it answers this question and no other. */
  confirm: string;
  /** Whose the new key is, and the old one; null where nobody could say. */
  account: AccountIdentity | null;
  was: AccountIdentity | null;
  /** Set where one key is for an app's test data and the other for its live data. */
  mode: { was: "test" | "live"; now: "test" | "live" } | null;
}

/** A webhook that starts no runs with a new key; `reason` is null while it is still being set up. */
export interface WebhookAfterKey {
  workflow_id: string;
  workflow_name: string;
  environment: string;
  reason: string | null;
}

/** POST /connections/:id/key: the connection with its new key, and what became of its triggers. */
export interface KeyReplaced {
  connection: Connection;
  /** Which of the connection's keys the new one is: a {@link RefusedKey} of a lower one is over. */
  key_revision: number;
  /** What the check of the new key left open; null when the app accepts it. */
  detail: string | null;
  same_account: boolean;
  /** Its triggers' events: those since the old key stopped working come in now, or what waited is dropped and they start from now. */
  events: "catching_up" | "from_now" | null;
  /** The `unlisted` ones are in workflows this person can't open. */
  webhooks: {
    listening: number;
    failed: WebhookAfterKey[];
    failed_unlisted: number;
    setting_up: WebhookAfterKey[];
    setting_up_unlisted: number;
  };
}

/** Put a new pasted key in the place of a connection's old one; `confirmed` is the {@link KeyQuestion.confirm} a person said yes to. */
export async function replaceKey(
  id: string,
  body: { credential: unknown; confirmed?: string },
): Promise<KeyReplaced> {
  return request(`/connections/${encodeURIComponent(id)}/key`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/**
 * Start the OAuth flow; redirect the browser to the returned consent URL. `oauthClient` runs it against
 * the user's OWN app — its secret is sent once, stored encrypted keyed by `state`, and never returned —
 * or through the app an earlier connection was made with.
 */
export async function startIntegrationOAuth(
  provider: string,
  oauthClient?: ByoOAuthClient | SameOAuthApp,
): Promise<{ authorize_url: string; state: string }> {
  const through = oauthClient && "same_app_as" in oauthClient ? oauthClient : { oauth_client: oauthClient };
  return request("/connections/oauth/authorize", {
    method: "POST",
    body: JSON.stringify({ provider, ...through }),
  });
}

/** Finish the OAuth flow with the `?code=&state=` the provider redirected back. */
export async function completeIntegrationOAuth(
  code: string,
  state: string,
): Promise<{ status: string; connection: Connection }> {
  return request("/connections/oauth/callback", {
    method: "POST",
    body: JSON.stringify({ code, state }),
  });
}

export async function deleteConnection(
  id: string,
): Promise<{ status: string }> {
  return request(`/connections/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

/** Outcome of the liveness probe — POST /connections/:id/test. */
export interface ConnectionTestResult {
  /** Nothing was found wrong or left open; false beside an `active` status when the check didn't settle it. */
  ok: boolean;
  /** Set where nobody could be asked about it, so `ok` is false though nothing is known to be wrong. */
  unchecked?: true;
  /** The connection's (possibly updated) status after the probe. */
  status: string;
  /** Plain language: what broke, or how deep the check actually went. */
  detail?: string;
}

/** Check a connection's health now; the service persists status/reason/last-checked. */
export async function testConnection(
  id: string,
): Promise<ConnectionTestResult> {
  return request(`/connections/${encodeURIComponent(id)}/test`, {
    method: "POST",
  });
}

// ─── Managed connections (hosted OAuth — no client secrets to bring) ───
// Rows land in GET /connections with auth_type "managed" and provider = the app slug.

/** An app connectable through Sarati's hosted OAuth — GET /connections/managed/apps. */
export interface ManagedApp {
  slug: string;
  name: string;
  /** `false` = no rail can run this app, so the picker hides it. Absent → treat as executable. */
  executable?: boolean;
}

export async function listManagedApps(
  q?: string,
): Promise<{ apps: ManagedApp[] }> {
  const qs = q?.trim() ? `?q=${encodeURIComponent(q.trim())}` : "";
  return request(`/connections/managed/apps${qs}`);
}

/** Start a hosted-OAuth link; open `redirect_url` and poll the connection's status. */
export async function createManagedLink(
  app: string,
): Promise<{ connection_id: string; redirect_url: string }> {
  return request("/connections/managed/link", {
    method: "POST",
    body: JSON.stringify({ app }),
  });
}

export type ConnectionLinkStatus = "pending" | "active" | "failed";

export async function getConnectionStatus(
  id: string,
): Promise<{ status: ConnectionLinkStatus }> {
  return request(`/connections/${encodeURIComponent(id)}/status`);
}

// ─── Triggers (built-in engine) ───
// Catalog schemas use the same UPPERCASE parameter kinds as the action catalog (NodeParamSchema).

export interface TriggerCatalogEntry {
  name: string;
  type: string; // public type, e.g. "rss.new-item"; "orchestr:webhook" = incoming webhook
  category: string;
  description: string;
  parameters: Record<string, NodeParamSchema>;
  auth: "connection" | "none" | string;
  /** SDK-authored example event payload (C11) — loadable as the trigger's sample. */
  sample?: unknown;
}

export async function listTriggerCatalog(): Promise<{
  triggers: TriggerCatalogEntry[];
}> {
  return request("/triggers/catalog");
}

/** Runtime health per live canvas-trigger activation — poll cursor + last error. */
/** What is wrong with a trigger, as the service judges it: the rule is there alone, for the emails too. */
export interface TriggerTrouble {
  /** It takes no events; it is held while still taking what its app sends; its checks fail, or its live version can't run; its calls are refused; or its events wait for room. */
  kind: "not_listening" | "held" | "failing" | "refusing" | "waiting";
  /** What puts it right; null when nobody has to do anything, or it isn't known yet. */
  fix: "account" | "key" | "version" | "trigger" | null;
  since: string | null;
  since_at_least: boolean;
  lasting: boolean;
}

export interface TriggerActivationHealth {
  /** The promoted env the activation runs under — canonical name (e.g. "production"). */
  environment: string;
  environment_id: string;
  trigger_type: string;
  kind: "webhook" | "chat" | "registered_webhook" | "polling" | "schedule" | "composio_subscription";
  /** false only when an operator paused it (desired-present but not firing). */
  active: boolean;
  /** Held back or held by its environment's account: nothing is stood up, polled or changed at its app for it, and `last_error` says why and what fixes it. */
  held_back_by_slot: boolean;
  /** Whether it takes events now: not while paused, held back or its last stand-up unfinished, and while held only a webhook or subscription the version its environment points at still holds as it is live, a webhook registered at the intake served for it, which a delivery reaches by path alone. */
  listening: boolean;
  /** `at_run_limit`: its last events wait for the workspace's runs to finish. */
  status: "paused" | "error" | "at_run_limit" | "ok" | "idle";
  last_polled_at: string | null;
  last_error: string | null;
  /** When a webhook last turned a call away for the reason in `last_error`; null once a call is accepted or another version is live. */
  last_refused_at: string | null;
  /** Whether its last check left events in the app for the next one. */
  more_waiting: boolean;
  /** The last check whose app listed more at once than a check reads: when, and after how many events the rest were left out. */
  left_out: { at: string; after: number } | null;
  /** What its app sent while there was no room and waits for some: how many events, and since when. This and the next two are absent from a service that keeps none. */
  waiting_events?: { count: number; since: string } | null;
  /** The last stretch in which events could neither start nor wait, so the app was told to send them again later. */
  turned_away?: { since: string; last: string } | null;
  /** The last change of the trigger, or of its account, that threw waiting events away. */
  thrown_away?: { at: string; count: number } | null;
  updated_at: string | null;
  /** When a schedule runs, and next; null for any other kind, and absent from a service that doesn't say yet. */
  schedule?: {
    cron: string | null;
    interval_minutes: number | null;
    timezone: string;
    /** Null while nothing says it will start a run. */
    next_run_at: string | null;
  } | null;
  /** Null while nothing is wrong; absent from a service that doesn't say yet. */
  trouble?: TriggerTrouble | null;
  /** The pasted key it is in trouble for, told to that key's owner only. */
  refused_key?: RefusedKey | null;
}

export async function listTriggerActivations(
  workflowId: string,
): Promise<{ activations: TriggerActivationHealth[] }> {
  return request(
    `/triggers/activations?workflow_id=${encodeURIComponent(workflowId)}`,
  );
}

// ─── Platform API keys (per user, or per organization) ───
// The optional platform credentials of one workspace: a real org's keys when sent in one, your own otherwise. Write-only: the API reports presence, never the value.

/** The two names the server accepts; anything else is a 404 by design. */
export type PlatformKeyName = "composio_api_key" | "composio_webhook_secret" | "anthropic_api_key";

export interface PlatformKeyState {
  present: boolean;
  updated_at: string | null;
  /** Provided by this instance for everyone: shown as set, never editable. */
  managed_by_instance: boolean;
}

/** Your own use of the instance's Composio account this UTC calendar month. */
export interface ComposioUsage {
  actions_used: number;
  actions_limit: number;
  trigger_events: number;
  /** Midnight UTC on the first of next month, when the count starts again. */
  resets_at: string;
}

export interface PlatformKeysResponse {
  keys: Record<PlatformKeyName, PlatformKeyState>;
  /** Whose keys these are: the organization's, or the caller's own. */
  scope: "user" | "org";
  /** Whether THIS caller may change them — false for a plain member of the org. */
  can_manage: boolean;
  /** Null unless this instance provides its own Composio account. */
  composio_usage: ComposioUsage | null;
}

/** `workspace` is the organization whose keys these are, null for your own. */
export async function listPlatformKeys(workspace: string | null): Promise<PlatformKeysResponse> {
  return request("/platform-keys", undefined, { workspace });
}

export async function setPlatformKey(
  name: PlatformKeyName,
  value: string,
  workspace: string | null,
): Promise<{ secret_present: boolean }> {
  return request(`/platform-keys/${name}`, { method: "PUT", body: JSON.stringify({ value }) }, { workspace });
}

export async function clearPlatformKey(
  name: PlatformKeyName,
  workspace: string | null,
): Promise<{ secret_present: boolean }> {
  return request(`/platform-keys/${name}`, { method: "DELETE" }, { workspace });
}

// ─── Webhook signing secret (native HMAC verification) ───
// Env-scoped and stored OUT of the version doc, so it never enters a save/diff/review. Write-only: no read-back.

/** Set the env-scoped signing secret for a webhook trigger node. */
export async function setWebhookSecret(
  workflowId: string,
  body: { node_id: string; secret: string; environment?: string },
): Promise<{ status: string }> {
  return request(`/workflows/${encodeURIComponent(workflowId)}/webhook-secret`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

/** Presence-only read-back behind the editor's "verification active" indicator, so Verify can't silently fail open. */
export async function getWebhookSecretStatus(
  workflowId: string,
  nodeId: string,
  environment?: string,
): Promise<{ secret_present: boolean }> {
  const qs = new URLSearchParams({ node_id: nodeId });
  if (environment) qs.set("environment", environment);
  return request(
    `/workflows/${encodeURIComponent(workflowId)}/webhook-secret?${qs.toString()}`,
    { method: "GET" },
  );
}

/** Clear the signing secret for a webhook trigger node — returns `cleared` or `absent`. */
export async function clearWebhookSecret(
  workflowId: string,
  nodeId: string,
  environment?: string,
): Promise<{ status: string }> {
  const qs = new URLSearchParams({ node_id: nodeId });
  if (environment) qs.set("environment", environment);
  return request(
    `/workflows/${encodeURIComponent(workflowId)}/webhook-secret?${qs.toString()}`,
    { method: "DELETE" },
  );
}

// ─── Chat trigger intake (orchestr:chat) ───
// Synchronous front door: POST a message, the run executes, and what it answers returns as `reply`.
// The server mints a session id when the caller omits one; thread it across turns.

export interface ChatTurnResponse {
  run_id: string;
  session_id: string;
  /** The run's answer — shape is workflow-defined (e.g. an LLM node's `{ text }`). */
  reply: unknown;
}

/** Send one chat message to a workflow's chat endpoint and await its reply. */
export async function postChatMessage(
  workflowId: string,
  environment: string,
  body: { chatInput: string; sessionId?: string },
): Promise<ChatTurnResponse> {
  const payload: { chatInput: string; sessionId?: string } = { chatInput: body.chatInput };
  if (body.sessionId) payload.sessionId = body.sessionId;
  return request(
    `/chat/${encodeURIComponent(workflowId)}/${encodeURIComponent(environment)}`,
    { method: "POST", body: JSON.stringify(payload) },
  );
}

/** What went wrong with a chat message: its run's own reason, for someone who may read that run; the chat address tells everyone the same sentence. */
export async function chatFailureOf(error: unknown): Promise<string> {
  const told = error instanceof Error ? error.message : "Couldn't reach the chat endpoint.";
  const runId = error instanceof ApiError ? (error.body as { run_id?: unknown } | null)?.run_id : undefined;
  if (typeof runId !== "string") return told;
  const run = await getRun(runId).catch(() => null);
  // A run whose last step failed and is set to Continue is completed: only the step has the reason.
  return run?.error ?? run?.steps.findLast((step) => step.error)?.error ?? told;
}

// ─── Live agent step stream ───
// SSE frames keyed by session id: subscribe FIRST, then POST the chat message with the SAME session id.

/** One agent step as it happens: a model turn, a tool call, or the final answer. */
export interface AgentStep {
  step_index: number;
  kind: "model" | "tool" | "final";
  /** Tool calls only — the tool (action) the agent invoked. */
  tool?: string;
  /** Tool calls only — the arguments the agent passed. */
  input?: unknown;
  /** Tool calls only — what the tool returned. */
  output?: unknown;
  /** Model / final turns — the text the model produced. */
  text?: string;
}

/** Agent steps being listened to. */
export interface StepStream {
  /** Settles once the service listens, or won't; a step sent before then is lost. Never rejects, and never waits longer than {@link STREAM_OPEN_MS}. */
  opened: Promise<void>;
  /** Stops listening. */
  close: () => void;
}

// The reply comes by its own request, so it doesn't wait for a stream that is slow to open.
const STREAM_OPEN_MS = 2_000;

/** Listens to the agent steps of `sessionId` as the signed-in person. One that can't open, or breaks, just ends: the reply is authoritative. The caller MUST close it. */
export function streamChatEvents(
  workflowId: string,
  environment: string,
  sessionId: string,
  onStep: (step: AgentStep) => void,
): StepStream {
  const closing = new AbortController();
  const answer = answerTo(
    `/chat/${encodeURIComponent(workflowId)}/${encodeURIComponent(environment)}/events?session_id=${encodeURIComponent(sessionId)}`,
    { headers: { Accept: "text/event-stream" }, signal: closing.signal },
  );
  const settled = answer.then(
    () => undefined,
    () => undefined,
  );
  const waitedEnough = new Promise<undefined>((resolve) => setTimeout(resolve, STREAM_OPEN_MS));
  void readSteps(answer, closing.signal, onStep).catch(() => undefined);
  return { opened: Promise.race([settled, waitedEnough]), close: () => closing.abort() };
}

async function readSteps(answer: Promise<Response>, closed: AbortSignal, onStep: (step: AgentStep) => void): Promise<void> {
  const res = await answer;
  if (!res.ok || !res.body) return;
  for await (const { event, data } of sseFrames(res.body)) {
    if (closed.aborted) return;
    // Every other event is a keepalive.
    if (event === "message") onStep(JSON.parse(data) as AgentStep);
  }
}
