import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';

import { DomainError } from '../common/domain-error';
import type { EnvConfig } from '../config/env.config';
import type { UserEntity } from '../database/entities/user.entity';
import { bearerChallenge, PROTECTED_RESOURCE, type BearerError } from '../mcp-auth/protected-resource';
import { agentSignIn } from '../mcp-auth/urls';
import { OrgsService } from '../orgs/orgs.service';
import { InvalidTokenError, TokenExpiredError } from './auth.errors';
import { readBearer } from './bearer';
import { SCOPE_METADATA } from './scope.decorator';
import { ScopeEnforcer } from './scope-enforcer';
import { teamScopesOf } from './scopes';
import { attachPrincipal, isTeamKey, reachesOrg, scopedToOtherOrg, type Principal } from './principal';
import { RequestLimits } from './request-limits';
import { SessionStore } from './sessions/session-store';
import { TOKEN_VERIFIERS, type TokenVerifier, type VerifiedIdentity } from './token-verifier';
import { UserProvisioningService } from './user-provisioning.service';

/** Who a verified token turned out to be: the account, and for a session, its row. */
interface Resolved {
  user: UserEntity;
  apiKey?: VerifiedIdentity['apiKey'];
  sessionId: string | null;
}

/** The OAuth protected resource a route serves while agent sign-in is on: the audience a token must name there. */
interface Served {
  audience: string;
  challenge: (error?: BearerError) => string;
}

/** Runs the verifier chain and attaches the principal, carrying the request's active org (X-Org-Id → personal). */
@Injectable()
export class AuthGuard implements CanActivate {
  /** Leaves this guard's routes to {@link RequestLimits} once their caller is known, not to the global limiter before. */
  static readonly countsRequests = true;

  private readonly logger = new Logger(AuthGuard.name);

  constructor(
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly provisioning: UserProvisioningService,
    private readonly sessions: SessionStore,
    private readonly orgs: OrgsService,
    @Inject(TOKEN_VERIFIERS) private readonly verifiers: readonly TokenVerifier[],
    private readonly scopes: ScopeEnforcer,
    private readonly reflector: Reflector,
    private readonly limits: RequestLimits,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const env = this.config.get('env', { infer: true });
    const req = context.switchToHttp().getRequest<Request>();

    if (env.mockAuth) {
      const user = await this.provisioning.getOrCreateMockUser();
      await this.limits.countCaller(context, { userId: user.id, provedAt: null, credentialId: null });
      await this.attach(req, { user, sessionId: null }, new Date());
      return true;
    }

    const res = context.switchToHttp().getResponse<Response>();
    const served = this.served(context, env);
    const credential = readBearer(req.headers.authorization);
    if (credential.kind === 'absent') {
      await this.limits.countAddress(context);
      res.setHeader('WWW-Authenticate', served?.challenge() ?? 'Bearer');
      // `no_credentials` says the CLIENT sent no Bearer credential — not that a stored session is dead.
      throw new UnauthorizedException({ detail: 'Not authenticated', code: 'no_credentials' });
    }

    const token = credential.kind === 'token' ? credential.token : '';
    const looksUp = this.verifiers.some((verifier) => verifier.looksUp(token));
    const check = this.limits.check(context, token, looksUp);
    try {
      if (credential.kind === 'malformed')
        throw new InvalidTokenError('The Bearer credential is not token68');
      for (const verifier of this.verifiers) {
        const identity = await verifier.verify(token);
        if (!identity) continue;
        if (identity.audience !== undefined && identity.audience !== served?.audience)
          throw new InvalidTokenError(
            'An agent access token was presented somewhere other than its resource',
          );
        const resolved = await this.resolve(identity);
        if (!resolved)
          throw new InvalidTokenError('Token identity did not resolve to a live session and user');
        await check.accepted({
          userId: resolved.user.id,
          provedAt: identity.authenticatedAt ?? null,
          credentialId: resolved.apiKey?.id ?? null,
        });
        const principal = await this.attach(req, resolved, identity.authenticatedAt ?? null);
        // Here, not a global guard: Nest runs those before any principal exists.
        this.scopes.refuseClosed(principal, context);
        this.enforceScopes(principal, context, served, res);
        return true;
      }
      throw new InvalidTokenError('No verifier accepted the token');
    } catch (err) {
      check.failed(err);
      if (err instanceof TokenExpiredError || err instanceof InvalidTokenError) {
        // Operator-only: the 401 body stays generic so it tells an attacker nothing about the token.
        this.logger.warn(`Token rejected: ${err.message}`);
        if (served) res.setHeader('WWW-Authenticate', served.challenge('invalid_token'));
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

  /** The protected resource this route is, or undefined for every other route and while agent sign-in is off, when no token names it. */
  private served(context: ExecutionContext, env: EnvConfig): Served | undefined {
    const targets = [context.getHandler(), context.getClass()];
    if (!this.reflector.getAllAndOverride<boolean>(PROTECTED_RESOURCE, targets)) return undefined;
    const signIn = agentSignIn(env);
    if (!signIn.on) return undefined;
    const scopes = this.reflector.getAllAndOverride<string[] | undefined>(SCOPE_METADATA, targets) ?? [];
    return {
      audience: signIn.urls.resource,
      challenge: (error) => bearerChallenge(signIn.urls, scopes, error),
    };
  }

  private enforceScopes(
    principal: Principal,
    context: ExecutionContext,
    served: Served | undefined,
    res: Response,
  ): void {
    try {
      this.scopes.enforce(principal, context);
    } catch (err) {
      if (served && err instanceof ForbiddenException)
        res.setHeader('WWW-Authenticate', served.challenge('insufficient_scope'));
      throw err;
    }
  }

  /** The account a verified token names: a session only while its row is live, a key by its user. */
  private async resolve(identity: VerifiedIdentity): Promise<Resolved | null> {
    if (identity.sessionId && identity.userId) {
      const user = await this.sessions.liveUser(identity.sessionId, identity.userId);
      return user && { user, sessionId: identity.sessionId };
    }
    const user = identity.userId ? await this.provisioning.getById(identity.userId) : null;
    return user && { user, apiKey: identity.apiKey, sessionId: null };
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
          id: apiKey.id,
          name: apiKey.name,
          clientId: apiKey.clientId,
          user,
          activeOrgId: active.orgId,
          activeOrgRole: active.role,
          scopes: active.isPersonal ? apiKey.scopes : teamScopesOf(apiKey.scopes),
          keyOrgId: apiKey.orgId,
          personal: active.isPersonal,
          holder: apiKey.holder,
        }
      : {
          kind: 'user',
          user,
          activeOrgId: active.orgId,
          activeOrgRole: active.role,
          signedInAt,
          sessionId: resolved.sessionId,
        };
    if (requested && !reachesOrg(principal, requested))
      throw new DomainError(scopedToOtherOrg(principal), 403);
    if (apiKey && isTeamKey(principal)) await this.orgs.refuseWhilePaused(apiKey.orgId);
    attachPrincipal(req, principal);
    return principal;
  }
}
