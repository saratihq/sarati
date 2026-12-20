import * as api from "@/api/client";
import { dropAttempt, eachLeftover, heldAttempts, keepAttempt, releaseAttempt } from "@/lib/keptAttempts";
import { localSessionUserId, readLocalSession } from "@/lib/localSession";
import { toast } from "@/lib/toast";

/** One try at making a key: what it asks for, and the Idempotency-Key every send of it carries, which the one key it can make keeps. */
export interface KeyAttempt {
  name: string;
  scopes: readonly string[];
  idempotencyKey: string;
  /** The user whose session began it, the only one whose session may send it. */
  user: string | null;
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
  | { kind: "refused"; message: string; code?: string };

/** The code of the refusal an attempt gets once its user is signed out here, or another user signed in, after which this page can make no key. */
export const SIGN_IN_CHANGED = "sign_in_changed";

const IN_PROGRESS_TRIES = 5;
const IN_PROGRESS_WAIT_MS = 1000;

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

const signInChanged = (attempt: KeyAttempt): KeyOutcome => ({
  kind: "refused",
  code: SIGN_IN_CHANGED,
  message: readLocalSession()
    ? `You’re signed in as someone else now, so nothing was sent — reload the page. If “${attempt.name}” was made, it’s revoked when its account next signs in here, or revoke it in that account’s Settings › Keys.`
    : `You’re signed out now, so nothing was sent — sign in again. If “${attempt.name}” was made, it’s revoked when you next sign in here, or revoke it in Settings › Keys.`,
});

const mayHaveMade = (name: string) => toast.error("A key may have been made", `If “${name}” is in Settings › Keys, revoke it there.`);

/** Begins an attempt named by `nameFor` from the names already taken, kept until it is settled. */
export async function beginAttempt(nameFor: (taken: ReadonlySet<string>) => string, scopes: readonly string[]): Promise<KeyAttempt> {
  const { api_keys } = await api.listApiKeys();
  const attempt = {
    name: nameFor(new Set(api_keys.map((k) => k.name))),
    scopes,
    idempotencyKey: newIdempotencyKey(),
    user: localSessionUserId(),
  };
  await keepAttempt(attempt);
  return attempt;
}

const revokeMadeBy = (attempt: KeyAttempt): Promise<"settled" | "unsettled"> =>
  api.revokeApiKeyMadeBy(attempt.idempotencyKey).then(
    () => "settled" as const,
    () => "unsettled" as const,
  );

/** Sends `attempt`, waiting out one still in progress; a key an earlier send of it made that no answer carried is revoked and a fresh attempt sent in its place. */
export async function sendAttempt(
  attempt: KeyAttempt,
  nameFor: (taken: ReadonlySet<string>) => string,
  pause: (ms: number) => Promise<void> = wait,
): Promise<KeyOutcome> {
  if (!ownSession(attempt)) {
    releaseAttempt(attempt);
    return signInChanged(attempt);
  }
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
  if ((await revokeMadeBy(attempt)) === "unsettled") return { kind: "unanswered", attempt };
  dropAttempt(attempt);
  return sendAttempt(await beginAttempt(nameFor, attempt.scopes), nameFor, pause);
}

/** Settles an attempt that may have made a key before it is given up, revoking the one it made: "unsettled" when that could not be found out, or this is not its user's session. */
export async function abandonAttempt(attempt: KeyAttempt, pause: (ms: number) => Promise<void> = wait): Promise<"settled" | "unsettled"> {
  if (!ownSession(attempt)) return "unsettled";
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
      return code === "answer_shown_once" ? revokeMadeBy(attempt) : "settled";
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

/** Gives an attempt up, once however often asked: a key it made is revoked; one it can't settle is named in a toast, or with `unsettled` "keep", kept for its user's next signed-in page, as under no session of its user. */
export function giveUpAttempt(attempt: KeyAttempt, unsettled: "name" | "keep" = "name"): Promise<void> {
  const running = givingUp.get(attempt.idempotencyKey);
  if (running) return running;
  const done = abandonAttempt(attempt)
    .then((settled) => {
      if (settled === "settled") return dropAttempt(attempt);
      if (unsettled === "keep" || !ownSession(attempt)) return releaseAttempt(attempt);
      mayHaveMade(attempt.name);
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

const sends = new Set<Promise<unknown>>();

/** Marks a screen's send as under way until it ends, so a sign-out lets it end before settling what this tab holds. */
export function trackSend<T>(send: Promise<T>): Promise<T> {
  sends.add(send);
  const forget = () => void sends.delete(send);
  send.then(forget, forget);
  return send;
}

/** Before this tab's session ends, settles every attempt it holds or a closed page left, once its sends end; one it can't settle is kept for its user's next sign-in here, as a toast wouldn't outlast the page. */
export async function settleBeforeSignOut(): Promise<void> {
  if (!readLocalSession()) return;
  await Promise.allSettled([...sends]);
  const keep = (attempt: KeyAttempt) => giveUpAttempt(attempt, "keep");
  await Promise.all([...heldAttempts().map(keep), eachLeftover(keep), ...settling]);
}
