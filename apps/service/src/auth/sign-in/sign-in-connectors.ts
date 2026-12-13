import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvConfig } from '../../config/env.config';
import {
  callbackPathOf,
  type SignInProviderConfig,
  type SignInProviderId,
} from '../../config/sign-in-providers';
import { GithubConnector } from './github-connector';
import type { IdentityConnector } from './identity-connector';
import { OidcRelyingParty } from './oidc-relying-party';

function connectorFor(provider: SignInProviderConfig, env: EnvConfig): IdentityConnector {
  const redirectUri = `${new URL(env.frontendUrl).origin}${callbackPathOf(provider.id)}`;
  return provider.id === 'github'
    ? new GithubConnector(provider, redirectUri)
    : new OidcRelyingParty(provider, redirectUri, env.environment === 'production');
}

/** The closed registry of sign-in providers: one connector for each the operator configured, and none for any other. */
@Injectable()
export class SignInConnectors {
  private readonly connectors: ReadonlyMap<SignInProviderId, IdentityConnector>;

  constructor(config: ConfigService<{ env: EnvConfig }, true>) {
    const env = config.get('env', { infer: true });
    this.connectors = new Map(
      env.signInProviders.map((provider) => [provider.id, connectorFor(provider, env)]),
    );
  }

  /** The connector of `id`, or undefined when the operator did not configure it. */
  of(id: SignInProviderId): IdentityConnector | undefined {
    return this.connectors.get(id);
  }

  /** Every configured provider's issuer key. */
  get issuerKeys(): ReadonlySet<string> {
    return new Set([...this.connectors.values()].map((c) => c.provider.issuerKey));
  }

  /** Drop what every connector cached, so the next flow reads each provider afresh. */
  forget(): void {
    for (const connector of this.connectors.values()) connector.forget?.();
  }
}
