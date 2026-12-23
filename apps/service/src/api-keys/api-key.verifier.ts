import { Injectable } from '@nestjs/common';

import type { TokenVerifier, VerifiedIdentity } from '../auth/token-verifier';
import { ApiKeysService } from './api-keys.service';

/** The API-key auth strategy: an `ork_` key resolves straight to its owner, other shapes are ignored. */
@Injectable()
export class ApiKeyVerifier implements TokenVerifier {
  readonly name = 'api-key';

  constructor(private readonly apiKeys: ApiKeysService) {}

  looksUp(token: string): boolean {
    return token.startsWith('ork_');
  }

  async verify(token: string): Promise<VerifiedIdentity | null> {
    if (!this.looksUp(token)) return null; // not our token shape
    const result = await this.apiKeys.verify(token);
    return result
      ? {
          userId: result.userId,
          apiKey: {
            id: result.id,
            name: result.name,
            clientId: null,
            scopes: result.scopes,
            orgId: result.orgId,
            holder: 'API key',
          },
        }
      : null;
  }
}
