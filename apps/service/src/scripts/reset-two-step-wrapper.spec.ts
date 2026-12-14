import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WRAPPER = join(__dirname, '../../docker/sarati-reset-two-step');
const SHELLS = ['/bin/sh', '/bin/bash'].filter((shell) => existsSync(shell));

interface Handed {
  status: number | null;
  database: string | null;
  frontend: string | null;
  key: string | null;
  args: string[];
}

describe.each(SHELLS)(
  "the image's sarati-reset-two-step under %s, which hands the CLI the database, address and SECRET_KEY the service runs with",
  (shell) => {
    let dir = '';

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'sarati-reset-two-step-'));
      mkdirSync(join(dir, 'dist', 'scripts'), { recursive: true });
      writeFileSync(
        join(dir, 'dist', 'scripts', 'reset-two-step.cli.js'),
        `process.stdout.write(JSON.stringify({
           database: process.env.DATABASE_URL ?? null,
           frontend: process.env.FRONTEND_URL ?? null,
           key: process.env.SECRET_KEY ?? null,
           args: process.argv.slice(2),
         }));`,
      );
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const run = (env: Record<string, string>, files: { runtime?: string; secrets?: string } = {}): Handed => {
      if (files.runtime !== undefined) writeFileSync(join(dir, 'runtime.env'), files.runtime);
      if (files.secrets !== undefined) writeFileSync(join(dir, 'secrets.env'), files.secrets);
      const res = spawnSync(shell, [WRAPPER, 'owner@example.com'], {
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          SARATI_SERVICE_DIR: dir,
          SARATI_RUNTIME_ENV: join(dir, 'runtime.env'),
          SARATI_SECRETS_FILE: join(dir, 'secrets.env'),
          ...env,
        },
        encoding: 'utf8',
      });
      return { status: res.status, ...(JSON.parse(res.stdout) as Omit<Handed, 'status'>) };
    };

    it('reads the database and address the boot computed, and a generated key from the secrets file', () => {
      expect(
        run(
          {},
          {
            runtime:
              "DATABASE_URL='postgresql://sarati:it'\\''s@db/sarati'\nFRONTEND_URL='https://sarati.example.com'\n",
            secrets: 'FERNET_KEY=f-key\nSECRET_KEY=generated=key\nSECRET_KEY=second\n',
          },
        ),
      ).toEqual({
        status: 0,
        database: "postgresql://sarati:it's@db/sarati",
        frontend: 'https://sarati.example.com',
        key: 'generated=key',
        args: ['owner@example.com'],
      });
    });

    it("keeps the operator's own values over the files'", () => {
      expect(
        run(
          {
            DATABASE_URL: 'postgresql://operator',
            FRONTEND_URL: 'https://operator.example',
            SECRET_KEY: 'operator-key',
          },
          {
            runtime: "DATABASE_URL='postgresql://boot'\nFRONTEND_URL='https://boot.example'\n",
            secrets: 'SECRET_KEY=generated\n',
          },
        ),
      ).toMatchObject({
        database: 'postgresql://operator',
        frontend: 'https://operator.example',
        key: 'operator-key',
      });
    });

    it('passes nothing it does not have, for the CLI to refuse', () => {
      expect(run({})).toEqual({
        status: 0,
        database: null,
        frontend: null,
        key: null,
        args: ['owner@example.com'],
      });
    });
  },
);
