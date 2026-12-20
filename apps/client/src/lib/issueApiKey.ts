import * as api from "@/api/client";
import { dropAttempt, eachLeftover, keepAttempt, releaseAttempt } from "@/lib/keptAttempts";
import { localSessionUserId, readLocalSession } from "@/lib/localSession";
import { toast } from "@/lib/toast";

/** One try at making a key: what it asks for, the Idempotency-Key every send of it carries, and the keys there were before it. */
export interface KeyAttempt {
  name: string;
  scopes: readonly string[];
  idempotencyKey: string;
  /** The ids of every key listed as it began, so the one it made is the one with its name that is not among them. */
  before: ReadonlySet<string>;
  /** The user whose session began it, the only one whose session may send it. */
  user: string | null;
  /** When it began, in epoch milliseconds. */
  startedAt: number;
}

/** How sending an attempt ended. */
export type KeyOutcome =
  /** Its key, which the caller drops the attempt for once it is shown or revoked. */
  | { kind: "issued"; key: api.IssuedApiKey; attempt: KeyAttempt }
  /** No answer said whether it made a key, so sending the same attempt again settles that; `message` is the refusal Sarati gave before it ran. */
  | { kind: "unanswered"; attempt: KeyAttempt; message?: string }
  /** Sarati is still making the key a send of it began. */
  | { kind: "in_progress"; attempt: KeyAttempt }
  | { kind: "reauth" }
  /** It made a key no answer carried and that can't be told apart from another with its name: revoke it in Settings. */
  | { kind: "lost"; name: string }
  | { kind: "refused"; message: string; code?: string };

const IN_PROGRESS_TRIES = 5;
const IN_PROGRESS_WAIT_MS = 1000;
// The service forgets an Idempotency-Key 24 h after it first sees one (KEY_TTL_HOURS), and a send after that runs as a fresh create.
const REPLAY_WINDOW_MS = 23 * 60 * 60 * 1000;
const SIGN_IN_CHANGED = "The sign-in changed, so the key wasn’t made. Reload the page.";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// randomUUID exists only on a secure page; getRandomValues on every one, plain http on a LAN included.
function newIdempotencyKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Signed out or throttled, a send is refused before it runs, so that answer says nothing of a key either.
const refusedBeforeRunning = (err: unknown): err is api.ApiError => err instanceof api.ApiError && (err.status === 401 || err.status === 429);

// A proxy's own error page is no answer either: the send may still have run behind it.
function unanswered(err: unknown): boolean {
  if (!(err instanceof api.ApiError)) return true;
  return (err.code === undefined && [502, 503, 504].includes(err.status)) || refusedBeforeRunning(err);
}

const codeOf = (err: unknown): string | undefined => (err instanceof api.ApiError ? err.code : undefined);

// Under another user's session its Idempotency-Key would run as a fresh create in that account.
const ownSession = (attempt: KeyAttempt): boolean => readLocalSession() !== null && localSessionUserId() === attempt.user;

// A clock set back since it began can't say how long ago that was, so the attempt counts as too old.
function replayable(attempt: KeyAttempt): boolean {
  const age = Date.now() - attempt.startedAt;
  return age >= 0 && age < REPLAY_WINDOW_MS;
}

const mayHaveMade = (name: string) => toast.error("A key may have been made", `If “${name}” is in Settings › Keys, revoke it there.`);

/** Begins an attempt named by `nameFor` from the names already taken, kept until it is settled. */
export async function beginAttempt(nameFor: (taken: ReadonlySet<string>) => string, scopes: readonly string[]): Promise<KeyAttempt> {
  const { api_keys } = await api.listApiKeys();
  const attempt = {
    name: nameFor(new Set(api_keys.map((k) => k.name))),
    scopes,
    idempotencyKey: newIdempotencyKey(),
    before: new Set(api_keys.map((k) => k.id)),
    user: localSessionUserId(),
    startedAt: Date.now(),
  };
  await keepAttempt(attempt);
  return attempt;
}

async function revokeLost(attempt: KeyAttempt): Promise<"revoked" | "none" | "ambiguous"> {
  const { api_keys } = await api.listApiKeys();
  const made = api_keys.filter((k) => !k.revoked_at && k.name === attempt.name && !attempt.before.has(k.id));
  if (made.length > 1) return "ambiguous";
  if (made.length === 0) return "none";
  await api.revokeApiKey(made[0].id);
  return "revoked";
}

const revokeByName = (attempt: KeyAttempt): Promise<"settled" | "unsettled"> =>
  revokeLost(attempt).then(
    (lost) => (lost === "ambiguous" ? "unsettled" : "settled"),
    () => "unsettled" as const,
  );

/** Sends `attempt`, waiting out one still in progress; a key it made that no answer carried, or one too old to send again may have made, is revoked and a fresh attempt sent in its place. */
export async function sendAttempt(
  attempt: KeyAttempt,
  nameFor: (taken: ReadonlySet<string>) => string,
  pause: (ms: number) => Promise<void> = wait,
): Promise<KeyOutcome> {
  if (!ownSession(attempt)) {
    releaseAttempt(attempt);
    return { kind: "refused", message: SIGN_IN_CHANGED };
  }
  if (!replayable(attempt)) return replaceLost(attempt, nameFor, pause);
  for (let tries = 1; ; tries++) {
    try {
      return { kind: "issued", key: await api.createApiKey(attempt.name, [...attempt.scopes], attempt.idempotencyKey), attempt };
    } catch (err) {
      if (unanswered(err)) return { kind: "unanswered", attempt, ...(refusedBeforeRunning(err) && { message: err.message }) };
      const code = codeOf(err);
      if (code === "idempotency_in_progress") {
        if (tries >= IN_PROGRESS_TRIES) return { kind: "in_progress", attempt };
        await pause(IN_PROGRESS_WAIT_MS);
        continue;
      }
      if (code === "answer_shown_once") return replaceLost(attempt, nameFor, pause);
      dropAttempt(attempt);
      if (code === "reauth_required") return { kind: "reauth" };
      return { kind: "refused", message: err instanceof Error ? err.message : "Couldn't create the key", code };
    }
  }
}

async function replaceLost(
  attempt: KeyAttempt,
  nameFor: (taken: ReadonlySet<string>) => string,
  pause: (ms: number) => Promise<void>,
): Promise<KeyOutcome> {
  try {
    const lost = await revokeLost(attempt);
    dropAttempt(attempt);
    if (lost === "ambiguous") return { kind: "lost", name: attempt.name };
    return await sendAttempt(await beginAttempt(nameFor, attempt.scopes), nameFor, pause);
  } catch {
    // Sent again, the attempt takes this path once more.
    return { kind: "unanswered", attempt };
  }
}

/** Settles an attempt that may have made a key before it is given up, revoking any it made: "unsettled" when that could not be found out, or this is not its user's session. */
export async function abandonAttempt(attempt: KeyAttempt, pause: (ms: number) => Promise<void> = wait): Promise<"settled" | "unsettled"> {
  if (!ownSession(attempt)) return "unsettled";
  if (!replayable(attempt)) return revokeByName(attempt);
  for (let tries = 1; ; tries++) {
    let made: api.IssuedApiKey;
    try {
      made = await api.createApiKey(attempt.name, [...attempt.scopes], attempt.idempotencyKey);
    } catch (err) {
      if (unanswered(err)) return "unsettled";
      const code = codeOf(err);
      if (code === "idempotency_in_progress") {
        if (tries >= IN_PROGRESS_TRIES) return "unsettled";
        await pause(IN_PROGRESS_WAIT_MS);
        continue;
      }
      return code === "answer_shown_once" ? revokeByName(attempt) : "settled";
    }
    return api.revokeApiKey(made.id).then(
      () => "settled" as const,
      () => "unsettled" as const,
    );
  }
}

const settling = new Set<Promise<void>>();

// Settings › Keys lists keys only once this tab's settling ends, so it never shows one being revoked.
function track(work: Promise<void>): Promise<void> {
  settling.add(work);
  void work.finally(() => settling.delete(work));
  return work;
}

const givingUp = new Map<string, Promise<void>>();

/** Gives an attempt up, once however often asked: a key it made is revoked, else named in a toast; under no session of its user, it is left for that user's next signed-in page. */
export function giveUpAttempt(attempt: KeyAttempt): Promise<void> {
  const running = givingUp.get(attempt.idempotencyKey);
  if (running) return running;
  const done = abandonAttempt(attempt)
    .then((settled) => {
      if (settled === "unsettled" && !ownSession(attempt)) return releaseAttempt(attempt);
      if (settled === "unsettled") mayHaveMade(attempt.name);
      dropAttempt(attempt);
    })
    .finally(() => givingUp.delete(attempt.idempotencyKey));
  givingUp.set(attempt.idempotencyKey, done);
  return track(done);
}

async function settleOutcome(outcome: KeyOutcome | null): Promise<void> {
  if (outcome?.kind === "issued") {
    await api.revokeApiKey(outcome.key.id).then(
      () => dropAttempt(outcome.attempt),
      () => giveUpAttempt(outcome.attempt),
    );
  }
  if (outcome?.kind === "unanswered" || outcome?.kind === "in_progress") await giveUpAttempt(outcome.attempt);
  if (outcome?.kind === "lost") mayHaveMade(outcome.name);
}

/** Settles how a send ends once no screen is left to show it: a key it made is revoked, else named in a toast. */
export function settleUnshown(sending: Promise<KeyOutcome | null>): Promise<void> {
  // A send that failed to begin kept nothing to settle.
  return track(sending.then(settleOutcome, () => undefined));
}

let leftovers: Promise<void> | null = null;

/** Gives up every attempt a page closed or reloaded before settling, once this page has a session to do it with, resolving once they and this tab's own settling are done. */
export function settleLeftoverAttempts(): Promise<void> {
  if (!readLocalSession()) return Promise.resolve();
  leftovers ??= eachLeftover(giveUpAttempt).finally(() => (leftovers = null));
  return Promise.all([leftovers, ...settling]).then(() => undefined);
}
