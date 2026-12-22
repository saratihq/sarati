import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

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

/** The only form a secret is stored in. */
export function secretHash(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** Whether two digests are equal, compared in constant time. */
export function sameDigest(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
