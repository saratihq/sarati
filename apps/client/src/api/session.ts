import { atMost } from "@/lib/atMost";
import { apiBaseUrl } from "@/lib/config";
import { clearLocalSession, localSessionExpiresAt, readLocalSession, sameAccount, sessionIdOf, writeLocalSession } from "@/lib/localSession";
import { onSessionsChanged } from "@/lib/sessionsChanged";

const REFRESH_URL = `${apiBaseUrl}/api/auth/session/refresh`;

/** How long before its access token lapses this browser renews it, so a request never carries one about to. */
export const REFRESH_AHEAD_MS = 2 * 60_000;

/** How long a page waits for a renewal, its own or another tab's, before it carries on without one. */
export const RENEWAL_WAIT_MS = 10_000;

/** How long a renewal waits for its answer before it is asked for again: inside the 30 seconds the service answers a retry with the same cookie. */
export const RENEWAL_RESEND_MS = 20_000;

/** How long another tab's act that replaced the session has to bring its answer, where no Web Lock says it is under way. */
const ANSWER_ON_ITS_WAY_MS = 1_000;

/** One renewal at a time across this browser's tabs: each renewal rotates the refresh cookie they share. */
const REFRESH_LOCK = "sarati-session-refresh";

/** Held too while an act replaces the session, so a sign-out waits for that and never for a renewal. */
const ACT_LOCK = "sarati-session-act";

/** A renewal's outcome: a fresh token, the session ended (and forgotten here), or no answer for now — `status` null when the service was unreachable. */
export type Renewal =
  | { kind: "renewed"; token: string }
  | { kind: "ended" }
  | { kind: "unavailable"; status: number | null; body: unknown };

/** Renews the access token `stale` was. */
export type Renew = (stale: string) => Promise<Renewal>;

const NO_ANSWER: Renewal = { kind: "unavailable", status: null, body: null };

let inFlight: Promise<Renewal> | null = null;

/** The request a renewal is waiting on. */
let asking: AbortController | null = null;

/** Whether the stored access token lapses within {@link REFRESH_AHEAD_MS}. */
export function dueForRefresh(): boolean {
  const lapses = localSessionExpiresAt();
  return lapses !== null && lapses - Date.now() < REFRESH_AHEAD_MS;
}

/** Renew the access token `stale` was, once for every caller until it ends; a caller waits {@link RENEWAL_WAIT_MS} at most, and the renewal goes on without it, so no other tab sends the same cookie beside it. */
export function refreshSession(stale: string): Promise<Renewal> {
  inFlight ??= atMost(
    exclusively(() => renew(stale)).finally(() => {
      inFlight = null;
    }),
    RENEWAL_WAIT_MS,
    NO_ANSWER,
  );
  return inFlight;
}

/** Do `act`, which ends or replaces this browser's session, while no tab renews or does another: an older answer landing after it would put the old cookie back, which ends the session. None renews until `act` ends; it renews by the `renew` it is handed. `busy` answers instead when the turn doesn't come within {@link RENEWAL_WAIT_MS}, which `renew` has no longer than either. */
export function whileNoneRenews<T>(act: (renew: Renew) => Promise<T>, busy: () => Promise<T>): Promise<T> {
  const waited = AbortSignal.timeout(RENEWAL_WAIT_MS);
  const replacing = () => act((stale) => renew(stale, waited));
  return inLock(REFRESH_LOCK, waited, () => inLock(ACT_LOCK, waited, replacing, busy), busy);
}

/** Do `end`, which ends this browser's session, once no tab's act is still giving it a new id and cookie, or after {@link RENEWAL_WAIT_MS} all the same. */
export function onceNoneActs(end: () => Promise<void>): Promise<void> {
  return inLock(ACT_LOCK, AbortSignal.timeout(RENEWAL_WAIT_MS), end, end);
}

async function inLock<T>(name: string, waited: AbortSignal, work: () => Promise<T>, busy: () => Promise<T>): Promise<T> {
  const locks = webLocks();
  if (!locks) return work();
  let begun = false;
  try {
    return await locks.request(name, { signal: waited }, () => {
      begun = true;
      return work();
    });
  } catch (e) {
    if (begun || !waited.aborted) throw e;
    return busy();
  }
}

/** Stop the renewal under way, whose late answer would put back the cookie of the session this browser just replaced. */
export function dropRenewal(): void {
  asking?.abort();
}

// For a new session another tab takes up outside {@link whileNoneRenews}: a sign-in, which never waits for a renewal, and any where Web Locks are absent.
if (typeof window !== "undefined") onSessionsChanged(dropRenewal);

/** Whether this browser's refresh cookie named a live session, now taken up here — `unknown` when no answer said either way. */
export type Resumed = "held" | "none" | "unknown";

/** Take up the session this browser's refresh cookie names though nothing here holds its token — a sign-in whose answer never reached the page may still have set the cookie — but no session other than `opening`, where the caller knows which one that sign-in opens; `unknown` after {@link RENEWAL_WAIT_MS}. */
export function resumeSession(opening?: string): Promise<Resumed> {
  return atMost(exclusively(() => resume(opening)), RENEWAL_WAIT_MS, "unknown");
}

async function resume(opening?: string): Promise<Resumed> {
  const held = readLocalSession();
  const answer = await ask(held);
  if (readLocalSession() !== held) return "unknown";
  if (answer?.status === 401) return "none";
  if (!answer?.grant) return "unknown";
  if (opening && sessionIdOf(answer.grant.token) !== opening) return "none";
  writeLocalSession(answer.grant.token, answer.grant.session_expires_at);
  return "held";
}

// Absent over plain http away from localhost.
const webLocks = (): LockManager | undefined => (typeof navigator === "undefined" ? undefined : navigator.locks);

async function exclusively<T>(work: () => Promise<T>): Promise<T> {
  const locks = webLocks();
  return locks ? await locks.request(REFRESH_LOCK, work) : await work();
}

interface Answer {
  status: number;
  body: unknown;
  /** The session it carries on, when it renewed one. */
  grant: { token: string; session_expires_at: string } | null;
}

/** The service's answer about the refresh cookie, asked again each time one is held up and once more when one is lost; null when none came, or once this browser no longer holds `held`, which is what it was asked for, or `until` ends the asking. */
async function ask(held: string | null, until?: AbortSignal): Promise<Answer | null> {
  let lost = 0;
  while (lost < 2 && !until?.aborted && readLocalSession() === held) {
    const answer = await post(until);
    if (answer === "lost") lost += 1;
    else if (answer !== "held_up") return answer;
  }
  return null;
}

async function post(until?: AbortSignal): Promise<Answer | "lost" | "held_up"> {
  const request = new AbortController();
  asking = request;
  until?.addEventListener("abort", () => request.abort());
  const timer = setTimeout(() => request.abort(), RENEWAL_RESEND_MS);
  try {
    const res = await fetch(REFRESH_URL, { method: "POST", credentials: "include", signal: request.signal });
    if (res.ok) {
      const grant = (await res.json()) as Answer["grant"];
      return { status: res.status, body: grant, grant };
    }
    // Said by the status alone, so a body cut off never puts off the sign-out.
    if (res.status === 401) return { status: 401, body: null, grant: null };
    const text = await res.text();
    return { status: res.status, body: parsed(text), grant: null };
  } catch {
    return request.signal.aborted ? "held_up" : "lost";
  } finally {
    clearTimeout(timer);
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function renew(stale: string, until?: AbortSignal): Promise<Renewal> {
  const held = readLocalSession();
  if (!held) return { kind: "ended" };
  // Another tab renewed it while this one waited for the lock.
  if (held !== stale && !dueForRefresh()) return { kind: "renewed", token: held };
  const answer = await ask(held, until);
  if (answer?.status === 401 && !webLocks()) await new Promise((resolve) => setTimeout(resolve, ANSWER_ON_ITS_WAY_MS));
  const now = readLocalSession();
  // Signed out, signed in again or confirmed meanwhile: the answer is about a token this browser has replaced.
  if (now !== held) return now ? { kind: "renewed", token: now } : { kind: "ended" };
  if (!answer) return NO_ANSWER;
  if (answer.status === 401) {
    clearLocalSession();
    return { kind: "ended" };
  }
  if (!answer.grant) return { kind: "unavailable", status: answer.status, body: answer.body };
  // A late answer left another account's cookie here: whoever this browser shows signs in again, and never goes on as that account.
  if (!sameAccount(answer.grant.token, held)) {
    clearLocalSession();
    return { kind: "ended" };
  }
  writeLocalSession(answer.grant.token, answer.grant.session_expires_at);
  return { kind: "renewed", token: answer.grant.token };
}
