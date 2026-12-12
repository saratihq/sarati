import { validateEnv } from './env.config';

/**
 * The derivation decides whether a self-host can reach the composer at all, so
 * it is worth pinning directly: which caller-auth paths an install has, and the
 * one reason it reports when it has none.
 */

const BASE = { WORKFLOW_SERVICE_URL: 'http://localhost:8001' };

const env = (raw: Record<string, string>): ReturnType<typeof validateEnv> => validateEnv({ ...BASE, ...raw });

describe('local sessions', () => {
  it("are verified with SECRET_KEY whatever sign-in the service offers — whether one is live is the service's answer", () => {
    const installs: Array<Record<string, string>> = [
      { SECRET_KEY: 's' },
      { SECRET_KEY: 's', CLERK_ISSUER: 'https://clerk.example' },
      { SECRET_KEY: 's', OIDC_ISSUER: 'https://login.example.com/', OIDC_CLIENT_ID: 'sarati' },
      { SECRET_KEY: 's', LOCAL_AUTH_ENABLED: 'false' },
    ];
    for (const raw of installs) {
      const cfg = env(raw);
      expect(cfg.serviceSharedSecret).toBe('s');
      expect(cfg.callerAuthConfigured).toBe(true);
    }
  });

  it('need the secret, not just a flag — a missing key is not a boot failure', () => {
    expect(env({ LOCAL_AUTH_ENABLED: 'true' }).callerAuthConfigured).toBe(false);
    expect(
      env({ OIDC_ISSUER: 'https://login.example.com/', OIDC_CLIENT_ID: 'sarati' }).callerAuthConfigured,
    ).toBe(false);
  });
});

describe('callerAuthConfigured', () => {
  it('is false when no caller path is configured', () => {
    expect(env({}).callerAuthConfigured).toBe(false);
  });

  it('a local session secret is the self-host unlock', () => {
    expect(env({ SECRET_KEY: 's' }).callerAuthConfigured).toBe(true);
  });

  it('Clerk and MOCK_AUTH count too', () => {
    expect(env({ CLERK_ISSUER: 'https://c.example' }).callerAuthConfigured).toBe(true);
    expect(env({ MOCK_AUTH: 'true', WORKFLOW_SERVICE_API_KEY: 'ork_x' }).callerAuthConfigured).toBe(true);
  });

  it('does not depend on an Anthropic key — that is set at runtime, not at boot', () => {
    expect(env({ SECRET_KEY: 's', ANTHROPIC_API_KEY: 'sk' }).callerAuthConfigured).toBe(true);
  });
});

describe('serviceSharedSecret', () => {
  it('is SECRET_KEY trimmed', () => {
    expect(env({ SECRET_KEY: ' s ' }).serviceSharedSecret).toBe('s');
  });

  it('is null when the stack shares no secret', () => {
    expect(env({}).serviceSharedSecret).toBeNull();
  });
});
