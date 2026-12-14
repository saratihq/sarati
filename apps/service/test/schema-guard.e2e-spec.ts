import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import { Pool } from 'pg';

import { CANARIES, SchemaGuard } from '../src/database/schema-guard';
import { lastReleaseWithout } from './support/earlier-build';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const REPO = join(__dirname, '..', '..', '..');
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const git = (...args: string[]): string =>
  execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8', env: gitEnv, maxBuffer: 64 * 1024 * 1024 });

describe('the schema guard on the database of the last release before two-step verification (scratch DB)', () => {
  let pool: Pool;

  beforeAll(async () => {
    const release = lastReleaseWithout('apps/service/db/migrations/060_two_step.sql');
    const dir = mkdtempSync(join(tmpdir(), 'sarati-release-schema-'));
    try {
      const schema = join(dir, 'schema.sql');
      writeFileSync(schema, git('show', `${release.sha}:apps/service/db/schema.sql`));
      pool = new Pool({ connectionString: await createE2eDatabase(ADMIN_URL, schema), max: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
  });

  it('answers every canary there without a database error, and stops the boot naming what is missing and the way to migrate', async () => {
    const missing: string[] = [];
    for (const { migration, probe } of CANARIES) {
      if ((await pool.query(probe)).rowCount === 0) missing.push(migration);
    }
    expect(missing).toContain('060_two_step.sql');

    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      await expect(new SchemaGuard(pool).onApplicationBootstrap()).rejects.toThrow(
        'schema out of date — run pnpm db:migrate',
      );
      expect(logged).toHaveBeenCalledWith(
        expect.stringContaining(
          `Database schema is behind the code — missing artifacts from: ${missing.join(', ')}.`,
        ),
      );
    } finally {
      logged.mockRestore();
    }
  });
});
