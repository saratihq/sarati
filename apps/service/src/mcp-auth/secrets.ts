import { randomBytes, timingSafeEqual } from 'node:crypto';

import { storedAs } from '../auth/stored-secret';

/** What each secret agent sign-in hands out starts with, so a log or a leak scanner can tell them apart. */
export const SECRET_PREFIX = {
  code: 'sac_',
  access: 'sat_',
  refresh: 'srt_',
  clientSecret: 'scs_',
} as const;

/** A fresh secret: `prefix` and 32 random bytes, base64url. */
export function mintSecret(prefix = ''): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`;
}

/** Whether two digests are equal, compared in constant time. */
export function sameDigest(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** In SQL, after `FROM agent_tokens t`: only the token whose `secretForms` are `param`, with its grant (`g`) and workspace (`o`). */
export function heldToken(param: string): string {
  return `JOIN agent_grants g ON g.id = t.grant_id JOIN organizations o ON o.id = g.org_id
        WHERE ${storedAs('t.token_hash', 'o.is_personal', param)}`;
}
