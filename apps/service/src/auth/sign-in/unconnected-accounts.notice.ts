import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { liveAccountSql } from '../../accounts/deleted-user';
import type { EnvConfig } from '../../config/env.config';
import { rawQuery } from '../../database/raw-query';
import { CLERK_PLACEHOLDER_DOMAIN } from '../../mail/recipient';
import { ResetCodes } from '../local/reset-codes';
import { SignInConnectors } from './sign-in-connectors';
import { CLERK_USER_ID_PATTERN, UNCONNECTED_ACCOUNTS_SQL } from './unconnected-accounts';

/** How many live accounts Clerk made with no password and no identity: those at a real address, and those at a placeholder. */
export interface MadeByClerk {
  reachable: number;
  placeholders: number;
}

/** How this instance lets such an account back in. */
export interface WaysBack {
  passwords: boolean;
  resetCodes: boolean;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The one instruction each kind of account Clerk made gets, or none while there are none. */
export function madeByClerkNotices({ reachable, placeholders }: MadeByClerk, ways: WaysBack): string[] {
  const turnOn = ways.passwords ? '' : 'set LOCAL_AUTH_ENABLED=true, then ';
  const lines: string[] = [];
  if (reachable > 0) {
    const how = ways.resetCodes
      ? `${reachable === 1 ? 'its owner gets' : 'each owner gets'} one with Forgot password on the sign-in page`
      : `${turnOn}set ${reachable === 1 ? 'one' : 'each one'} with sarati-set-password and the account's address`;
    lines.push(
      `${plural(reachable, 'account', 'accounts')} Clerk made ${reachable === 1 ? 'has' : 'have'} no password and no other way in — ${how}.`,
    );
  }
  if (placeholders > 0) {
    lines.push(
      `${plural(placeholders, 'account', 'accounts')} Clerk made ${placeholders === 1 ? 'holds' : 'hold'} a placeholder address ending in @${CLERK_PLACEHOLDER_DOMAIN}, which receives no mail — ${turnOn}set ${placeholders === 1 ? 'its' : 'each'} password with sarati-set-password and that address, which then stays ${placeholders === 1 ? 'its' : 'their'} sign-in address.`,
    );
  }
  return lines;
}

/** Point the operator at the accounts from before this sign-in that cannot get back in alone, one instruction for each. */
@Injectable()
export class UnconnectedAccountsNotice implements OnApplicationBootstrap {
  private readonly logger = new Logger(UnconnectedAccountsNotice.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly connectors: SignInConnectors,
    private readonly resetCodes: ResetCodes,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const oidc = this.connectors.of('oidc');
    const lines = oidc
      ? this.beforeSingleSignOn(await this.unconnectedTo(oidc.provider.issuerKey))
      : madeByClerkNotices(await this.madeByClerk(), {
          passwords: this.config.get('env', { infer: true }).localAuthEnabled,
          resetCodes: this.resetCodes.available,
        });
    for (const line of lines) this.logger.warn(line);
  }

  // Every account Clerk made is among these, and sarati-link-sso connects one to the subject the provider issues.
  private beforeSingleSignOn(n: number): string[] {
    if (n === 0) return [];
    const one = n === 1;
    return [
      `${plural(n, 'account', 'accounts')} from before single sign-on ${one ? 'is' : 'are'} not connected to it — a first sign-in by ${one ? 'its owner' : 'one of their owners'} makes a new, empty account. Connect ${one ? 'it' : 'them'} with sarati-link-sso; sarati-link-sso --list names ${one ? 'it' : 'them'}.`,
    ];
  }

  private async unconnectedTo(issuer: string): Promise<number> {
    const [row] = await rawQuery<{ n: number }>(
      this.dataSource.manager,
      `SELECT count(*)::int AS n FROM (${UNCONNECTED_ACCOUNTS_SQL}) AS waiting`,
      [issuer],
    );
    return row?.n ?? 0;
  }

  private async madeByClerk(): Promise<MadeByClerk> {
    const [row] = await rawQuery<MadeByClerk>(
      this.dataSource.manager,
      `SELECT count(*) FILTER (WHERE NOT placeholder)::int AS reachable, count(*) FILTER (WHERE placeholder)::int AS placeholders
         FROM (SELECT lower(u.email) LIKE $2 AS placeholder FROM users u
                WHERE ${liveAccountSql('u')} AND u.hashed_password IS NULL AND u.clerk_user_id ~ $1
                  AND NOT EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = u.id)) AS stranded`,
      [CLERK_USER_ID_PATTERN, `%@${CLERK_PLACEHOLDER_DOMAIN}`],
    );
    return row ?? { reachable: 0, placeholders: 0 };
  }
}
