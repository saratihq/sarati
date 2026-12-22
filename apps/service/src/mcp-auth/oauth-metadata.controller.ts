import { Controller, Get, Logger, type OnModuleInit, Req } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';

import { DomainError } from '../common/domain-error';
import type { EnvConfig } from '../config/env.config';
import { authorizationServerMetadata, protectedResourceMetadata } from './metadata';
import { agentSignIn, type AgentSignInUrls, withoutTrailingSlashes } from './urls';

const RESOURCE_ROOT = '/.well-known/oauth-protected-resource';

/** The discovery documents an agent reads to sign in (RFC 9728, RFC 8414): public, and absent while agent sign-in is off. */
@Controller('.well-known')
export class OAuthMetadataController implements OnModuleInit {
  private readonly logger = new Logger(OAuthMetadataController.name);

  constructor(private readonly config: ConfigService<{ env: EnvConfig }, true>) {}

  onModuleInit(): void {
    const signIn = agentSignIn(this.config.get('env', { infer: true }));
    if (!signIn.on) this.logger.warn(`${signIn.why} Agents can still connect to /mcp with an API key.`);
  }

  @Get(['oauth-protected-resource', 'oauth-protected-resource/*path'])
  protectedResource(@Req() req: Request): Record<string, unknown> {
    const urls = this.urlsServing(req.path, (u) => [u.resourceMetadataPath, RESOURCE_ROOT]);
    return protectedResourceMetadata(urls);
  }

  @Get(['oauth-authorization-server', 'oauth-authorization-server/*path'])
  authorizationServer(@Req() req: Request): Record<string, unknown> {
    return authorizationServerMetadata(this.urlsServing(req.path, (u) => [u.serverMetadataPath]));
  }

  private urlsServing(path: string, served: (urls: AgentSignInUrls) => string[]): AgentSignInUrls {
    const signIn = agentSignIn(this.config.get('env', { infer: true }));
    if (!signIn.on) throw new DomainError(signIn.why, 404, { code: 'agent_sign_in_off' });
    if (!served(signIn.urls).includes(withoutTrailingSlashes(path))) throw new DomainError('Not found', 404);
    return signIn.urls;
  }
}
