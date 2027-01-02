import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { type Credential, recordCredentialMade } from '../auth/credential-events';
import { grantableScopesOf, grantableTeamNamesOf } from '../auth/scopes';
import { secretForms, secretHash, storedAs, storedSecret } from '../auth/stored-secret';
import { TEAM_AGENTS } from '../auth/team-agents';
import { EncryptionService } from '../common/crypto/encryption.service';
import { FernetError } from '../common/crypto/fernet';
import { DomainError } from '../common/domain-error';
import { pkceChallenge } from '../common/pkce';
import type { EnvConfig } from '../config/env.config';
import { isIdShape, newId } from '../database/ids';
import { isForeignKeyViolationOf } from '../database/pg-errors';
import { rawMutate, rawMutateReturning, rawQuery } from '../database/raw-query';
import { sqlOver } from '../database/sql-port';
import { noAgentLetIn, pausedWorkspace } from '../orgs/agents-paused';
import { personalOrgIdSql } from '../orgs/orgs.service';
import { authorizationResponse } from './authorization-response';
import { disconnectAgents } from './disconnect-agents';
import { OAuthError } from './oauth-error';
import { heldToken, mintSecret, sameDigest, SECRET_PREFIX } from './secrets';
import { agentSignIn, type AgentSignInUrls } from './urls';

const REQUEST_TTL_S = 30 * 60;
const CODE_TTL_S = 5 * 60;
/** How long an agent's access token lasts. */
export const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_S = 30 * 24 * 60 * 60;
const AGENT_OF_A_MEMBER = 'agent_grants_membership_fkey';
/** How long after a rotation the refresh token it replaced still gets the same new pair back, for processes that share one agent's credential. */
export const REFRESH_GRACE_S = 60;

/** An authorization request waiting on a person's answer. */
export interface PendingRequest {
  clientId: string;
  clientName: string | null;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  resource: string;
}

/** What the consent page shows of a waiting request: every word of the name is the agent's own. */
export interface RequestView {
  client_id: string;
  client_name: string | null;
  redirect_host: string;
  expires_at: string;
  /** The shared workspaces the person asking may let it into instead of their personal one, by name; none while that is closed. */
  workspaces: { id: string; name: string; agents_paused: boolean }[];
}

/** The token response (RFC 6749 §5.1). */
export interface TokenAnswer {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** An agent a person connected, as Settings lists it. */
export interface ConnectedAgent {
  id: string;
  client_name: string | null;
  client_id: string;
  scopes: string[];
  /** The shared workspace it works in, or null for its person's personal one. */
  workspace: { id: string; name: string; agents_paused: boolean } | null;
  created_at: string;
  last_used_at: string | null;
}

/** Where an approval lets an agent in. */
interface Place {
  id: string;
  personal: boolean;
}

interface RequestRow {
  client_id: string;
  client_name: string | null;
  redirect_uri: string;
  state: string | null;
  code_challenge: string;
  resource: string;
  expires_at: Date;
}

interface CodeRow extends Credential {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  resource: string;
  scopes: string[];
  personal: boolean;
  code_expires_at: Date;
  code_redeemed_at: Date | null;
}

interface RefreshRow {
  token_hash: string;
  grant_id: string;
  client_id: string;
  resource: string;
  scopes: string[];
  personal: boolean;
  used_at: Date | null;
  expires_at: Date;
  successor: string | null;
  successor_expires_in: number | null;
}

type Redeemed = { tokens: TokenAnswer } | { refused: OAuthError };

const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

const requestEnded = (): DomainError =>
  new DomainError('This request has ended. Start again from your assistant.', 404, { code: 'request_ended' });

const noPersonalWorkspace = (): DomainError =>
  new DomainError('This account has no personal workspace, so no assistant can be connected to it.', 409, {
    code: 'no_personal_workspace',
  });

const notAMember = (): DomainError => new DomainError('Not a member of this organization', 403);

const teamAgentsClosed = (): DomainError =>
  new DomainError('An assistant can work only in your personal workspace.', 403, {
    code: 'team_agents_closed',
  });

const invalidGrant = (why: string): OAuthError => new OAuthError('invalid_grant', why);

/** One answer for a code or token that is unknown, expired, revoked or another client's, so a refusal tells a stranger nothing about it. */
const notHeld = (what: 'code' | 'refresh token'): OAuthError =>
  invalidGrant(`The ${what} is not one Sarati issued to this client, or it has ended.`);

/** The approvals people give agents, and the codes and tokens each holds: only a hash of any secret is kept. */
@Injectable()
export class AgentGrantsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly encryption: EncryptionService,
    @Inject(TEAM_AGENTS) private readonly teamAgents: boolean,
  ) {}

  /** This instance's agent sign-in addresses, refused while it is off. */
  urls(): AgentSignInUrls {
    const signIn = agentSignIn(this.config.get('env', { infer: true }));
    if (!signIn.on) throw new DomainError(signIn.why, 404, { code: 'agent_sign_in_off' });
    return signIn.urls;
  }

  /** Keeps `request` for a person to answer; the handle the consent page names it by. */
  async openRequest(request: PendingRequest): Promise<string> {
    const handle = mintSecret();
    await rawQuery(
      this.dataSource.manager,
      `INSERT INTO agent_oauth_requests
              (handle_hash, client_id, client_name, redirect_uri, state, code_challenge, resource, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))`,
      [
        secretHash(handle),
        request.clientId,
        request.clientName,
        request.redirectUri,
        request.state,
        request.codeChallenge,
        request.resource,
        REQUEST_TTL_S,
      ],
    );
    return handle;
  }

  /** The waiting request `handle` names, as `userId` may answer it. */
  async readRequest(userId: string, handle: string): Promise<RequestView> {
    const [row] = await rawQuery<RequestRow>(
      this.dataSource.manager,
      'SELECT * FROM agent_oauth_requests WHERE handle_hash = $1 AND expires_at > now()',
      [secretHash(handle)],
    );
    if (!row) throw requestEnded();
    return {
      client_id: row.client_id,
      client_name: row.client_name,
      redirect_host: new URL(row.redirect_uri).hostname,
      expires_at: row.expires_at.toISOString(),
      workspaces: this.teamAgents ? await this.sharedWorkspacesOf(userId) : [],
    };
  }

  /** Approves a waiting request for `userId` with `scopes`, in their personal workspace as a key is, or in the shared one `workspaceId` names (constitution row 24): where to send the agent, carrying its code. */
  async approve(
    userId: string,
    handle: string,
    scopes: string[],
    workspaceId: string | null = null,
  ): Promise<string> {
    const { issuer } = this.urls();
    return this.dataSource.transaction(async (em) => {
      const place = await this.placeOf(em, userId, workspaceId);
      const granted = place.personal ? grantableScopesOf(scopes, 'agent') : grantableTeamNamesOf(scopes);
      const request = await this.takeRequest(em, handle);
      const code = mintSecret(SECRET_PREFIX.code);
      await rawQuery(
        em,
        `INSERT INTO agent_grants (id, user_id, org_id, client_id, client_name, scopes, resource, redirect_uri,
                                   code_challenge, code_hash, code_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::json, $7, $8, $9, $10, now() + make_interval(secs => $11))`,
        [
          newId(),
          userId,
          place.id,
          request.client_id,
          request.client_name,
          JSON.stringify(granted),
          request.resource,
          request.redirect_uri,
          request.code_challenge,
          storedSecret(code, place.personal),
          CODE_TTL_S,
        ],
      ).catch((err: unknown) => {
        throw isForeignKeyViolationOf(err, AGENT_OF_A_MEMBER) ? notAMember() : err;
      });
      await rawMutate(em, 'UPDATE agent_oauth_clients SET granted_at = now() WHERE client_id = $1', [
        request.client_id,
      ]);
      return authorizationResponse(request.redirect_uri, issuer, { code, state: request.state });
    });
  }

  /** Denies a waiting request: where to send the agent, told it was refused. */
  async deny(handle: string): Promise<string> {
    const { issuer } = this.urls();
    const request = await this.takeRequest(this.dataSource.manager, handle);
    return authorizationResponse(request.redirect_uri, issuer, {
      error: 'access_denied',
      error_description: 'The person declined to connect this assistant.',
      state: request.state,
    });
  }

  /** Redeems a code once, for `clientId` at the redirect URI, verifier and resource it was issued for; a second try disconnects the agent. */
  async redeemCode(
    clientId: string,
    p: { code: string; redirectUri: string | undefined; codeVerifier: string | undefined; resource: string },
  ): Promise<TokenAnswer> {
    const outcome = await this.dataSource.transaction(async (em): Promise<Redeemed> => {
      const [grant] = await rawQuery<CodeRow>(
        em,
        `SELECT g.id, g.user_id, g.org_id, g.client_name AS name, g.client_id, g.redirect_uri, g.code_challenge,
                g.resource, g.scopes, g.code_expires_at, g.code_redeemed_at, o.is_personal AS personal
           FROM agent_grants g JOIN organizations o ON o.id = g.org_id
          WHERE ${storedAs('g.code_hash', 'o.is_personal', '$1')} FOR UPDATE OF g`,
        [secretForms(p.code)],
      );
      if (!grant) return { refused: notHeld('code') };
      if (grant.code_redeemed_at) {
        await disconnectAgents(em, 'g.id = $1', [grant.id], 'code_reused');
        return {
          refused: invalidGrant('The code was already used, so the agent it connected is disconnected.'),
        };
      }
      const refused = this.codeFault(grant, clientId, p);
      if (refused) return { refused };
      await rawMutate(em, 'UPDATE agent_grants SET code_redeemed_at = now() WHERE id = $1', [grant.id]);
      await recordCredentialMade(sqlOver(em), 'agent', grant, grant.scopes);
      return { tokens: await this.issueTokens(em, grant) };
    });
    if ('refused' in outcome) throw outcome.refused;
    return outcome.tokens;
  }

  /** Swaps a refresh token for a new pair, once; within {@link REFRESH_GRACE_S} of that, and until that pair is itself rotated, the same pair again; any other reuse disconnects the agent. */
  async refresh(clientId: string, refreshToken: string, resource: string): Promise<TokenAnswer> {
    const outcome = await this.dataSource.transaction(async (em): Promise<Redeemed> => {
      const held = await this.lockedRefresh(em, refreshToken);
      if (!held || held.client_id !== clientId) return { refused: notHeld('refresh token') };
      const again = held.used_at ? this.successorOf(held) : null;
      if (held.used_at && !again) {
        await disconnectAgents(em, 'g.id = $1', [held.grant_id], 'token_reused');
        return { refused: invalidGrant('The refresh token was already used, so the agent is disconnected.') };
      }
      if (held.expires_at.getTime() <= Date.now()) return { refused: notHeld('refresh token') };
      if (held.resource !== resource) {
        return {
          refused: new OAuthError(
            'invalid_target',
            'The resource is not the one this agent was approved for.',
          ),
        };
      }
      return { tokens: again ?? (await this.rotate(em, held)) };
    });
    if ('refused' in outcome) throw outcome.refused;
    return outcome.tokens;
  }

  /** Disconnects the agent `token` belongs to when `clientId` holds it (RFC 7009); a token it does not hold changes nothing. */
  async revokeToken(clientId: string, token: string): Promise<void> {
    await this.dataSource.transaction((em) => {
      return disconnectAgents(
        em,
        `g.client_id = $2 AND g.id = (SELECT t.grant_id FROM agent_tokens t ${heldToken('$1')})`,
        [secretForms(token), clientId],
        'agent',
      );
    });
  }

  /** The agents `userId` connected, newest first. */
  async connectedAgents(userId: string): Promise<ConnectedAgent[]> {
    const rows = await rawQuery<
      Omit<ConnectedAgent, 'created_at' | 'last_used_at'> & { created_at: Date; last_used_at: Date | null }
    >(
      this.dataSource.manager,
      `SELECT g.id, g.client_name, g.client_id, g.scopes, g.created_at, g.last_used_at,
              CASE WHEN NOT o.is_personal
                   THEN json_build_object('id', o.id, 'name', o.name, 'agents_paused', o.agents_paused) END AS workspace
         FROM agent_grants g JOIN organizations o ON o.id = g.org_id
        WHERE g.user_id = $1 AND g.code_redeemed_at IS NOT NULL
        ORDER BY g.created_at DESC, g.id`,
      [userId],
    );
    return rows.map((r) => ({
      ...r,
      created_at: r.created_at.toISOString(),
      last_used_at: r.last_used_at?.toISOString() ?? null,
    }));
  }

  /** Disconnects one of `userId`'s agents: its tokens stop working at once. */
  async disconnect(userId: string, grantId: string): Promise<void> {
    const gone = isIdShape(grantId)
      ? await this.dataSource.transaction((em) => {
          return disconnectAgents(em, 'g.id = $1 AND g.user_id = $2', [grantId, userId], 'holder');
        })
      : 0;
    if (gone === 0) throw new DomainError('Connected agent not found', 404);
  }

  /** A refresh token and its grant, read once the grant is locked: every rotation and disconnection in a grant takes that lock first. */
  private async lockedRefresh(em: EntityManager, refreshToken: string): Promise<RefreshRow | undefined> {
    const forms = secretForms(refreshToken);
    await rawQuery(
      em,
      `SELECT 1 FROM agent_grants
        WHERE id = (SELECT t.grant_id FROM agent_tokens t ${heldToken('$1')} AND t.kind = 'refresh')
          FOR UPDATE`,
      [forms],
    );
    const [held] = await rawQuery<RefreshRow>(
      em,
      `SELECT t.token_hash, t.grant_id, g.client_id, g.resource, g.scopes, o.is_personal AS personal,
              t.used_at, t.expires_at,
              CASE WHEN t.used_at > clock_timestamp() - make_interval(secs => $2) THEN t.successor_sealed END
                AS successor,
              GREATEST(0, $3 - ceil(extract(epoch FROM clock_timestamp() - t.used_at)))::int AS successor_expires_in
         FROM agent_tokens t ${heldToken('$1')} AND t.kind = 'refresh'`,
      [forms, REFRESH_GRACE_S, ACCESS_TTL_S],
    );
    return held;
  }

  /** Issues the pair that replaces `held`, keeping it sealed on `held` for the grace; the grant's older copy goes, so one chain stays live. */
  private async rotate(em: EntityManager, held: RefreshRow): Promise<TokenAnswer> {
    await rawMutate(
      em,
      'UPDATE agent_tokens SET successor_sealed = NULL WHERE grant_id = $1 AND successor_sealed IS NOT NULL',
      [held.grant_id],
    );
    const tokens = await this.issueTokens(em, { ...held, id: held.grant_id });
    await rawMutate(
      em,
      'UPDATE agent_tokens SET used_at = clock_timestamp(), successor_sealed = $2 WHERE token_hash = $1',
      [held.token_hash, this.sealed(tokens)],
    );
    return tokens;
  }

  /** Sealed with this instance's FERNET_KEY, or not kept at all without one, so a reuse then disconnects the agent (fail closed). */
  private sealed(tokens: TokenAnswer): string | null {
    if (!this.encryption.canEncrypt()) return null;
    return this.encryption.encryptToken(JSON.stringify([tokens.access_token, tokens.refresh_token]));
  }

  /** The pair `held` was rotated into, while its grace lasts and this instance can open it. */
  private successorOf(held: RefreshRow): TokenAnswer | null {
    if (!held.successor || !this.encryption.canEncrypt()) return null;
    let opened: string;
    try {
      opened = this.encryption.decryptToken(held.successor);
    } catch (err) {
      if (err instanceof FernetError) return null;
      throw err;
    }
    const [access, refresh] = JSON.parse(opened) as [string, string];
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: held.successor_expires_in ?? 0,
      refresh_token: refresh,
      scope: held.scopes.join(' '),
    };
  }

  /** The shared workspaces `userId` is a member of, by name. */
  private sharedWorkspacesOf(userId: string): Promise<RequestView['workspaces']> {
    return rawQuery(
      this.dataSource.manager,
      `SELECT o.id, o.name, o.agents_paused FROM org_members m JOIN organizations o ON o.id = m.org_id
        WHERE m.user_id = $1 AND o.id IS DISTINCT FROM ${personalOrgIdSql('$1')}
        ORDER BY lower(o.name), o.id`,
      [userId],
    );
  }

  /** Where `userId` may let an agent in: their personal workspace when `workspaceId` names none, else that one, refused unless they are its member and, when it is shared, agents may be let in there now. */
  private async placeOf(em: EntityManager, userId: string, workspaceId: string | null): Promise<Place> {
    if (workspaceId !== null && !isIdShape(workspaceId)) throw notAMember();
    const [place] = await rawQuery<Place>(
      em,
      `SELECT m.org_id AS id, m.org_id IS NOT DISTINCT FROM ${personalOrgIdSql('$1')} AS personal FROM org_members m
        WHERE m.user_id = $1 AND m.org_id = coalesce($2::uuid, ${personalOrgIdSql('$1')})`,
      [userId, workspaceId],
    );
    if (!place) throw workspaceId === null ? noPersonalWorkspace() : notAMember();
    if (place.personal) return place;
    if (!this.teamAgents) throw teamAgentsClosed();
    const paused = await pausedWorkspace(em, place.id);
    if (paused !== null) throw noAgentLetIn(paused);
    return place;
  }

  private async takeRequest(em: EntityManager, handle: string): Promise<RequestRow> {
    const [request] = await rawMutateReturning<RequestRow>(
      em,
      'DELETE FROM agent_oauth_requests WHERE handle_hash = $1 RETURNING *',
      [secretHash(handle)],
    );
    if (!request || request.expires_at.getTime() <= Date.now()) throw requestEnded();
    return request;
  }

  private codeFault(
    grant: CodeRow,
    clientId: string,
    p: { redirectUri: string | undefined; codeVerifier: string | undefined; resource: string },
  ): OAuthError | null {
    if (grant.client_id !== clientId || grant.code_expires_at.getTime() <= Date.now()) return notHeld('code');
    if (p.redirectUri !== grant.redirect_uri) {
      return invalidGrant('The redirect_uri is not the one the code was issued for.');
    }
    if (!p.codeVerifier || !VERIFIER.test(p.codeVerifier)) {
      return new OAuthError('invalid_request', 'A PKCE code_verifier of 43 to 128 characters is required.');
    }
    if (!sameDigest(pkceChallenge(p.codeVerifier), grant.code_challenge)) {
      return invalidGrant('The code_verifier does not match the code_challenge.');
    }
    if (p.resource !== grant.resource) {
      return new OAuthError('invalid_target', 'The resource is not the one the code was issued for.');
    }
    return null;
  }

  private async issueTokens(
    em: EntityManager,
    grant: { id: string; scopes: string[]; personal: boolean },
  ): Promise<TokenAnswer> {
    const access = mintSecret(SECRET_PREFIX.access);
    const refresh = mintSecret(SECRET_PREFIX.refresh);
    await rawQuery(
      em,
      `INSERT INTO agent_tokens (token_hash, grant_id, kind, expires_at)
       VALUES ($1, $3, 'access', now() + make_interval(secs => $4)),
              ($2, $3, 'refresh', now() + make_interval(secs => $5))`,
      [
        storedSecret(access, grant.personal),
        storedSecret(refresh, grant.personal),
        grant.id,
        ACCESS_TTL_S,
        REFRESH_TTL_S,
      ],
    );
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_S,
      refresh_token: refresh,
      scope: grant.scopes.join(' '),
    };
  }
}
