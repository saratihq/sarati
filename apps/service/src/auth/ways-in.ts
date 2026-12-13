import type { EntityManager } from 'typeorm';

import type { EnvConfig } from '../config/env.config';
import type { SignInProviderId } from '../config/sign-in-providers';
import { rawQuery } from '../database/raw-query';

/** A way into an account: its password, or a provider it holds an identity at. */
export type WayIn = 'password' | SignInProviderId;

/** One configured provider as an account holds it. */
export interface ProviderLink {
  connected: boolean;
  /** The address the provider confirmed when it was connected. */
  email: string | null;
}

/** Each configured provider, connected to `userId` or not. */
export async function providerLinksOf(
  em: EntityManager,
  env: EnvConfig,
  userId: string,
): Promise<Partial<Record<SignInProviderId, ProviderLink>>> {
  const held = await rawQuery<{ issuer: string; email_at_link: string | null }>(
    em,
    'SELECT issuer, email_at_link FROM user_identities WHERE user_id = $1',
    [userId],
  );
  return Object.fromEntries(
    env.signInProviders.map((provider) => {
      const identity = held.find((row) => row.issuer === provider.issuerKey);
      return [provider.id, { connected: identity !== undefined, email: identity?.email_at_link ?? null }];
    }),
  );
}

/** The account that holds `email`, spelled as `heldAddress` spells it, confirmed — compared as `ix_users_confirmed_email` compares it, or, where OPEN_SIGNUP is on and no account holds it so, the oldest live one at the mailbox `canonical_email` reads it as — the address it holds, and how it signs in: its password while passwords are on, then each configured provider it is connected to. */
export async function holderAt(
  em: EntityManager,
  env: EnvConfig,
  email: string,
): Promise<{ address: string; ways: WayIn[] } | null> {
  const [account] = await rawQuery<{ email: string; password: boolean; issuers: string[] }>(
    em,
    `SELECT u.email, u.hashed_password IS NOT NULL AS password,
            ARRAY(SELECT i.issuer FROM user_identities i WHERE i.user_id = u.id) AS issuers
       FROM users u
      WHERE u.email_verified
        AND (lower(u.email) = lower($1)
             OR ($2 AND u.deleted_at IS NULL AND canonical_email(u.email) = canonical_email($1)))
      ORDER BY lower(u.email) = lower($1) DESC, u.created_at, u.id
      LIMIT 1`,
    [email, env.openSignup],
  );
  if (!account) return null;
  const providers = env.signInProviders.filter((p) => account.issuers.includes(p.issuerKey)).map((p) => p.id);
  return {
    address: account.email,
    ways: [...(account.password && env.localAuthEnabled ? (['password'] as const) : []), ...providers],
  };
}

/** How the account {@link holderAt} finds signs in; none when no account holds `email`. */
export async function waysInAt(em: EntityManager, env: EnvConfig, email: string): Promise<WayIn[]> {
  return (await holderAt(em, env, email))?.ways ?? [];
}
