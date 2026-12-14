import { createHash, randomBytes } from 'node:crypto';

import { BACKUP_CODE_BYTES, BACKUP_CODE_COUNT } from '../limits';
import { base32Encode } from './totp';

const CODE_LENGTH = Math.ceil((BACKUP_CODE_BYTES * 8) / 5);
const CODE_SHAPE = new RegExp(`^[A-Z2-7]{${CODE_LENGTH}}$`);

/** A new set of backup codes, each {@link BACKUP_CODE_BYTES} random bytes in unpadded base32. */
export function newBackupCodes(): string[] {
  return Array.from({ length: BACKUP_CODE_COUNT }, () =>
    base32Encode(randomBytes(BACKUP_CODE_BYTES)).replace(/=+$/, ''),
  );
}

/** A backup code as a person is shown it: in groups of four. */
export function shownBackupCode(code: string): string {
  return code.match(/.{1,4}/g)!.join('-');
}

/** The backup code `typed` spells, in upper case without spaces or hyphens; null for anything that cannot be one. */
export function backupCodeOf(typed: string): string | null {
  const code = typed.toUpperCase().replace(/[\s-]/g, '');
  return CODE_SHAPE.test(code) ? code : null;
}

/** The digest an account's backup code is stored as (persisted: changing it voids every code). */
export function backupCodeHash(userId: string, code: string): string {
  return createHash('sha256').update(`backup.${userId}.${code}`).digest('hex');
}
