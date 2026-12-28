import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const FILES = join(__dirname, '../../../../docker/all-in-one');

describe("the one-container image's hand-over of SARATI_BACKUP_* to the backup alone", () => {
  let dir = '';
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'sarati-backup-settings-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const sh = (script: string, env: Record<string, string> = {}): string => {
    const run = spawnSync(
      '/bin/sh',
      ['-c', `set -e; . "${FILES}/runtime-env.sh"; . "${FILES}/backup-settings.sh"; ${script}`],
      {
        cwd: dir,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
        encoding: 'utf8',
      },
    );
    if (run.status !== 0) throw new Error(run.stderr);
    return run.stdout;
  };
  const TAKE = 'if take_backup_settings ./run/settings; then echo on; else echo off; fi; env';

  it('moves every one into a file of its own, running nothing a value holds', () => {
    const passphrase = `it's $(touch RAN) \`touch RAN\` "x" \\ ; touch RAN`;
    const env = {
      SARATI_BACKUP_PASSPHRASE: passphrase,
      SARATI_BACKUP_KEY: 'k',
      SARATI_BACKUP_OLD: 'x',
      SARATI_URL: 'u',
    };
    const left = sh(TAKE, env);
    expect(left).toMatch(/^on\n/);
    expect(left).toContain('SARATI_URL=u');
    expect(left).not.toContain('SARATI_BACKUP_');
    expect(statSync(join(dir, 'run/settings')).mode & 0o777).toBe(0o600);
    expect(
      sh('. ./run/settings; printf "%s|%s" "$SARATI_BACKUP_PASSPHRASE" "$(env | grep -c ^SARATI_BACKUP_)"'),
    ).toBe(`${passphrase}|3`);
    expect(existsSync(join(dir, 'RAN'))).toBe(false);
  });

  it('says that none is set, a value left empty counting as none, and forgets those of an earlier start', () => {
    expect(sh(TAKE, { SARATI_BACKUP_KEY: 'earlier' })).toMatch(/^on\n/);
    const left = sh(TAKE, { SARATI_BACKUP_KEY: '' });
    expect(left).toMatch(/^off\n/);
    expect(left).not.toContain('SARATI_BACKUP_');
    expect(sh('. ./run/settings; printf "%s" "$SARATI_BACKUP_KEY"')).toBe('');
  });
});
