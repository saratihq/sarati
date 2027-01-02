import { parseRecipient } from '../mail/recipient';

/** The settings a backup needs, by name. */
export const BACKUP_SETTINGS = [
  'SARATI_BACKUP_TO',
  'SARATI_BACKUP_KEY_ID',
  'SARATI_BACKUP_KEY',
  'SARATI_BACKUP_PASSPHRASE',
  'SARATI_BACKUP_EMAIL',
] as const;

const MAX_GB = 'SARATI_BACKUP_MAX_GB';
const DEFAULT_MAX_GB = 9;
const GB = 1e9;
const MIN_PASSPHRASE = 20;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Where backups go, what opens them, and who hears about them. */
export interface BackupSettings {
  /** `https://<endpoint>/<bucket>`, without a closing slash. */
  to: string;
  keyId: string;
  key: string;
  passphrase: string;
  email: string;
  /** What the bucket may hold, or null for no limit. */
  maxBytes: number | null;
}

/** The settings, or every reason why no backup can be made with them; no reason repeats a value. */
export type SettingsRead = { settings: BackupSettings; wrong: [] } | { settings: null; wrong: string[] };

function bucketOf(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
  const bucket = /^\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  if (!secure || !bucket || url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}/${bucket}`;
}

export function readSettings(env: Record<string, string | undefined>): SettingsRead {
  const [to, keyId, key, , email] = BACKUP_SETTINGS.map((name) => env[name]?.trim() ?? '');
  const passphrase = env.SARATI_BACKUP_PASSPHRASE ?? '';
  const wrong = BACKUP_SETTINGS.filter((name) => !env[name]?.trim()).map((name) => `${name} is missing.`);

  const bucket = bucketOf(to!);
  if (to && !bucket) wrong.push('SARATI_BACKUP_TO is not an address like https://<endpoint>/<bucket>.');
  if (passphrase.trim() && passphrase.length < MIN_PASSPHRASE) {
    wrong.push(`SARATI_BACKUP_PASSPHRASE is shorter than ${MIN_PASSPHRASE} characters.`);
  }
  if (passphrase.trim() && passphrase !== passphrase.trim()) {
    wrong.push('SARATI_BACKUP_PASSPHRASE begins or ends with a space.');
  }
  const recipient = parseRecipient(email!);
  if (email && !recipient) wrong.push('SARATI_BACKUP_EMAIL is not an email address.');
  const maxGb = env[MAX_GB]?.trim() ? Number(env[MAX_GB]) : DEFAULT_MAX_GB;
  if (!Number.isFinite(maxGb) || maxGb < 0) wrong.push(`${MAX_GB} is not a number of gigabytes.`);

  if (wrong.length > 0 || !bucket || !recipient) return { settings: null, wrong };
  return {
    settings: {
      to: bucket,
      keyId: keyId!,
      key: key!,
      passphrase,
      email: recipient,
      maxBytes: maxGb === 0 ? null : maxGb * GB,
    },
    wrong: [],
  };
}
