/** What is known of what a failed step sent to the app it writes to: nothing that changes anything, only what the app refused, or something no answer ever came to. */
export type Sent = 'nothing' | 'refused' | 'unanswered';

const known = new WeakMap<object, Sent>();

/** What is known of what the step that failed with `err` sent; undefined where some of it may have worked, answered or not. */
export function sentBefore(err: unknown): Sent | undefined {
  return err instanceof Error ? known.get(err) : undefined;
}

/** `err` with what is known of its step, in place of what was. */
export function havingSent<E>(err: E, what: Sent | undefined): E {
  if (!(err instanceof Error)) return err;
  if (what) known.set(err, what);
  else known.delete(err);
  return err;
}

/** What two tries, or two requests, sent together. */
export function bothSent(a: Sent | undefined, b: Sent | undefined): Sent | undefined {
  if (a === 'nothing') return b;
  return b === 'nothing' || a === b ? a : undefined;
}

/** Runs what a step does before it sends anything: a failure of it left nothing done. */
export async function beforeSending<T>(prepare: () => T | Promise<T>): Promise<T> {
  try {
    return await prepare();
  } catch (err) {
    throw havingSent(err, 'nothing');
  }
}
