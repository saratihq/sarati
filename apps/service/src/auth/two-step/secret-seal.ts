import type { EncryptionService } from '../../common/crypto/encryption.service';
import { FernetError } from '../../common/crypto/fernet';
import type { SecretSeal } from './second-factors';
import { TOTP_SECRET_SHAPE } from './totp';

/** Authenticator secrets sealed with this instance's FERNET_KEY (fail closed): one it cannot open — no key, another key, or a value never sealed — reads as null, never as a secret. */
export function secretSealOf(encryption: EncryptionService): SecretSeal {
  return {
    seal: (secret) => {
      if (!encryption.canEncrypt())
        throw new Error('An authenticator secret is never stored without a FERNET_KEY.');
      return encryption.encryptToken(secret);
    },
    open: (sealed) => {
      if (!encryption.canEncrypt()) return null;
      let secret: string;
      try {
        secret = encryption.decryptToken(sealed);
      } catch (err) {
        if (err instanceof FernetError) return null;
        throw err;
      }
      return secret !== sealed && TOTP_SECRET_SHAPE.test(secret) ? secret : null;
    },
  };
}
