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

/** How the account that holds `email`, spelled as `heldAddress` spells it, confirmed signs in — compared as `ix_users_confirmed_email` compares it: its password while passwords are on, then each configured provider it is connected to. */
export async function waysInAt(em: EntityManager, env: EnvConfig, email: string): Promise<WayIn[]> {
  const [account] = await rawQuery<{ password: boolean; issuers: string[] }>(
    em,
    `SELECT u.hashed_password IS NOT NULL AS password,
            ARRAY(SELECT i.issuer FROM user_identities i WHERE i.user_id = u.id) AS issuers
       FROM users u WHERE lower(u.email) = lower($1) AND u.email_verified`,
    [email],
  );
  if (!account) return [];
  const providers = env.signInProviders.filter((p) => account.issuers.includes(p.issuerKey)).map((p) => p.id);
  return [...(account.password && env.localAuthEnabled ? (['password'] as const) : []), ...providers];
}
