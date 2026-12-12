import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC_ROOT = join(__dirname, '..');

/** The only files that may change an existing account's password hash. */
const WRITE_SITES = [
  // Deletion clears it at the mark and again at the finish (constitution row 29).
  'accounts/account-deletion.service.ts',
  'accounts/account-deletion.sql.ts',
  // Every other change ends the account's sessions with it (constitution row 30).
  'auth/credentials.ts',
];

const WRITES_A_PASSWORD = [
  /\bUPDATE\s+(?:"?public"?\.)?"?users"?\b[^;`]*?\bSET\b[^;`]*?\bhashed_password"?\s*=/i,
  /\b(?:update|save|upsert)\(\s*UserEntity\b[^;]*?\bhashedPassword\b/,
  /\.hashedPassword\s*=(?!=)/,
  /\bObject\.assign\([^;]*?\bhashedPassword\b/,
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [full] : [];
  });
}

/** A password changed anywhere else would leave every session it should end alive, so a new write site has to be added here on purpose. */
describe('credential write coverage', () => {
  const writing = sourceFiles(SRC_ROOT)
    .filter((file) => WRITES_A_PASSWORD.some((pattern) => pattern.test(readFileSync(file, 'utf8'))))
    .map((file) => relative(SRC_ROOT, file))
    .sort();

  it('recognises each way of writing one', () => {
    const forms = [
      'UPDATE users SET hashed_password = $1 WHERE id = $2',
      'update public.users u set name = $2, hashed_password = NULL where u.id = $1',
      'UPDATE "users" SET "hashed_password" = $1',
      `WITH w AS (UPDATE users SET updated_at = now(), hashed_password = $2 WHERE id = $1 RETURNING id) SELECT 1`,
      'em.update(UserEntity, { id }, { hashedPassword: hash })',
      'em.save(UserEntity, { ...user, hashedPassword: hash })',
      'user.hashedPassword = hash;',
      'Object.assign(user, { hashedPassword: hash })',
    ];
    expect(forms.filter((form) => !WRITES_A_PASSWORD.some((pattern) => pattern.test(form)))).toEqual([]);
  });

  it('does not mistake a read for a write', () => {
    const reads = [
      'SELECT email, hashed_password FROM users WHERE id = $1 FOR NO KEY UPDATE',
      'if (user.hashedPassword === null) return;',
      'const ok = await verifyPassword(password, user.hashedPassword);',
    ];
    expect(reads.filter((read) => WRITES_A_PASSWORD.some((pattern) => pattern.test(read)))).toEqual([]);
  });

  it('writes passwords only in the reviewed files', () => {
    expect(writing).toEqual([...WRITE_SITES].sort());
  });
});
