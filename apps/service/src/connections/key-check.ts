import {
  type AuthScheme,
  checkKey,
  type FetchLike,
  type KeyCheck,
  type KeyVerdict,
} from '@sarati/actions-sdk';

import { type AccountNames, accountProbeFor, identityFrom } from '../providers/account-probes';
import { toDirectCredential } from '../providers/direct-credential';
import { isSdkActionType, sdkAuthScheme } from '../providers/sdk-actions.registry';
import { type AccountIdentity, storedAccount } from './account-identity';

const SIGNED_IN = new Set(['managed', 'oauth2']);

/** What the check of an app's keys is here beside what the SDK says of it: more to read, or a check it has none of. */
const OWN_CHECKS: ReadonlyMap<string, Partial<KeyCheck>> = new Map<string, Partial<KeyCheck>>([
  ['asana', { url: 'https://app.asana.com/api/1.0/users/me?opt_fields=gid,name,email' }],
  [
    'github',
    {
      url: 'https://api.github.com/user',
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'sarati' },
      // GitHub answers 403 for a spent request limit too, which says nothing of the key.
      verdictOf: (status, data) => (status === 403 && saysRateLimit(data) ? 'unknown' : undefined),
    },
  ],
  ['linear', { body: { query: '{ viewer { id } organization { id name } }' } }],
]);

function saysRateLimit(data: unknown): boolean {
  return /rate limit/i.test(String((data as { message?: unknown } | null)?.message));
}

/** Apps whose webhooks belong to the person who made them, so another person's key would leave them behind. */
const PERSONAL_WEBHOOKS: ReadonlySet<string> = new Set(['calendly']);

/** Where the answer to an app's key check names the account. */
const ACCOUNTS: ReadonlyMap<string, AccountNames> = new Map<string, AccountNames>([
  ['airtable', user({ id: ['id'], email: ['email'] })],
  ['asana', user({ id: ['data.gid'], name: ['data.name'], email: ['data.email'] })],
  ['calendly', user({ id: ['resource.uri'], name: ['resource.name'], email: ['resource.email'] })],
  ['github', user({ id: ['id'], name: ['name'], email: ['email'], handle: ['login'] })],
  ['intercom', workspace({ id: ['app.id_code'], name: ['app.name'] })],
  ['linear', workspace({ id: ['data.organization.id'], name: ['data.organization.name'] })],
  ['notion', workspace({ id: ['bot.workspace_id'], name: ['bot.workspace_name'] })],
]);

type Paths = Partial<Omit<AccountNames, 'subject'>>;

function user(paths: Paths): AccountNames {
  return { subject: 'user', name: [], id: [], email: [], handle: [], ...paths };
}

function workspace(paths: Paths): AccountNames {
  return { ...user(paths), subject: 'workspace' };
}

/** What an app said of a key: whether it takes it, and whose it is where it says so. */
export interface KeyAnswer {
  verdict: KeyVerdict;
  account: AccountIdentity | null;
}

/** The read that tells whether an app takes a key pasted for it, where it has one. */
export function keyCheckOf(provider: string): KeyCheck | undefined {
  const scheme = sdkAuthScheme(provider);
  if (!scheme) return undefined;
  const check = { ...('keyCheck' in scheme ? scheme.keyCheck : undefined), ...OWN_CHECKS.get(provider) };
  return check.url === undefined ? undefined : { ...check, url: check.url };
}

/** Whether the check of a key pasted for this app can say whose it is. */
export function keyNamesAccount(provider: string): boolean {
  return ACCOUNTS.has(provider);
}

/** Whether a key of another account than `was` can never take its place: a workspace's never does, nor a person's where the app's webhooks are that person's. */
export function neverAnothers(provider: string, was: AccountIdentity): boolean {
  return was.subject === 'workspace' || PERSONAL_WEBHOOKS.has(provider);
}

/** Whether a key can be read out of `credential` for `provider`; of an app without steps of ours, whether there is anything in it. */
export function holdsKey(provider: string, credential: unknown): boolean {
  const scheme = sdkAuthScheme(provider);
  if (scheme) return toDirectCredential(scheme, credential) !== null;
  return typeof credential === 'string'
    ? credential.trim() !== ''
    : credential !== null && credential !== undefined;
}

export type KeyMode = 'test' | 'live';

/** Whether a key is for an app's test data or its live data, where the key itself says so, as Stripe's do. */
export function keyMode(provider: string, credential: unknown): KeyMode | null {
  if (provider !== 'stripe') return null;
  const [, mode] = /\b[sr]k_(test|live)_/.exec(JSON.stringify(credential) ?? '') ?? [];
  return (mode as KeyMode | undefined) ?? null;
}

/** Asks an app once about a key pasted for it; null where it can't be asked. Rejects where the check itself breaks. */
export async function askAboutKey(
  provider: string,
  credential: unknown,
  fetchImpl?: FetchLike,
): Promise<KeyAnswer | null> {
  const scheme = sdkAuthScheme(provider);
  const key = scheme && toDirectCredential(scheme, credential);
  const check = keyCheckOf(provider);
  if (!key || !check) return null;
  let answered: unknown = null;
  const heard: KeyCheck = {
    ...check,
    verdictOf: (status, data) => {
      answered = data;
      return check.verdictOf?.(status, data);
    },
  };
  const verdict = await checkKey({ ...scheme, keyCheck: heard } as AuthScheme, key, { fetchImpl });
  const names = ACCOUNTS.get(provider);
  const account = names && verdict === 'accepted' ? identityFrom(answered, names) : null;
  // Only its id tells one account from another.
  return verdict && { verdict, account: account?.id ? account : null };
}

/** Whether a test of a connection can learn anything: of its sign-in, or of its key, from a read made for it or from asking whose account it is. */
export function checkable(provider: string, authType: string): boolean {
  if (SIGNED_IN.has(authType) || keyCheckOf(provider)) return true;
  const probe = accountProbeFor(provider);
  return probe !== undefined && isSdkActionType(probe.actionId);
}

/** Whether a pasted key could be asked about and never was: a sign-in has proven itself, and so has a key whose account is known. */
export function neverChecked(key: {
  provider: string;
  authType: string;
  lastCheckedAt: Date | null;
  account: unknown;
}): boolean {
  if (SIGNED_IN.has(key.authType) || key.lastCheckedAt || storedAccount(key.account)) return false;
  return checkable(key.provider, key.authType);
}
