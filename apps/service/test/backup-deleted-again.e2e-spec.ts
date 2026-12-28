import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import { Client, type QueryResult } from 'pg';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { type Account, addMember, insertAccount } from './support/accounts';
import { bootDeletionApp } from './support/deletion-harness';
import { THIS_SERVICE } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'backup-deleted-again-e2e-secret-key-long-enough';
const GUIDE = join(THIS_SERVICE, '../../docs/src/content/docs/operate/backups.md');

/** The statements of the guide's part on accounts that a restore brought back, with its placeholders filled in. */
function guideSql(
  values: Record<string, string>,
): Record<'look' | 'putIn' | 'makeOwner' | 'takeOut', string> {
  const part = /^### Accounts deleted since the copy$([\s\S]*?)^### /m.exec(readFileSync(GUIDE, 'utf8'))![1]!;
  const [look, putIn, makeOwner, takeOut, ...more] = [...part.matchAll(/^ *```sql\n([\s\S]*?)^ *```$/gm)].map(
    ([, sql]) => sql!.trim().replace(/<(\w+)>/g, (_, name: string) => values[name] ?? `no ${name} given`),
  );
  expect(more).toEqual([]);
  return { look: look!, putIn: putIn!, makeOwner: makeOwner!, takeOut: takeOut! };
}

describe('an account a restore brought back is deleted again as the guide says (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let databaseUrl = '';
  let member: Account;

  /** The operator's tool, with the service's sweep, which goes every minute, asked for at once. */
  async function deleteAccount(who: Account): Promise<{ code: number | null; out: string }> {
    const sweeps = setInterval(() => void app.get(AccountDeletionService).sweep(), 500);
    return tool(who).finally(() => clearInterval(sweeps));
  }

  const tool = (
    { id, email }: Account,
    typed: string = email,
  ): Promise<{ code: number | null; out: string }> =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', 'src/scripts/delete-account.cli.ts', id],
        { cwd: THIS_SERVICE, env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl } },
      );
      let out = '';
      child.stdout.on('data', (b: Buffer) => (out += b.toString()));
      child.stderr.on('data', (b: Buffer) => (out += b.toString()));
      child.stdin.end(`${typed}\n`);
      child.on('close', (code) => resolve({ code, out }));
    });

  /** Somebody who owns the workspace `name`, in which `member` is too. */
  async function ownerOf(name: string): Promise<{ owner: Account; workspace: string }> {
    const owner = await insertAccount(db, name.toLowerCase(), SECRET_KEY);
    const workspace = (await app.get(OrgManagementService).createOrg(owner.id, name)).id;
    await addMember(db, workspace, member.id, 'member');
    return { owner, workspace };
  }

  /** What the guide's two look-ups answer. */
  const looked = async (sql: string): Promise<[QueryResult, QueryResult]> =>
    (await db.query(sql)) as unknown as [QueryResult, QueryResult];

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    Object.assign(process.env, {
      DATABASE_URL: databaseUrl,
      PGBOSS_ENABLED: 'false',
      LOCAL_AUTH_ENABLED: 'true',
      MOCK_AUTH: 'false',
      SECRET_KEY,
      DRIFT_POLL_INTERVAL_SECONDS: '0',
    });
    member = await insertAccount(db, 'member', SECRET_KEY);
    app = await bootDeletionApp([]);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  }, 60_000);

  // First, while `member` is the only account there is.
  it('the only account: refused until somebody else has one', async () => {
    const refused = await tool(member);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('This is the only account on this instance');

    await insertAccount(db, 'first-back', SECRET_KEY);
    const asked = await tool(member, '');
    expect(asked.out).toContain(`Type ${member.email} to delete this account`);
    expect(asked.out).not.toContain('only account');
  }, 60_000);

  it('a workspace somebody who joined later has today: the list names it, Enter deletes nothing, and with the new owner put in it stays', async () => {
    const owner = await insertAccount(db, 'alone', SECRET_KEY);
    const workspace = (await app.get(OrgManagementService).createOrg(owner.id, 'Passed on')).id;
    const workflow = randomUUID();
    await db.query(
      `INSERT INTO workflows (id, name, user_id, org_id, created_at, updated_at) VALUES ($1, 'Kept', $2, $3, now(), now())`,
      [workflow, owner.id, workspace],
    );
    const stopped = await tool(owner, '');
    expect(stopped.out).toContain('deletes "Passed on", where it is the only member, with 1 workflow(s)');
    expect(stopped.out).toContain('Nothing was typed; nothing was deleted.');
    expect(stopped.code).toBe(1);

    const later = await insertAccount(db, 'later', SECRET_KEY);
    const { look } = guideSql({ id: owner.id, email: later.email.toUpperCase() });
    const [workspaces, accounts] = await looked(look);
    expect(workspaces.rows).toEqual([
      { id: workspace, name: 'Passed on', user_id: owner.id, email: owner.email, role: 'owner' },
    ]);
    expect(accounts.rows).toEqual([{ id: later.id, email: later.email, name: later.name }]);
    await db.query(guideSql({ workspace, member: later.id }).putIn);

    const done = await deleteAccount(owner);
    expect(done.out).toContain('leaves "Passed on" (owner)');
    expect(done.out).not.toContain('deletes "Passed on"');
    expect(done.out).toMatch(/is deleted\./);
    expect(done.code).toBe(0);
    const { rows } = await db.query(
      `SELECT w.user_id, m.user_id AS owner, m.role, m.is_personal FROM workflows w JOIN org_members m ON m.org_id = w.org_id WHERE w.id = $1`,
      [workflow],
    );
    expect(rows).toEqual([{ user_id: later.id, owner: later.id, role: 'owner', is_personal: false }]);
  }, 60_000);

  it('the last owner of a workspace: its members are listed, one is made owner again, and the deletion goes to its end', async () => {
    const { owner, workspace } = await ownerOf('Handed');
    const refused = await deleteAccount(owner);
    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/last owner of "Handed"/);

    const { look, makeOwner } = guideSql({
      id: owner.id,
      workspace,
      member: member.id,
      email: member.email,
    });
    const [{ rows }] = await looked(look);
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({
      id: workspace,
      name: 'Handed',
      user_id: member.id,
      email: member.email,
      role: 'member',
    });
    expect((await db.query(makeOwner)).rowCount).toBe(1);

    const done = await deleteAccount(owner);
    expect(done.out).toMatch(/is deleted\./);
    expect(done.code).toBe(0);
  }, 60_000);

  // Older releases could connect a login to the workspace itself; such rows are still there.
  it.each([
    ['their own', 'Uses', false],
    ['the workspace, as older versions made it', 'Holds', true],
  ])(
    'a workspace whose environments use a login of %s: it is taken out, and the deletion goes to its end',
    async (_, name, held) => {
      const { owner, workspace } = await ownerOf(name);
      await db.query(`UPDATE org_members SET role = 'owner' WHERE org_id = $1 AND user_id = $2`, [
        workspace,
        member.id,
      ]);
      const connection = randomUUID();
      await db.query(
        `INSERT INTO connections (id, user_id, provider, auth_type, credential, status, org_id, created_at)
       VALUES ($1, $2, 'slack', 'api_key', 'sealed', 'active', $3, now())`,
        [connection, owner.id, held ? workspace : null],
      );
      await db.query(
        `INSERT INTO environment_connections (environment_id, app, connection_id)
       SELECT id, 'slack', $2 FROM environments WHERE org_id = $1 LIMIT 1`,
        [workspace, connection],
      );
      const refused = await deleteAccount(owner);
      expect(refused.code).toBe(1);
      expect(refused.out).toContain(`The environments of "${name}" use an account of yours.`);

      await db.query(guideSql({ id: owner.id, workspace }).takeOut);
      expect((await db.query(`SELECT 1 FROM environment_connections`)).rows).toEqual([]);

      const done = await deleteAccount(owner);
      expect(done.out).toMatch(/is deleted\./);
      expect(done.code).toBe(0);
    },
    60_000,
  );
});
