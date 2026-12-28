import { ActionError } from '@sarati/actions-sdk';
import type { EntityManager } from 'typeorm';

import { isRecord } from '../common/json-util';
import { cutText, whole } from '../common/whole-json';
import { rawQuery } from '../database/raw-query';
import { accountLabel, storedAccount } from './account-identity';
import { appName } from './app-name';

/** What a pasted key's connection says once a test failed it. */
export const REASON_KEY_REFUSED = 'The app refuses this key — replace it with a new one.';
export const REASON_KEY_UNREADABLE = 'The stored key can no longer be read — replace it with a new one.';

/** Why a pasted key can't be used: its app refused it, or what is stored of it can't be read. */
export type KeyTrouble = 'refused' | 'unreadable';

/** A pasted key as whoever would run on it reads it: which of its connection's keys it is, and what a test found wrong with it. */
export interface PastedKey {
  revision: number;
  trouble: KeyTrouble | null;
}

/** The pasted key of a connection's row; undefined of an account made by signing in. */
export function pastedKeyIn(row: {
  auth_type: string;
  status: string;
  status_reason: string | null;
  key_revision: number;
}): PastedKey | undefined {
  if (row.auth_type !== 'token') return undefined;
  const failed = row.status_reason === REASON_KEY_UNREADABLE ? 'unreadable' : 'refused';
  return { revision: row.key_revision, trouble: row.status === 'active' ? null : failed };
}

/** Which key a step or a trigger failed for (persisted): its connection's, by how often that was replaced, and what else its owner is told. */
export interface RefusedKeyMark {
  connection_id: string;
  key_revision: number;
  trouble: KeyTrouble;
  /** What the app answered, or what a trigger does meanwhile. */
  note: string | null;
}

/** A refused key as its owner alone is told of it. */
export interface RefusedKey {
  connection_id: string;
  /** Which of the connection's keys it was, by how often that was replaced. */
  key_revision: number;
  app: string;
  /** What its owner knows the account by; null when nothing names it, and once replaced, as the new key may be another account's. */
  account: string | null;
  trouble: KeyTrouble;
  /** Whether the connection has had a new key since. */
  replaced: boolean;
  note: string | null;
}

const MAX_CAUSE_DEPTH = 8;
const NOTE_CHARS = 1000;

/** The mark of key `revision` of `connectionId`. */
export function refusedKeyMark(
  connectionId: string,
  revision: number,
  trouble: KeyTrouble,
  note: string | null = null,
): RefusedKeyMark {
  return {
    connection_id: connectionId,
    key_revision: revision,
    trouble,
    note: note === null ? null : whole(cutText(note, NOTE_CHARS)),
  };
}

/** A stored mark read back; null for anything else. */
export function storedRefusedKey(raw: unknown): RefusedKeyMark | null {
  if (!isRecord(raw)) return null;
  const { connection_id, key_revision, trouble, note } = raw;
  if (typeof connection_id !== 'string' || typeof key_revision !== 'number') return null;
  if (trouble !== 'refused' && trouble !== 'unreadable') return null;
  return { connection_id, key_revision, trouble, note: typeof note === 'string' ? note : null };
}

/** The mark a failure carries in its details, on whichever rail it was recorded. */
export function refusedKeyIn(err: unknown): RefusedKeyMark | null {
  const details = (err as { details?: unknown } | null | undefined)?.details;
  return isRecord(details) ? storedRefusedKey(details.refused_key) : null;
}

/** An app's own words when it answered that it doesn't take the credential, whatever wraps them; null for any other failure. */
export function credentialRefusal(err: unknown): string | null {
  for (let at = err, depth = 0; at instanceof Error && depth < MAX_CAUSE_DEPTH; at = at.cause, depth++) {
    if (at instanceof ActionError) return at.status === 401 ? at.message.replace(/\.$/, '') : null;
  }
  return null;
}

/** Each of `marks` as `viewer` is told of it: null where the key isn't theirs or is gone, and all of them for nobody signed in. */
export async function refusedKeysToldTo(
  em: EntityManager,
  viewer: string | null,
  marks: ReadonlyArray<RefusedKeyMark | null>,
): Promise<Array<RefusedKey | null>> {
  const ids = [...new Set(marks.flatMap((mark) => mark?.connection_id ?? []))];
  if (viewer === null || ids.length === 0) return marks.map(() => null);
  const rows = await rawQuery<{
    id: string;
    provider: string;
    display_name: string | null;
    account: unknown;
    key_revision: number;
  }>(
    em,
    `SELECT id, provider, display_name, account, key_revision
       FROM connections WHERE user_id = $1 AND id::text = ANY($2::text[]) AND auth_type = 'token'`,
    [viewer, ids],
  );
  const own = new Map(rows.map((row) => [row.id, row]));
  return marks.map((mark) => {
    const row = mark && own.get(mark.connection_id);
    if (!row) return null;
    const replaced = row.key_revision !== mark.key_revision;
    const account = replaced ? null : storedAccount(row.account);
    return {
      connection_id: row.id,
      key_revision: mark.key_revision,
      app: appName(row.provider),
      account: account ? accountLabel(account) : replaced ? null : row.display_name,
      trouble: mark.trouble,
      replaced,
      note: mark.note,
    };
  });
}
