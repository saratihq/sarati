import { createHash } from 'node:crypto';

import { backupCodeHash, backupCodeOf, newBackupCodes, shownBackupCode } from './backup-codes';
import { base32Decode } from './totp';

describe('backup codes', () => {
  it('are ten codes of 80 random bits each, 16 base32 characters, all different', () => {
    const codes = newBackupCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-7]{16}$/);
      expect(base32Decode(code)).toHaveLength(10);
    }
    expect(new Set([...codes, ...newBackupCodes()]).size).toBe(20);
  });

  it('are shown in groups of four, and read back however they are typed', () => {
    const shown = shownBackupCode('ABCDEFGHIJKLMN23');
    expect(shown).toBe('ABCD-EFGH-IJKL-MN23');
    expect(backupCodeOf(shown)).toBe('ABCDEFGHIJKLMN23');
    expect(backupCodeOf(' abcd efgh-ijkl mn23 ')).toBe('ABCDEFGHIJKLMN23');
    expect(backupCodeOf('ABCDEFGHIJKLMN2')).toBeNull();
    expect(backupCodeOf('ABCDEFGHIJKLMN234')).toBeNull();
    expect(backupCodeOf('ABCDEFGHIJKLMN01')).toBeNull();
    expect(backupCodeOf('123456')).toBeNull();
  });

  it('are stored as the SHA-256 of the code bound to its account, so one account’s code is no other’s', () => {
    expect(backupCodeHash('user-a', 'ABCDEFGHIJKLMN23')).toBe(
      createHash('sha256').update('backup.user-a.ABCDEFGHIJKLMN23').digest('hex'),
    );
    expect(backupCodeHash('user-a', 'ABCDEFGHIJKLMN23')).not.toBe(
      backupCodeHash('user-b', 'ABCDEFGHIJKLMN23'),
    );
  });
});
