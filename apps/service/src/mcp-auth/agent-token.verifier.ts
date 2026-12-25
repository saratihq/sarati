import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { TokenExpiredError } from '../auth/auth.errors';
import { secretForms } from '../auth/stored-secret';
import type { TokenVerifier, VerifiedIdentity } from '../auth/token-verifier';
import { rawMutate, rawQuery } from '../database/raw-query';
import { agentsPausedSql } from '../orgs/agents-paused';
import { heldToken, SECRET_PREFIX } from './secrets';

/** An agent's access token resolves to its holder, scoped and pinned to the workspace it was approved for exactly as an API key is, and bound to its one resource. */
@Injectable()
export class AgentTokenVerifier implements TokenVerifier {
  readonly name = 'agent-token';

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  looksUp(token: string): boolean {
    return token.startsWith(SECRET_PREFIX.access);
  }

  async verify(token: string): Promise<VerifiedIdentity | null> {
    if (!this.looksUp(token)) return null;
    const em = this.dataSource.manager;
    const [held] = await rawQuery<{
      grant_id: string;
      user_id: string;
      org_id: string;
      client_name: string | null;
      client_id: string;
      scopes: string[];
      resource: string;
      expired: boolean;
    }>(
      em,
      `SELECT g.id AS grant_id, g.user_id, g.org_id, g.client_name, g.client_id, g.scopes, g.resource,
              t.expires_at <= now() AS expired
         FROM agent_tokens t ${heldToken('$1')} AND t.kind = 'access'`,
      [secretForms(token)],
    );
    if (!held) return null;
    if (held.expired) throw new TokenExpiredError();
    await rawMutate(
      em,
      `UPDATE agent_grants SET last_used_at = now()
        WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')
          AND NOT ${agentsPausedSql('org_id')}`,
      [held.grant_id],
    );
    return {
      userId: held.user_id,
      apiKey: {
        id: held.grant_id,
        name: held.client_name,
        clientId: held.client_id,
        scopes: held.scopes,
        orgId: held.org_id,
        holder: 'agent',
      },
      audience: held.resource,
    };
  }
}
