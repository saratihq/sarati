import { Logger } from '@nestjs/common';

import { validateEnv } from './env.config';

const BASE = { WORKFLOW_SERVICE_URL: 'http://localhost:8001' };

const env = (raw: Record<string, string>): ReturnType<typeof validateEnv> => validateEnv({ ...BASE, ...raw });

describe('local sessions', () => {
  it("are verified with SECRET_KEY whatever sign-in the service offers — whether one is live is the service's answer", () => {
    const installs: Array<Record<string, string>> = [
      { SECRET_KEY: 's' },
      { SECRET_KEY: 's', OIDC_ISSUER: 'https://login.example.com/', OIDC_CLIENT_ID: 'sarati' },
      { SECRET_KEY: 's', LOCAL_AUTH_ENABLED: 'false' },
      { SECRET_KEY: 's', ANTHROPIC_API_KEY: 'sk' },
    ];
    for (const raw of installs) expect(env(raw).serviceSharedSecret).toBe('s');
  });

  it('need the secret, not just a flag — a missing key is not a boot failure', () => {
    const installs: Array<Record<string, string>> = [
      {},
      { LOCAL_AUTH_ENABLED: 'true' },
      { OIDC_ISSUER: 'https://login.example.com/', OIDC_CLIENT_ID: 'sarati' },
      { MOCK_AUTH: 'true', WORKFLOW_SERVICE_API_KEY: 'ork_x' },
    ];
    for (const raw of installs) expect(env(raw).serviceSharedSecret).toBeNull();
  });
});

describe('serviceSharedSecret', () => {
  it('is SECRET_KEY trimmed', () => {
    expect(env({ SECRET_KEY: ' s ' }).serviceSharedSecret).toBe('s');
  });
});

describe('Clerk, which is removed', () => {
  afterEach(() => jest.restoreAllMocks());

  it('warns that the variables this process read are no longer read, and never refuses a boot for them', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const cfg = env({
      SECRET_KEY: 's',
      CLERK_ISSUER: 'https://clerk.example',
      CLERK_AUTHORIZED_PARTIES: 'http://a',
    });
    expect(cfg.serviceSharedSecret).toBe('s');
    expect(warn.mock.calls).toEqual([
      [
        'CLERK_ISSUER, CLERK_AUTHORIZED_PARTIES are no longer read — Clerk is removed, and composer callers are verified with SECRET_KEY alone. Remove them from .env.',
      ],
    ]);
    warn.mockClear();
    env({ CLERK_ISSUER: 'https://clerk.example' });
    expect(warn.mock.calls).toEqual([
      [
        'CLERK_ISSUER is no longer read — Clerk is removed, and composer callers are verified with SECRET_KEY alone. Remove it from .env.',
      ],
    ]);
    warn.mockClear();
    env({ SECRET_KEY: 's', CLERK_ISSUER: ' ' });
    expect(warn).not.toHaveBeenCalled();
  });
});
