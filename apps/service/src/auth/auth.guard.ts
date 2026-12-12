import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';

import { DomainError } from '../common/domain-error';
import type { EnvConfig } from '../config/env.config';
import type { UserEntity } from '../database/entities/user.entity';
import { OrgsService } from '../orgs/orgs.service';
import { InvalidTokenError, TokenExpiredError } from './auth.errors';
import { ScopeEnforcer } from './scope-enforcer';
import { attachPrincipal, KEY_SCOPED_TO_OTHER_ORG, reachesOrg, type Principal } from './principal';
import { SessionStore } from './sessions/session-store';
import { TOKEN_VERIFIERS, type TokenVerifier, type VerifiedIdentity } from './token-verifier';
import { UserProvisioningService } from './user-provisioning.service';

/** Who a verified token turned out to be: the account, and for a session, its row and when its holder last proved who they are. */
interface Resolved {
  user: UserEntity;
  apiKey?: { scopes: string[] | null; orgId: string };
  session: { id: string; authenticatedAt: Date } | null;
}

/** Runs the verifier chain and attaches the principal, carrying the request's active org (X-Org-Id → personal). */
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly logger = new Logger(AuthGuard.name);

  constructor(
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly provisioning: UserProvisioningService,
    private readonly sessions: SessionStore,
    private readonly orgs: OrgsService,
    @Inject(TOKEN_VERIFIERS) private readonly verifiers: readonly TokenVerifier[],
    private readonly scopes: ScopeEnforcer,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const env = this.config.get('env', { infer: true });
    const req = context.switchToHttp().getRequest<Request>();

    if (env.mockAuth) {
      const user = await this.provisioning.getOrCreateMockUser();
      await this.attach(req, { user, session: null }, new Date());
      return true;
    }

    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : undefined;
    if (!token) {
      context.switchToHttp().getResponse<Response>().setHeader('WWW-Authenticate', 'Bearer');
      // `no_credentials` says the CLIENT sent nothing — not that a stored session is dead.
      throw new UnauthorizedException({ detail: 'Not authenticated', code: 'no_credentials' });
    }

    try {
      for (const verifier of this.verifiers) {
        const identity = await verifier.verify(token);
        if (!identity) continue;
        const resolved = await this.resolve(identity);
        if (!resolved)
          throw new InvalidTokenError('Token identity did not resolve to a live session and user');
        const principal = await this.attach(req, resolved, resolved.session?.authenticatedAt ?? null);
        // Here, not a global guard: Nest runs those before any principal exists.
        this.scopes.enforce(principal, context);
        return true;
      }
      throw new InvalidTokenError('No verifier accepted the token');
    } catch (err) {
      if (err instanceof TokenExpiredError || err instanceof InvalidTokenError) {
        // Operator-only: the 401 body stays generic so it tells an attacker nothing about the token.
        this.logger.warn(`Token rejected: ${err.message}`);
      }
      if (err instanceof TokenExpiredError) {
        throw new UnauthorizedException({ detail: 'Token expired', code: 'token_expired' });
      }
      if (err instanceof InvalidTokenError) {
        throw new UnauthorizedException({ detail: 'Invalid token', code: 'token_rejected' });
      }
      throw err;
    }
  }

  /** The account a verified token names: a session only while its row is live, a key or a Clerk subject by its user. */
  private async resolve(identity: VerifiedIdentity): Promise<Resolved | null> {
    if (identity.sessionId && identity.userId) {
      const live = await this.sessions.liveUser(identity.sessionId, identity.userId);
      return (
        live && {
          user: live.user,
          session: { id: identity.sessionId, authenticatedAt: live.authenticatedAt },
        }
      );
    }
    const user = identity.userId
      ? await this.provisioning.getById(identity.userId)
      : identity.clerkUserId
        ? await this.provisioning.getOrProvision(identity.clerkUserId)
        : null;
    return user && { user, apiKey: identity.apiKey, session: null };
  }

  /** Resolve the active org and attach the principal; a key acts in its own org, and another asked for is refused, not coerced. */
  private async attach(req: Request, resolved: Resolved, signedInAt: Date | null): Promise<Principal> {
    const { user, apiKey } = resolved;
    const raw = req.headers['x-org-id'];
    const requested = (Array.isArray(raw) ? raw[0] : raw)?.trim();

    const active = await this.orgs.resolveActiveOrg(user.id, apiKey ? apiKey.orgId : requested);
    const principal: Principal = apiKey
      ? {
          kind: 'api_key',
          user,
          activeOrgId: active.orgId,
          activeOrgRole: active.role,
          scopes: apiKey.scopes,
          keyOrgId: apiKey.orgId,
        }
      : {
          kind: 'user',
          user,
          activeOrgId: active.orgId,
          activeOrgRole: active.role,
          signedInAt,
          sessionId: resolved.session?.id ?? null,
        };
    if (requested && !reachesOrg(principal, requested)) throw new DomainError(KEY_SCOPED_TO_OTHER_ORG, 403);
    attachPrincipal(req, principal);
    return principal;
  }
}
