import { readSettings } from './settings';

const GOOD = {
  SARATI_BACKUP_TO: 'https://s3.us-east-005.backblazeb2.com/my-copies',
  SARATI_BACKUP_KEY_ID: 'key-id',
  SARATI_BACKUP_KEY: 'the-key',
  SARATI_BACKUP_PASSPHRASE: 'correct horse battery staple',
  SARATI_BACKUP_EMAIL: 'owner@example.com',
};

describe('readSettings', () => {
  it('reads all five, with 9 GB as the maximum', () => {
    expect(readSettings({ ...GOOD, SARATI_BACKUP_TO: `${GOOD.SARATI_BACKUP_TO}/ ` })).toEqual({
      settings: {
        to: GOOD.SARATI_BACKUP_TO,
        keyId: 'key-id',
        key: 'the-key',
        passphrase: 'correct horse battery staple',
        email: 'owner@example.com',
        maxBytes: 9e9,
      },
      wrong: [],
    });
  });

  it('takes another maximum, and 0 for none', () => {
    expect(readSettings({ ...GOOD, SARATI_BACKUP_MAX_GB: '20' }).settings?.maxBytes).toBe(20e9);
    expect(readSettings({ ...GOOD, SARATI_BACKUP_MAX_GB: '0' }).settings?.maxBytes).toBeNull();
  });

  it.each(Object.keys(GOOD))('names %s when it is missing', (name) => {
    expect(readSettings({ ...GOOD, [name]: ' ' })).toEqual({
      settings: null,
      wrong: [`${name} is missing.`],
    });
  });

  it.each([
    ['SARATI_BACKUP_TO', 'http://storage.example.com/copies'],
    ['SARATI_BACKUP_TO', 'https://storage.example.com'],
    ['SARATI_BACKUP_TO', 'https://storage.example.com/copies/folder'],
    ['SARATI_BACKUP_TO', 'https://user:pw@storage.example.com/copies'],
    ['SARATI_BACKUP_TO', 'my-copies'],
    ['SARATI_BACKUP_PASSPHRASE', 'nineteen characters'],
    ['SARATI_BACKUP_PASSPHRASE', 'a passphrase with a space after it '],
    ['SARATI_BACKUP_EMAIL', 'owner'],
    ['SARATI_BACKUP_MAX_GB', 'nine'],
    ['SARATI_BACKUP_MAX_GB', '-1'],
  ])('refuses a wrong %s without repeating it (%s)', (name, value) => {
    const { settings, wrong } = readSettings({ ...GOOD, [name]: value });
    expect(settings).toBeNull();
    expect(wrong).toHaveLength(1);
    expect(wrong[0]).toContain(name);
    expect(wrong[0]).not.toContain(value);
  });
});
