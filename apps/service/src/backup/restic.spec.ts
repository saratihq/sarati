import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { reasonOf, Restic, withoutValues } from './restic';
import type { BackupSettings } from './settings';

const settings: BackupSettings = {
  to: 'https://s3.example.com/copies',
  keyId: '005abcdef012',
  key: 'K005secret',
  passphrase: 'a passphrase of twenty',
  email: 'owner@example.com',
  maxBytes: null,
};

describe('what restic says', () => {
  it('is passed on without any value of the settings', () => {
    const said = `Fatal: s3:${settings.to}/x refused ${settings.keyId} and ${settings.key}, ${settings.key} again, for ${settings.passphrase} of ${settings.email}`;
    expect(withoutValues(said, settings)).toBe(
      'Fatal: s3:[…]/x refused […] and […], […] again, for […] of […]',
    );
  });

  it('is not garbled by a value that is empty or a few letters long', () => {
    const said = 'Fatal: an empty password is not allowed by default';
    for (const passphrase of ['', 'a', 'pass']) {
      expect(withoutValues(said, { ...settings, passphrase })).toBe(said);
    }
  });

  it('names what the command said whose output it was to save', () => {
    const failed = 'Fatal: unable to save snapshot: command failed: exit status 1';
    const dump = 'pg_dump: error: server version: 17.2; pg_dump version: 16.11';
    expect(reasonOf(`${dump}\npg_dump: detail: more\n${failed}\n`)).toBe(dump);
    expect(reasonOf(`${failed}\n`)).toBe(failed);
    expect(reasonOf(`${dump}\nFatal: the storage said no\n`)).toBe('Fatal: the storage said no');
  });

  it('names it also when restic passes none of it on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sarati-restic-'));
    const path = process.env.PATH;
    const deaf = `#!/bin/sh
while [ "$1" != -- ]; do shift; done
shift
"$@" >/dev/null 2>&1 || { echo "Fatal: unable to save snapshot: command failed: exit status $?" >&2; exit 1; }
`;
    writeFileSync(join(dir, 'restic'), deaf);
    chmodSync(join(dir, 'restic'), 0o755);
    process.env.PATH = `${dir}${delimiter}${path}`;
    try {
      const dump = ['sh', '-c', 'echo "pg_dump: error: the connection is gone" >&2; exit 1'];
      await expect(new Restic(settings, 'x').saveOutputOf('sarati.dump', dump)).rejects.toThrow(
        'restic could not save sarati.dump: pg_dump: error: the connection is gone',
      );
    } finally {
      process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
