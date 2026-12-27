import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { type Account, addMember, insertAccount } from './support/accounts';
import { bootDeletionApp } from './support/deletion-harness';
import { THIS_SERVICE } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'backup-deleted-again-e2e-secret-key-long-enough';
const GUIDE = join(THIS_SERVICE, '../../docs/src/content/docs/operate/backups.md');

/** The statements of the guide's part on accounts that a restore brought back, with its placeholders filled in. */
function guideSql(values: Record<string, string>): string[] {
  const part = /^### Accounts deleted since the copy$([\s\S]*?)^### /m.exec(readFileSync(GUIDE, 'utf8'))![1]!;
  return [...part.matchAll(/^ *```sql\n([\s\S]*?)^ *```$/gm)].map(([, sql]) =>
    sql!.trim().replace(/<(\w+)>/g, (_, name: string) => values[name]!),
  );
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

  const tool = ({ id, email }: Account): Promise<{ code: number | null; out: string }> =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', 'src/scripts/delete-account.cli.ts', id],
        { cwd: THIS_SERVICE, env: { PATH: process.env.PATH, DATABASE_URL: databaseUrl } },
      );
      let out = '';
      child.stdout.on('data', (b: Buffer) => (out += b.toString()));
      child.stderr.on('data', (b: Buffer) => (out += b.toString()));
      child.stdin.end(`${email}\n`);
      child.on('close', (code) => resolve({ code, out }));
    });

  /** Somebody who owns the workspace `name`, in which `member` is too. */
  async function ownerOf(name: string): Promise<{ owner: Account; workspace: string }> {
    const owner = await insertAccount(db, name.toLowerCase(), SECRET_KEY);
    const workspace = (await app.get(OrgManagementService).createOrg(owner.id, name)).id;
    await addMember(db, workspace, member.id, 'member');
    return { owner, workspace };
  }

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

  it('the last owner of a workspace: its members are listed, one is made owner again, and the deletion goes to its end', async () => {
    const { owner, workspace } = await ownerOf('Handed');
    const refused = await deleteAccount(owner);
    expect(refused.code).toBe(1);
    expect(refused.out).toMatch(/last owner of "Handed"/);

    const [members, makeOwner] = guideSql({ id: owner.id, workspace, member: member.id });
    const { rows } = await db.query<{ id: string; user_id: string; email: string; role: string }>(members!);
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({
      id: workspace,
      name: 'Handed',
      user_id: member.id,
      email: member.email,
      role: 'member',
    });
    expect((await db.query(makeOwner!)).rowCount).toBe(1);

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

      await db.query(guideSql({ id: owner.id, workspace, member: member.id })[2]!);
      expect((await db.query(`SELECT 1 FROM environment_connections`)).rows).toEqual([]);

      const done = await deleteAccount(owner);
      expect(done.out).toMatch(/is deleted\./);
      expect(done.code).toBe(0);
    },
    60_000,
  );
});
