import { withoutValues } from './restic';
import type { BackupSettings } from './settings';

const settings: BackupSettings = {
  to: 'https://s3.example.com/copies',
  keyId: '005abc',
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
});
