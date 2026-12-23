import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { errors as joseErrors } from 'jose';

import type { EnvConfig } from '../../config/env.config';
import { InvalidTokenError, TokenExpiredError } from '../auth.errors';
import type { TokenVerifier, VerifiedIdentity } from '../token-verifier';
import { readAccess } from './access-token';
import { anyDoorOpen, sessionDoorsOf, sessionRefusal } from './session-method';

/** Verifies the access tokens Sarati itself issues — password and single sign-on — each only while its method is on; the guard then asks its session row. */
@Injectable()
export class LocalSessionVerifier implements TokenVerifier {
  readonly name = 'local';

  constructor(private readonly config: ConfigService<{ env: EnvConfig }, true>) {}

  looksUp(): boolean {
    return false;
  }

  async verify(token: string): Promise<VerifiedIdentity | null> {
    const env = this.config.get('env', { infer: true });
    const doors = sessionDoorsOf(env);
    if (!anyDoorOpen(doors)) return null;
    const claims = await readAccess(token, env.secretKey).catch((err: unknown) => {
      // An expired session IS ours: say so, rather than let it fall through as unrecognised.
      if (err instanceof joseErrors.JWTExpired) throw new TokenExpiredError();
      throw err;
    });
    if (!claims) return null;
    const refusal = sessionRefusal(claims.via, doors);
    if (refusal) throw new InvalidTokenError(`Session refused: ${refusal}`);
    return { userId: claims.userId, sessionId: claims.sessionId, authenticatedAt: claims.authenticatedAt };
  }
}
