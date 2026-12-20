import type { KeyAttempt } from "@/lib/issueApiKey";

const PREFIX = "sarati:key-attempt:";

interface Kept {
  name: string;
  scopes: string[];
  before: string[];
  user: string | null;
  startedAt: number;
}

const held = new Map<string, () => void>();

const lockManager = (): LockManager | undefined => (typeof navigator === "undefined" ? undefined : navigator.locks);

// Without a lock to tell an open tab's attempt from a closed one's, each tab keeps only its own.
function store(): Storage | null {
  try {
    return lockManager() ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

function forget(id: string): void {
  try {
    store()?.removeItem(PREFIX + id);
  } catch {
    // Fail-open: a record left behind is settled again, which revokes nothing twice.
  }
}

function isKept(value: unknown): value is Kept {
  const kept = value as Partial<Kept> | null;
  const strings = (list: unknown) => Array.isArray(list) && list.every((item) => typeof item === "string");
  const user = kept?.user;
  return (
    typeof kept?.name === "string" &&
    strings(kept.scopes) &&
    strings(kept.before) &&
    (user === null || typeof user === "string") &&
    Number.isFinite(kept.startedAt)
  );
}

function read(storage: Storage, id: string): KeyAttempt | null {
  try {
    const kept: unknown = JSON.parse(storage.getItem(PREFIX + id) ?? "null");
    if (!isKept(kept)) return null;
    return { name: kept.name, scopes: kept.scopes, idempotencyKey: id, before: new Set(kept.before), user: kept.user, startedAt: kept.startedAt };
  } catch {
    return null;
  }
}

/** Keeps an attempt, never a key, until it is dropped, so a page that closes before settling it leaves it for the next one; this page holds it against every other. */
export async function keepAttempt(attempt: KeyAttempt): Promise<void> {
  const id = attempt.idempotencyKey;
  let release = () => {};
  const until = new Promise<void>((resolve) => (release = resolve));
  held.set(id, release);
  const locks = lockManager();
  if (locks) {
    await new Promise<void>((granted) => {
      void locks.request(PREFIX + id, () => {
        granted();
        return until;
      });
    });
  }
  const kept: Kept = { name: attempt.name, scopes: [...attempt.scopes], before: [...attempt.before], user: attempt.user, startedAt: attempt.startedAt };
  try {
    store()?.setItem(PREFIX + id, JSON.stringify(kept));
  } catch {
    // Fail-open: without storage only this page can settle it.
  }
}

/** Lets go of an attempt kept for a later page to settle. */
export function releaseAttempt(attempt: KeyAttempt): void {
  held.get(attempt.idempotencyKey)?.();
  held.delete(attempt.idempotencyKey);
}

/** Forgets an attempt that is settled. */
export function dropAttempt(attempt: KeyAttempt): void {
  forget(attempt.idempotencyKey);
  releaseAttempt(attempt);
}

/** Runs `settle` on each kept attempt no open page holds, holding it against other tabs until it is settled. */
export async function eachLeftover(settle: (attempt: KeyAttempt) => Promise<void>): Promise<void> {
  const storage = store();
  if (!storage) return;
  const ids = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? "")
    .filter((key) => key.startsWith(PREFIX))
    .map((key) => key.slice(PREFIX.length))
    .filter((id) => !held.has(id));
  const locks = lockManager();
  await Promise.all(
    ids.map(async (id) => {
      const attempt = read(storage, id);
      if (!attempt) return forget(id);
      if (!locks) return settle(attempt);
      await locks.request(PREFIX + id, { ifAvailable: true }, (lock) => (lock ? settle(attempt) : undefined));
    }),
  );
}
