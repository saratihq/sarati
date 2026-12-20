import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { lastReleaseWithout } from './support/earlier-build';
import { rollbackSuite } from './support/rollback';

const BEFORE_063 = lastReleaseWithout('apps/service/db/migrations/063_email_vouched.sql');
const SECRET = 'an-e2e-secret-key-for-vouched-addresses-across-a-rollback';
const NO_MAIL = { MOCK_AUTH: 'false', LOCAL_AUTH_ENABLED: 'true', SECRET_KEY: SECRET };
const PASSWORD = 'a-long-enough-passphrase';
const UPGRADES = readFileSync(
  join(__dirname, '..', '..', '..', 'docs', 'src', 'content', 'docs', 'operate', 'upgrades.md'),
  'utf8',
);

function listAndConfirm(anchor: string): [string, string] {
  const from = UPGRADES.indexOf(anchor);
  const [list, confirm] = [...UPGRADES.slice(Math.max(from, 0)).matchAll(/```sql\n([\s\S]*?);\n```/g)].map(
    (m) => m[1],
  );
  if (from < 0 || !list || !confirm) throw new Error(`upgrades.md gives no two statements after "${anchor}"`);
  return [list, confirm];
}

const [LIST_DOC, CONFIRM_DOC] = listAndConfirm('such accounts signing in there, first list them');
const LIST = LIST_DOC.replaceAll('<OPEN_SIGNUP>', '$1::boolean');
const CONFIRM = CONFIRM_DOC.replace(`'{<id>,<id>}'::uuid[]`, '$1::uuid[]').replaceAll(
  '<OPEN_SIGNUP>',
  '$2::boolean',
);

/** Accounts an invite vouched for on this build, on the last release before 063 on the same database and back (child processes, password sign-in, no mail). */
describe(`addresses an invite vouched for, on ${BEFORE_063.tag} and back (e2e)`, () => {
  const rollback = rollbackSuite(BEFORE_063.sha, () => undefined);
  let base = '';

  const call = async (path: string, body: unknown, token?: string) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const signIn = (email: string) => call('/api/auth/local/login', { email, password: PASSWORD });

  it('the earlier release signs in no vouched account until the per-account upgrades statement confirms the ones it names, and the release after keeps those confirmed and the rest vouched', async () => {
    const db = rollback.db();
    let service = await rollback.boot('this', NO_MAIL);
    base = service.base;
    const owner = await call('/api/auth/local/register', { email: 'owner@e2e.local', password: PASSWORD });
    expect(owner.status).toBe(201);
    const token = owner.body.token as string;
    const org = await call('/api/orgs', { name: 'Vouched across a rollback' }, token);
    const opened: Record<string, string> = {};
    for (const email of ['named@e2e.local', 'left-out@e2e.local']) {
      const invite = await call(
        `/api/orgs/${org.body.id as string}/invites`,
        { email, role: 'member' },
        token,
      );
      const made = await call('/api/auth/local/register', {
        email,
        password: PASSWORD,
        invite_token: invite.body.token,
      });
      expect(made.status).toBe(201);
      opened[email] = (made.body.user as { id: string }).id;
    }
    const standing = async () =>
      (
        await db.query(
          `SELECT email, email_verified, email_vouched FROM users WHERE email <> 'owner@e2e.local' ORDER BY email`,
        )
      ).rows;
    expect(await standing()).toEqual([
      { email: 'left-out@e2e.local', email_verified: false, email_vouched: true },
      { email: 'named@e2e.local', email_verified: false, email_vouched: true },
    ]);
    await service.crash();

    expect(await rollback.migrate('earlier')).toContain('schema is up to date');
    service = await rollback.boot('earlier', NO_MAIL);
    base = service.base;
    expect([(await signIn('named@e2e.local')).status, (await signIn('left-out@e2e.local')).status]).toEqual([
      401, 401,
    ]);
    const candidates = await db.query(LIST, [false]);
    expect(candidates.rows.map((row: { id: string }) => row.id)).toEqual([
      opened['named@e2e.local'],
      opened['left-out@e2e.local'],
    ]);
    await db.query(CONFIRM, [[opened['named@e2e.local']], false]);
    expect([(await signIn('named@e2e.local')).status, (await signIn('left-out@e2e.local')).status]).toEqual([
      200, 401,
    ]);
    await service.crash();

    expect(await rollback.migrate('this')).toContain('schema is up to date');
    service = await rollback.boot('this', NO_MAIL);
    base = service.base;
    expect(await standing()).toEqual([
      { email: 'left-out@e2e.local', email_verified: false, email_vouched: true },
      { email: 'named@e2e.local', email_verified: true, email_vouched: false },
    ]);
    expect([(await signIn('named@e2e.local')).status, (await signIn('left-out@e2e.local')).status]).toEqual([
      200, 200,
    ]);
    await service.crash();
  }, 300_000);

  it('the upgrades statements neither list nor confirm a vouched account whose mailbox another live account holds confirmed under another spelling where OPEN_SIGNUP is on, and do both where it is off', async () => {
    const db = rollback.db();
    const [vouched, twin] = [randomUUID(), randomUUID()];
    await db.query(
      `INSERT INTO users (id, email, name, email_verified, email_vouched, created_at, updated_at)
       VALUES ($1, 'pat@corp.e2e.local', 'Vouched', false, true, now(), now()),
              ($2, 'pat+gh@corp.e2e.local', 'Twin', true, false, now(), now())`,
      [vouched, twin],
    );
    const listed = async (openSignup: boolean) =>
      (await db.query<{ id: string }>(LIST, [openSignup])).rows.some((row) => row.id === vouched);

    expect([await listed(true), await listed(false)]).toEqual([false, true]);
    expect((await db.query(CONFIRM, [[vouched], true])).rowCount).toBe(0);
    expect((await db.query(CONFIRM, [[vouched], false])).rowCount).toBe(1);
    expect(
      (await db.query(`SELECT id, email_verified, email_vouched FROM users WHERE id = $1`, [vouched])).rows,
    ).toEqual([{ id: vouched, email_verified: true, email_vouched: false }]);
  });
});
