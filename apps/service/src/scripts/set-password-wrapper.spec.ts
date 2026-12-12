import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WRAPPER = join(__dirname, '../../docker/sarati-set-password');

describe("the image's sarati-set-password, which hands the CLI the SECRET_KEY the service runs with", () => {
  let dir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sarati-set-password-'));
    mkdirSync(join(dir, 'dist', 'scripts'), { recursive: true });
    writeFileSync(
      join(dir, 'dist', 'scripts', 'set-password.cli.js'),
      'process.stdout.write(JSON.stringify({ key: process.env.SECRET_KEY ?? null, args: process.argv.slice(2) }));',
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (env: Record<string, string>, secrets?: string) => {
    if (secrets !== undefined) writeFileSync(join(dir, 'secrets.env'), secrets);
    const res = spawnSync('/bin/sh', [WRAPPER, 'owner@example.com'], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        DATABASE_URL: 'postgresql://unused',
        SARATI_SERVICE_DIR: dir,
        SARATI_SECRETS_FILE: join(dir, 'secrets.env'),
        ...env,
      },
      encoding: 'utf8',
    });
    return { status: res.status, ...(JSON.parse(res.stdout) as { key: string | null; args: string[] }) };
  };

  it('reads a generated key from the secrets file, the first one it holds', () => {
    expect(run({}, 'FERNET_KEY=f-key\nSECRET_KEY=generated=key\nSECRET_KEY=second\n')).toEqual({
      status: 0,
      key: 'generated=key',
      args: ['owner@example.com'],
    });
  });

  it("keeps the operator's own key over the file's", () => {
    expect(run({ SECRET_KEY: 'operator-key' }, 'SECRET_KEY=generated\n').key).toBe('operator-key');
  });

  it('passes no key when there is neither, for the CLI to refuse', () => {
    expect(run({})).toEqual({ status: 0, key: null, args: ['owner@example.com'] });
    expect(run({}, 'FERNET_KEY=f-key\n').key).toBe('');
  });
});
