import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';

import { failureEmailsOff, parseCorsOrigins, validateEnv, warnRetiredEnv } from './env.config';

const PROD = {
  ENVIRONMENT: 'production',
  DATABASE_URL: 'postgresql://u:p@db.example.com:5432/orchestr',
  FERNET_KEY: 'x',
  SECRET_KEY: 'real-secret',
  DBOS_ENABLED: 'true',
  DBOS_APP_VERSION: 'orchestr-1',
};
const RESEND = { RESEND_API_KEY: 're_resend-key-value', EMAIL_FROM: 'Sarati <no-reply@example.com>' };
const CLERK = {
  CLERK_ISSUER: 'https://clerk.example.com',
  CLERK_SECRET_KEY: 'sk_test_clerk-secret-value',
  CLERK_API_URL: 'http://clerk-mock:8080',
  CLERK_AUTHORIZED_PARTIES: 'http://localhost:3100',
};

describe('env config', () => {
  it('applies defaults', () => {
    const cfg = validateEnv({});
    expect(cfg.port).toBe(8001);
    expect(cfg.environment).toBe('development');
    expect(cfg.maxRequestBodyBytes).toBe(2_097_152);
    expect(cfg.corsOriginList).toContain('http://localhost:3100');
    expect(cfg.frontendUrl).toBe('http://localhost:3100');
  });

  it('refuses a FRONTEND_URL that is not an http(s) URL with no sign-in door or mail on, never echoing it', () => {
    for (const bad of ['app.acme.test', '/app', 'ftp://app.acme.test', 'http://']) {
      expect(() => validateEnv({ FRONTEND_URL: bad })).toThrow(
        'FRONTEND_URL must be the http(s) URL Sarati is reached at, like https://sarati.example.com',
      );
      expect(() => validateEnv({ FRONTEND_URL: bad })).not.toThrow(bad);
    }
    expect(validateEnv({ FRONTEND_URL: 'http://127.0.0.1:3100' }).frontendUrl).toBe('http://127.0.0.1:3100');
  });

  describe('TRUST_PROXY_HOPS', () => {
    const warned = (): string[] =>
      warn.mock.calls.map((call) => String(call[0])).filter((text) => text.includes('TRUST_PROXY'));
    let warn: jest.SpyInstance;
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());

    it('defaults to trusting no proxy, and reads a whole number as given', () => {
      expect(validateEnv({}).trustProxyHops).toBe(0);
      expect(validateEnv({ TRUST_PROXY_HOPS: '2' }).trustProxyHops).toBe(2);
      expect(warned()).toEqual([]);
    });

    it('reads the old flag renamed — "true" as 1, "false" as 0 — and says to write the number', () => {
      expect(validateEnv({ TRUST_PROXY_HOPS: 'true' }).trustProxyHops).toBe(1);
      expect(validateEnv({ TRUST_PROXY_HOPS: 'FALSE' }).trustProxyHops).toBe(0);
      expect(warned()).toEqual([
        'TRUST_PROXY_HOPS counts proxy hops — "true" is read as 1; write the number',
        'TRUST_PROXY_HOPS counts proxy hops — "FALSE" is read as 0; write the number',
      ]);
    });

    it.each(['-1', '1.5', '1e1', 'two'])('refuses %j, naming the variable', (value) => {
      expect(() => validateEnv({ TRUST_PROXY_HOPS: value })).toThrow(
        `TRUST_PROXY_HOPS must be a whole number of proxy hops (0, 1, 2 …), got ${JSON.stringify(value)}`,
      );
    });

    it('reads TRUST_PROXY_HEADERS=true as one hop, and ignores it beside TRUST_PROXY_HOPS', () => {
      expect(validateEnv({ TRUST_PROXY_HEADERS: 'true' }).trustProxyHops).toBe(1);
      expect(validateEnv({ TRUST_PROXY_HEADERS: 'true', TRUST_PROXY_HOPS: '1' }).trustProxyHops).toBe(1);
      expect(warned()).toEqual([
        "TRUST_PROXY_HEADERS=true is read as TRUST_PROXY_HOPS=1 — remove it. Sarati's stack files set TRUST_PROXY_HOPS themselves, so a stack missing it runs an old stack file: re-run the installer. Set TRUST_PROXY_HOPS=1 yourself only for an image run behind a proxy of your own.",
        'TRUST_PROXY_HEADERS is ignored because TRUST_PROXY_HOPS is set — remove it',
      ]);
    });

    it('says nothing about TRUST_PROXY_HEADERS=false', () => {
      expect(validateEnv({ TRUST_PROXY_HEADERS: 'false' }).trustProxyHops).toBe(0);
      expect(warned()).toEqual([]);
    });
  });

  it('names the variable when a number is not one', () => {
    expect(() => validateEnv({ PORT: 'eighty' })).toThrow('PORT must be a whole number, got "eighty"');
  });

  it('rejects invalid CORS origins loudly at boot', () => {
    expect(() => validateEnv({ CORS_ORIGINS: 'not-a-url' })).toThrow(/Invalid CORS origin/);
    expect(() => parseCorsOrigins('ftp://x.com')).toThrow(/Invalid CORS origin/);
  });

  it('production guards: default SECRET_KEY, missing FERNET_KEY, default DATABASE_URL', () => {
    expect(() => validateEnv(PROD)).not.toThrow();
    expect(() => validateEnv({ ...PROD, SECRET_KEY: undefined })).toThrow(/SECRET_KEY/);
    expect(() => validateEnv({ ...PROD, FERNET_KEY: undefined })).toThrow(/FERNET_KEY/);
    expect(() => validateEnv({ ...PROD, DATABASE_URL: undefined })).toThrow(/DATABASE_URL/);
  });

  it('production fails closed on durability: DBOS_ENABLED and a stable DBOS_APP_VERSION are required', () => {
    expect(() => validateEnv({ ...PROD, DBOS_ENABLED: 'false' })).toThrow(/DBOS_ENABLED/);
    expect(() => validateEnv({ ...PROD, DBOS_ENABLED: undefined })).toThrow(/DBOS_ENABLED/);
    expect(() => validateEnv({ ...PROD, DBOS_APP_VERSION: undefined })).toThrow(/DBOS_APP_VERSION/);
  });

  it('parses provider API base URLs at boot: http(s) with a hostname, trailing slashes dropped', () => {
    expect(validateEnv(RESEND).mailTransport).toMatchObject({ apiUrl: 'https://api.resend.com' });
    expect(validateEnv({}).composioBaseUrl).toBe('https://backend.composio.dev');
    expect(validateEnv({ ...RESEND, RESEND_API_URL: 'http://127.0.0.1:9/' }).mailTransport).toMatchObject({
      apiUrl: 'http://127.0.0.1:9',
    });
    expect(validateEnv({ COMPOSIO_BASE_URL: 'https://proxy.example.com/composio//' }).composioBaseUrl).toBe(
      'https://proxy.example.com/composio',
    );
    for (const bad of ['api.resend.com', 'not a url', 'ftp://api.resend.com']) {
      expect(() => validateEnv({ ...RESEND, RESEND_API_URL: bad })).toThrow(
        /RESEND_API_URL .* must be an http\(s\) URL with a hostname/,
      );
      expect(() => validateEnv({ COMPOSIO_BASE_URL: bad })).toThrow(
        /COMPOSIO_BASE_URL .* must be an http\(s\) URL with a hostname/,
      );
    }
  });

  it('refuses a base URL carrying a query string or fragment, even an empty one, without echoing it', () => {
    for (const bad of [
      'https://proxy.example.com/c?',
      'https://proxy.example.com/c#',
      'https://proxy.example.com/c?apikey=SEKRET',
    ]) {
      expect(() => validateEnv({ COMPOSIO_BASE_URL: bad })).toThrow(
        'COMPOSIO_BASE_URL (https://proxy.example.com/c) must not carry a query string or fragment',
      );
    }
    expect(() => validateEnv({ COMPOSIO_BASE_URL: 'https://proxy.example.com/c?apikey=SEKRET' })).not.toThrow(
      /SEKRET/,
    );
  });

  it('refuses a base URL carrying a username or password, naming only its origin and path', () => {
    for (const [name, beside] of [
      ['COMPOSIO_BASE_URL', {}],
      ['RESEND_API_URL', RESEND],
    ] as const) {
      for (const bad of [
        'https://proxyuser:SEKRET@proxy.example.com/c',
        'https://proxyuser@proxy.example.com/c',
      ]) {
        expect(() => validateEnv({ ...beside, [name]: bad })).toThrow(
          `${name} (https://proxy.example.com/c) must not carry a username or password`,
        );
        expect(() => validateEnv({ ...beside, [name]: bad })).not.toThrow(/proxyuser|SEKRET/);
      }
    }
  });

  it('production keeps an API secret off plaintext: http only to this machine', () => {
    const PROD_MAIL = { ...PROD, ...RESEND, FRONTEND_URL: 'https://sarati.example.com' };
    for (const local of ['http://localhost:15001', 'http://127.0.0.1:15001', 'http://[::1]:15001']) {
      expect(() => validateEnv({ ...PROD, COMPOSIO_BASE_URL: local })).not.toThrow();
      expect(() => validateEnv({ ...PROD_MAIL, RESEND_API_URL: local })).not.toThrow();
    }
    expect(() => validateEnv({ ...PROD, COMPOSIO_BASE_URL: 'http://composio.internal:9900' })).toThrow(
      /COMPOSIO_BASE_URL must be https in production/,
    );
    expect(() => validateEnv({ ...PROD_MAIL, RESEND_API_URL: 'http://resend.internal:9900' })).toThrow(
      /RESEND_API_URL must be https in production/,
    );
  });

  it('reads TERMS_URL and PRIVACY_POLICY_URL as https, or http only to this machine; empty links none', () => {
    expect(validateEnv({})).toMatchObject({ termsUrl: '', privacyPolicyUrl: '' });
    expect(validateEnv({ TERMS_URL: ' ', PRIVACY_POLICY_URL: '' })).toMatchObject({
      termsUrl: '',
      privacyPolicyUrl: '',
    });
    expect(
      validateEnv({
        ...PROD,
        TERMS_URL: ' https://example.com/legal/terms?lang=en#use ',
        PRIVACY_POLICY_URL: 'https://example.com',
      }),
    ).toMatchObject({
      termsUrl: 'https://example.com/legal/terms?lang=en#use',
      privacyPolicyUrl: 'https://example.com/',
    });
    for (const local of [
      'http://localhost:3000/terms',
      'http://127.0.0.1:3000/terms',
      'http://[::1]:3000/terms',
    ]) {
      expect(validateEnv({ TERMS_URL: local }).termsUrl).toBe(local);
    }
    for (const name of ['TERMS_URL', 'PRIVACY_POLICY_URL']) {
      for (const bad of [
        'example.com/terms',
        '/terms',
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'ftp://example.com/terms',
      ]) {
        expect(() => validateEnv({ [name]: bad })).toThrow(`Invalid ${name} ${JSON.stringify(bad)}`);
      }
      expect(() => validateEnv({ [name]: 'http://example.com/terms' })).toThrow(
        `${name} (http://example.com/terms) must be https — plain http only reaches this machine`,
      );
      expect(() => validateEnv({ [name]: 'https://u:SEKRET@example.com/terms' })).toThrow(
        `${name} (https://example.com/terms) must not carry a username or password`,
      );
      expect(() => validateEnv({ [name]: 'https://u:SEKRET@example.com/terms' })).not.toThrow(/SEKRET/);
    }
  });

  describe("the instance's own Composio account", () => {
    const KEY = 'ak_instance_sekret_value';
    const SECRET = 'whsec_instance_sekret_value';
    const BOTH = { INSTANCE_COMPOSIO_API_KEY: KEY, INSTANCE_COMPOSIO_WEBHOOK_SECRET: SECRET };
    const refusal = (raw: Record<string, string>): string => {
      try {
        validateEnv(raw);
      } catch (err) {
        return (err as Error).message;
      }
      throw new Error('validateEnv accepted it');
    };

    it('is off by default, with the default cap of 500 that nothing reads', () => {
      const cfg = validateEnv({});
      expect(cfg.instanceComposioApiKey).toBe('');
      expect(cfg.instanceComposioWebhookSecret).toBe('');
      expect(cfg.instanceComposioMonthlyActionsPerPerson).toBe(500);
    });

    it('reads the key and the secret trimmed, the cap as given, and 0 as a cap of none', () => {
      const cfg = validateEnv({
        INSTANCE_COMPOSIO_API_KEY: ` ${KEY}\n`,
        INSTANCE_COMPOSIO_WEBHOOK_SECRET: ` ${SECRET} `,
        INSTANCE_COMPOSIO_MONTHLY_ACTIONS_PER_PERSON: ' 37 ',
      });
      expect(cfg.instanceComposioApiKey).toBe(KEY);
      expect(cfg.instanceComposioWebhookSecret).toBe(SECRET);
      expect(cfg.instanceComposioMonthlyActionsPerPerson).toBe(37);
      expect(validateEnv({ ...BOTH, INSTANCE_COMPOSIO_MONTHLY_ACTIONS_PER_PERSON: '0' })).toMatchObject({
        instanceComposioMonthlyActionsPerPerson: 0,
      });
      expect(
        validateEnv({ ...BOTH, INSTANCE_COMPOSIO_MONTHLY_ACTIONS_PER_PERSON: '2147483647' })
          .instanceComposioMonthlyActionsPerPerson,
      ).toBe(2_147_483_647);
      expect(() => validateEnv({ ...PROD, ...BOTH })).not.toThrow();
    });

    it('takes the key and the secret together or not at all, naming the one missing', () => {
      expect(refusal({ INSTANCE_COMPOSIO_API_KEY: KEY })).toBe(
        'INSTANCE_COMPOSIO_API_KEY and INSTANCE_COMPOSIO_WEBHOOK_SECRET are set together or not at all — INSTANCE_COMPOSIO_WEBHOOK_SECRET is missing',
      );
      expect(refusal({ INSTANCE_COMPOSIO_WEBHOOK_SECRET: SECRET, INSTANCE_COMPOSIO_API_KEY: '  ' })).toBe(
        'INSTANCE_COMPOSIO_API_KEY and INSTANCE_COMPOSIO_WEBHOOK_SECRET are set together or not at all — INSTANCE_COMPOSIO_API_KEY is missing',
      );
    });

    it('refuses a cap without the key, since nothing would use it', () => {
      expect(refusal({ INSTANCE_COMPOSIO_MONTHLY_ACTIONS_PER_PERSON: '100' })).toMatch(
        /^INSTANCE_COMPOSIO_MONTHLY_ACTIONS_PER_PERSON limits the instance's own Composio account, so it needs INSTANCE_COMPOSIO_API_KEY/,
      );
    });

    it.each(['-1', '1.5', '1e3', 'abc', '2147483648', '0x10', '+5'])(
      'refuses the cap %j, naming it',
      (cap) => {
        expect(refusal({ ...BOTH, INSTANCE_COMPOSIO_MONTHLY_ACTIONS_PER_PERSON: cap })).toBe(
          `INSTANCE_COMPOSIO_MONTHLY_ACTIONS_PER_PERSON must be a whole number of app actions from 0 to 2147483647, got ${JSON.stringify(cap)}`,
        );
      },
    );

    it.each([
      ['INSTANCE_COMPOSIO_API_KEY', { ...BOTH, INSTANCE_COMPOSIO_API_KEY: `ak_in${'\u0000'}stance_sekret` }],
      ['INSTANCE_COMPOSIO_API_KEY', { ...BOTH, INSTANCE_COMPOSIO_API_KEY: 'ak_instance sekret' }],
      ['INSTANCE_COMPOSIO_WEBHOOK_SECRET', { ...BOTH, INSTANCE_COMPOSIO_WEBHOOK_SECRET: 'whsec_a\nsekret' }],
    ])('refuses %s holding a space or control character, never echoing it', (name, raw) => {
      const message = refusal(raw);
      expect(message).toBe(`${name} must not contain spaces, line breaks or other control characters`);
      expect(message).not.toMatch(/sekret/);
    });

    it('never echoes the key or the secret in any refusal', () => {
      const raws: Array<Record<string, string>> = [
        { INSTANCE_COMPOSIO_API_KEY: KEY },
        { INSTANCE_COMPOSIO_WEBHOOK_SECRET: SECRET },
        { ...BOTH, INSTANCE_COMPOSIO_MONTHLY_ACTIONS_PER_PERSON: 'many' },
      ];
      for (const raw of raws) {
        expect(refusal(raw)).not.toMatch(/sekret/);
      }
    });
  });

  it("reads each run limit's variable, falls back to its default, and refuses a negative or non-integer value, or one past what a run's row can count", () => {
    expect(validateEnv({}).runLimits).toEqual({
      'run.steps': 250_000,
      'run.loop_rounds': 250_000,
      'run.active_seconds': 86_400,
      'workspace.running_runs': 1_000,
      'workspace.unfinished_runs': 10_000,
    });
    expect(
      validateEnv({
        RUN_MAX_STEPS: '1000',
        RUN_MAX_LOOP_ROUNDS: '0',
        RUN_MAX_ACTIVE_SECONDS: ' 600 ',
        WORKSPACE_MAX_RUNNING_RUNS: '3',
        WORKSPACE_MAX_UNFINISHED_RUNS: '',
      }).runLimits,
    ).toEqual({
      'run.steps': 1_000,
      'run.loop_rounds': 0,
      'run.active_seconds': 600,
      'workspace.running_runs': 3,
      'workspace.unfinished_runs': 10_000,
    });
    expect(() => validateEnv({ RUN_MAX_STEPS: '-1' })).toThrow(
      'RUN_MAX_STEPS must be 0 (no limit) or a whole number up to 2147483647, got -1',
    );
    expect(validateEnv({ RUN_MAX_ACTIVE_SECONDS: '2147483647' }).runLimits['run.active_seconds']).toBe(
      2_147_483_647,
    );
    for (const past of ['2147483648', '10000000000', '1e12']) {
      expect(() => validateEnv({ RUN_MAX_ACTIVE_SECONDS: past })).toThrow(
        `RUN_MAX_ACTIVE_SECONDS must be 0 (no limit) or a whole number up to 2147483647, got ${Number(past)}`,
      );
    }
    expect(() => validateEnv({ WORKSPACE_MAX_RUNNING_RUNS: '2.5' })).toThrow(
      'WORKSPACE_MAX_RUNNING_RUNS must be a whole number, got "2.5"',
    );
  });

  it('reads UNFINISHED_RUNS_MAX_BYTES as bytes, unset or empty as a share of the heap, 0 as none; a negative, a fraction or a unit refused', () => {
    expect(validateEnv({}).unfinishedRunsMaxBytes).toBeNull();
    expect(validateEnv({ UNFINISHED_RUNS_MAX_BYTES: ' ' }).unfinishedRunsMaxBytes).toBeNull();
    expect(validateEnv({ UNFINISHED_RUNS_MAX_BYTES: '0' }).unfinishedRunsMaxBytes).toBe(0);
    expect(validateEnv({ UNFINISHED_RUNS_MAX_BYTES: ' 536870912 ' }).unfinishedRunsMaxBytes).toBe(
      536_870_912,
    );
    for (const value of ['-1', '1.5', '512MB']) {
      expect(() => validateEnv({ UNFINISHED_RUNS_MAX_BYTES: value })).toThrow(/UNFINISHED_RUNS_MAX_BYTES/);
    }
  });

  it('reads RUN_HISTORY_MAX_AGE_HOURS and STEP_OUTPUT_MAX_BYTES; 0 allowed; a negative, a fraction or hours past 876000 refused', () => {
    expect(validateEnv({})).toMatchObject({ runHistoryMaxAgeHours: 336, stepOutputMaxBytes: 4_194_304 });
    expect(
      validateEnv({ RUN_HISTORY_MAX_AGE_HOURS: ' 24 ', STEP_OUTPUT_MAX_BYTES: '1048576' }),
    ).toMatchObject({ runHistoryMaxAgeHours: 24, stepOutputMaxBytes: 1_048_576 });
    expect(validateEnv({ RUN_HISTORY_MAX_AGE_HOURS: '0', STEP_OUTPUT_MAX_BYTES: '0' })).toMatchObject({
      runHistoryMaxAgeHours: 0,
      stepOutputMaxBytes: 0,
    });
    expect(validateEnv({ RUN_HISTORY_MAX_AGE_HOURS: '876000' }).runHistoryMaxAgeHours).toBe(876_000);
    for (const [name, value] of [
      ['RUN_HISTORY_MAX_AGE_HOURS', '-1'],
      ['RUN_HISTORY_MAX_AGE_HOURS', '876001'],
      ['STEP_OUTPUT_MAX_BYTES', '-1'],
    ]) {
      expect(() => validateEnv({ [name!]: value })).toThrow('Invalid environment configuration');
    }
    for (const name of ['RUN_HISTORY_MAX_AGE_HOURS', 'STEP_OUTPUT_MAX_BYTES']) {
      expect(() => validateEnv({ [name]: '1.5' })).toThrow(`${name} must be a whole number, got "1.5"`);
    }
  });

  it('reads FAILURE_EMAILS_PER_DAY; 0 allowed, empty the default; a negative or a fraction refused; and says why no email about a failed workflow is sent', () => {
    expect(validateEnv({}).failureEmailsPerDay).toBe(20);
    expect(validateEnv({ FAILURE_EMAILS_PER_DAY: ' ' }).failureEmailsPerDay).toBe(20);
    expect(validateEnv({ FAILURE_EMAILS_PER_DAY: ' 5 ' }).failureEmailsPerDay).toBe(5);
    expect(() => validateEnv({ FAILURE_EMAILS_PER_DAY: '-1' })).toThrow('Invalid environment configuration');
    expect(() => validateEnv({ FAILURE_EMAILS_PER_DAY: '1.5' })).toThrow(
      'FAILURE_EMAILS_PER_DAY must be a whole number, got "1.5"',
    );
    const off = (raw: Record<string, string>): string | null => failureEmailsOff(validateEnv(raw));
    expect(off({ PGBOSS_ENABLED: 'true' })).toBe('no_mail');
    expect(off({ ...RESEND, PGBOSS_ENABLED: 'true' })).toBeNull();
    expect(off({ ...RESEND, PGBOSS_ENABLED: 'true', FAILURE_EMAILS_PER_DAY: '0' })).toBe('turned_off');
    expect(off({ ...RESEND, PGBOSS_ENABLED: 'false' })).toBe('turned_off');
  });

  it('.env.example lists every variable validateEnv reads', () => {
    const read = new Set<string>();
    validateEnv(
      new Proxy<Record<string, string | undefined>>(
        {},
        {
          get: (_, key) => {
            if (typeof key === 'string') read.add(key);
            return undefined;
          },
        },
      ),
    );
    const example = readFileSync(join(__dirname, '..', '..', '.env.example'), 'utf8');
    const listed = new Set([...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));
    expect([...read].filter((key) => !listed.has(key))).toEqual([]);
  });

  it('warns once that COMPOSIO_FALLBACK_APPS does nothing when it is set, and is silent when it is not', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      warnRetiredEnv({ COMPOSIO_FALLBACK_APPS: 'zoom,jira' });
      expect(warn.mock.calls).toEqual([
        ['COMPOSIO_FALLBACK_APPS is no longer supported and has no effect. Remove it from .env.'],
      ]);
      warn.mockClear();
      warnRetiredEnv({});
      warnRetiredEnv({ COMPOSIO_FALLBACK_APPS: ' ' });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  describe('Clerk, which is removed', () => {
    let warn: jest.SpyInstance;
    const warned = (): string[] => warn.mock.calls.map((call) => String(call[0]));
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());

    it('warns that each CLERK_* variable set is no longer read, and that passwords are now on where Clerk kept them off', () => {
      warnRetiredEnv(CLERK);
      expect(warned()).toEqual([
        'CLERK_ISSUER, CLERK_SECRET_KEY, CLERK_API_URL, CLERK_AUTHORIZED_PARTIES are no longer read — Clerk is removed, and Sarati signs people in itself. Remove them from .env.',
        'Email and password sign-in is now on: Clerk no longer turns it off, and LOCAL_AUTH_ENABLED is unset. Sign-up is invite-only once this instance has an account.',
      ]);
      warn.mockClear();
      warnRetiredEnv({ CLERK_ISSUER: CLERK.CLERK_ISSUER, LOCAL_AUTH_ENABLED: '', OPEN_SIGNUP: 'true' });
      expect(warned()).toEqual([
        expect.stringMatching(/^CLERK_ISSUER is no longer read — .* Remove it from \.env\.$/),
        'Email and password sign-in is now on: Clerk no longer turns it off, and LOCAL_AUTH_ENABLED is unset.',
      ]);
      warn.mockClear();
      warnRetiredEnv({ CLERK_SECRET_KEY: CLERK.CLERK_SECRET_KEY });
      expect(warned()).toEqual([expect.stringMatching(/^CLERK_SECRET_KEY is no longer read/)]);
      warn.mockClear();
      warnRetiredEnv({ ...CLERK, LOCAL_AUTH_ENABLED: 'false' });
      warnRetiredEnv({
        ...CLERK,
        OIDC_ISSUER: 'https://login.example.com/',
        OIDC_CLIENT_ID: 'sarati',
        OIDC_CLIENT_SECRET: 'client-secret-value',
      });
      expect(warned().filter((line) => line.startsWith('Email and password'))).toEqual([]);
      warn.mockClear();
      warnRetiredEnv({});
      warnRetiredEnv({ CLERK_ISSUER: ' ', CLERK_SECRET_KEY: '' });
      expect(warned()).toEqual([]);
    });

    it('never refuses a boot for them, and CLERK_ISSUER no longer turns passwords off', () => {
      const GITHUB = { AUTH_GITHUB_CLIENT_ID: 'github-id', AUTH_GITHUB_CLIENT_SECRET: 'github-secret-value' };
      const SSO = {
        OIDC_ISSUER: 'https://login.example.com/',
        OIDC_CLIENT_ID: 'sarati',
        OIDC_CLIENT_SECRET: 'client-secret-value',
      };
      expect(validateEnv(CLERK).localAuthEnabled).toBe(true);
      expect(validateEnv({ ...CLERK, ...SSO }).localAuthEnabled).toBe(false);
      expect(validateEnv({ ...CLERK, ...GITHUB }).signInProviders.map((p) => p.id)).toEqual(['github']);
      expect(validateEnv({ ...CLERK, ...GITHUB, OPEN_SIGNUP: 'true' }).openSignupDoors).toEqual(['github']);
      expect(() => validateEnv({ ...PROD, ...CLERK, CLERK_API_URL: 'not a url' })).not.toThrow();
    });
  });

  it('warns loudly when no one can sign in through the browser, and names the fix', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const doorless = (): string[] =>
      warn.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('No one can sign in'));
    try {
      validateEnv({ LOCAL_AUTH_ENABLED: 'false' });
      expect(doorless()).toEqual([
        'No one can sign in through the browser: LOCAL_AUTH_ENABLED=false and no sign-in provider is configured. Scheduled runs, triggers and API keys keep working. Set LOCAL_AUTH_ENABLED=true, or configure OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET, AUTH_GOOGLE_CLIENT_ID and AUTH_GOOGLE_CLIENT_SECRET, or AUTH_GITHUB_CLIENT_ID and AUTH_GITHUB_CLIENT_SECRET.',
      ]);
      warn.mockClear();
      validateEnv({});
      validateEnv({ LOCAL_AUTH_ENABLED: 'false', MOCK_AUTH: 'true' });
      validateEnv({
        LOCAL_AUTH_ENABLED: 'false',
        AUTH_GITHUB_CLIENT_ID: 'id',
        AUTH_GITHUB_CLIENT_SECRET: 'secret',
      });
      validateEnv({
        OIDC_ISSUER: 'https://login.example.com/',
        OIDC_CLIENT_ID: 'sarati',
        OIDC_CLIENT_SECRET: 'client-secret-value',
      });
      expect(doorless()).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  describe('single sign-on (OIDC)', () => {
    const SSO = {
      OIDC_ISSUER: 'https://login.example.com/',
      OIDC_CLIENT_ID: 'sarati',
      OIDC_CLIENT_SECRET: 'client-secret-value',
    };
    let warn: jest.SpyInstance;
    const warned = (): string[] => warn.mock.calls.map((call) => String(call[0]));
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());

    it('is on with all three set, keeps the issuer verbatim, trailing slash included', () => {
      const cfg = validateEnv({ ...SSO, OIDC_ISSUER: ' https://login.example.com/ ' });
      expect(cfg.signInProviders).toEqual([
        {
          id: 'oidc',
          issuerKey: 'https://login.example.com/',
          clientId: 'sarati',
          clientSecret: 'client-secret-value',
          endpoint: 'https://login.example.com/',
          apiUrl: '',
        },
      ]);
      expect(cfg.oidcIssuer).toBe('https://login.example.com/');
      expect(validateEnv({}).signInProviders).toEqual([]);
    });

    it('refuses a client id or secret without the other two, naming what is missing and never the secret', () => {
      expect(() => validateEnv({ OIDC_CLIENT_ID: 'sarati' })).toThrow(
        'OIDC sign-in needs OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET together — missing: OIDC_ISSUER, OIDC_CLIENT_SECRET',
      );
      expect(() => validateEnv({ ...SSO, OIDC_CLIENT_ID: '' })).toThrow(/missing: OIDC_CLIENT_ID$/);
      expect(() => validateEnv({ ...SSO, OIDC_ISSUER: '' })).toThrow(/missing: OIDC_ISSUER$/);
      expect(() => validateEnv({ ...SSO, OIDC_ISSUER: '' })).not.toThrow(/client-secret-value/);
    });

    it('turns password sign-in off by default, and an explicit LOCAL_AUTH_ENABLED=true keeps it', () => {
      expect(validateEnv(SSO).localAuthEnabled).toBe(false);
      expect(validateEnv({ ...SSO, LOCAL_AUTH_ENABLED: 'true' }).localAuthEnabled).toBe(true);
      expect(validateEnv({ OIDC_ISSUER: SSO.OIDC_ISSUER }).localAuthEnabled).toBe(true);
      expect(validateEnv({}).localAuthEnabled).toBe(true);
    });

    it('refuses an issuer that is not a bare http(s) URL', () => {
      for (const bad of ['login.example.com', 'ftp://login.example.com']) {
        expect(() => validateEnv({ ...SSO, OIDC_ISSUER: bad })).toThrow(/Invalid OIDC_ISSUER/);
      }
      for (const bad of ['https://login.example.com/?tenant=1', 'https://u:p@login.example.com/']) {
        expect(() => validateEnv({ ...SSO, OIDC_ISSUER: bad })).toThrow(
          /must not carry a username, password, query string or fragment/,
        );
      }
    });

    it('needs FRONTEND_URL to be a bare origin, since the redirect URI is derived from it', () => {
      expect(() => validateEnv({ ...SSO, FRONTEND_URL: 'https://sarati.example.com/app' })).toThrow(
        "FRONTEND_URL must be the bare http(s) origin Sarati is reached at, like https://sarati.example.com, but it carries a path — every sign-in provider's redirect URI is derived from it.",
      );
      expect(() => validateEnv({ ...SSO, FRONTEND_URL: 'https://sarati.example.com/' })).not.toThrow();
      expect(() => validateEnv({ FRONTEND_URL: 'https://sarati.example.com/app' })).not.toThrow();
    });

    it('in production, keeps the issuer and the frontend off plaintext except to this machine', () => {
      const prod = { ...PROD, ...SSO, FRONTEND_URL: 'https://sarati.example.com' };
      expect(() => validateEnv(prod)).not.toThrow();
      expect(() => validateEnv({ ...prod, OIDC_ISSUER: 'http://idp.internal/' })).toThrow(
        /OIDC_ISSUER must be https in production/,
      );
      expect(() => validateEnv({ ...prod, FRONTEND_URL: 'http://sarati.example.com' })).toThrow(
        /FRONTEND_URL must be https in production/,
      );
      expect(() =>
        validateEnv({
          ...prod,
          OIDC_ISSUER: 'http://127.0.0.1:9000/',
          FRONTEND_URL: 'http://localhost:8080',
        }),
      ).not.toThrow();
    });

    it('parses OIDC_ALLOWED_DOMAINS, lowercased, and refuses anything but bare domains', () => {
      expect(
        validateEnv({ ...SSO, OIDC_ALLOWED_DOMAINS: ' Acme.com, acme.io ,' }).oidcAllowedDomainList,
      ).toEqual(['acme.com', 'acme.io']);
      expect(validateEnv(SSO).oidcAllowedDomainList).toEqual([]);
      for (const bad of ['@acme.com', 'https://acme.com', 'acme .com']) {
        expect(() => validateEnv({ ...SSO, OIDC_ALLOWED_DOMAINS: bad })).toThrow(/OIDC_ALLOWED_DOMAINS/);
      }
    });

    it('warns in production when passwords stay on beside it, or a public issuer admits anyone', () => {
      const prod = { ...PROD, ...SSO, FRONTEND_URL: 'https://sarati.example.com' };
      validateEnv(prod);
      expect(warned()).toEqual([]);

      validateEnv({ ...prod, LOCAL_AUTH_ENABLED: 'true' });
      expect(warned()).toEqual([expect.stringMatching(/^Password sign-in is on beside single sign-on/)]);
      warn.mockClear();

      validateEnv({ ...prod, OIDC_ISSUER: 'https://accounts.google.com' });
      expect(warned()).toEqual([
        expect.stringMatching(
          /anyone can create an account here.*or sign in with Google through AUTH_GOOGLE_CLIENT_ID/,
        ),
      ]);
      warn.mockClear();

      validateEnv({ ...prod, OIDC_ISSUER: 'https://accounts.google.com', OIDC_ALLOWED_DOMAINS: 'acme.com' });
      expect(warned()).toEqual([]);
    });

    it('warns that the bearer-door variables and an issuer on its own no longer do anything', () => {
      warnRetiredEnv({
        OIDC_JWKS_URL: 'https://idp/jwks',
        OIDC_AUDIENCE: 'api',
        OIDC_ISSUER: SSO.OIDC_ISSUER,
      });
      expect(warned()).toEqual([
        expect.stringMatching(/^OIDC_JWKS_URL is no longer read/),
        expect.stringMatching(/^OIDC_AUDIENCE is no longer read/),
        expect.stringMatching(/^OIDC_ISSUER alone no longer does anything/),
      ]);
      warn.mockClear();
      warnRetiredEnv(SSO);
      expect(warned()).toEqual([]);
    });
  });

  describe('sign-in with Google and GitHub', () => {
    const GOOGLE = { AUTH_GOOGLE_CLIENT_ID: 'google-id', AUTH_GOOGLE_CLIENT_SECRET: 'google-secret-value' };
    const GITHUB = { AUTH_GITHUB_CLIENT_ID: 'github-id', AUTH_GITHUB_CLIENT_SECRET: 'github-secret-value' };
    let warned: jest.SpyInstance;
    beforeEach(() => {
      warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => warned.mockRestore());

    it('turns each on with its pair, stored under its fixed issuer, beside the OIDC door, and keeps passwords on', () => {
      const cfg = validateEnv({
        ...GITHUB,
        ...GOOGLE,
        OIDC_ISSUER: 'https://login.example.com/',
        OIDC_CLIENT_ID: 'sarati',
        OIDC_CLIENT_SECRET: 'oidc-secret',
      });
      expect(cfg.signInProviders.map((p) => [p.id, p.issuerKey, p.endpoint, p.apiUrl])).toEqual([
        ['google', 'https://accounts.google.com', 'https://accounts.google.com', ''],
        ['github', 'https://github.com', 'https://github.com', 'https://api.github.com'],
        ['oidc', 'https://login.example.com/', 'https://login.example.com/', ''],
      ]);
      expect(validateEnv(GOOGLE).localAuthEnabled).toBe(true);
      expect(validateEnv(GITHUB).signInProviders.map((p) => p.id)).toEqual(['github']);
    });

    it('refuses half a pair, naming the missing variable and never a value', () => {
      expect(() => validateEnv({ AUTH_GOOGLE_CLIENT_ID: 'google-id' })).toThrow(
        'AUTH_GOOGLE_CLIENT_ID and AUTH_GOOGLE_CLIENT_SECRET are set together or not at all — AUTH_GOOGLE_CLIENT_SECRET is missing',
      );
      expect(() => validateEnv({ AUTH_GITHUB_CLIENT_SECRET: 'github-secret-value' })).toThrow(
        /AUTH_GITHUB_CLIENT_ID is missing$/,
      );
      expect(() => validateEnv({ AUTH_GITHUB_CLIENT_SECRET: 'github-secret-value' })).not.toThrow(
        /github-secret-value/,
      );
      expect(() => validateEnv({ ...GOOGLE, AUTH_GOOGLE_CLIENT_SECRET: 'two words' })).toThrow(
        'AUTH_GOOGLE_CLIENT_SECRET must not contain spaces, line breaks or other control characters',
      );
    });

    it('refuses Google twice', () => {
      for (const issuer of ['https://accounts.google.com', 'https://accounts.google.com/']) {
        expect(() =>
          validateEnv({ ...GOOGLE, OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'x', OIDC_CLIENT_SECRET: 'y' }),
        ).toThrow(/^Google is configured twice — OIDC_ISSUER is Google and AUTH_GOOGLE_CLIENT_ID is set/);
      }
      expect(() =>
        validateEnv({
          ...GITHUB,
          OIDC_ISSUER: 'https://accounts.google.com',
          OIDC_CLIENT_ID: 'x',
          OIDC_CLIENT_SECRET: 'y',
        }),
      ).not.toThrow();
    });

    it('reads the test seams only as bare http(s) bases, and in production only to a stand-in on this machine', () => {
      const seams = {
        ...GOOGLE,
        ...GITHUB,
        AUTH_GOOGLE_ISSUER: 'http://127.0.0.1:9001/',
        AUTH_GITHUB_URL: 'http://127.0.0.1:9002',
        AUTH_GITHUB_API_URL: 'http://127.0.0.1:9002/api',
      };
      expect(validateEnv(seams).signInProviders.map((p) => [p.issuerKey, p.endpoint, p.apiUrl])).toEqual([
        ['https://accounts.google.com', 'http://127.0.0.1:9001', ''],
        ['https://github.com', 'http://127.0.0.1:9002', 'http://127.0.0.1:9002/api'],
      ]);
      expect(() => validateEnv({ ...seams, AUTH_GITHUB_API_URL: 'http://127.0.0.1:9002/?k=v' })).toThrow(
        /AUTH_GITHUB_API_URL .* must not carry a query string or fragment/,
      );
      const prod = { ...PROD, ...seams, FRONTEND_URL: 'https://sarati.example.com' };
      expect(() => validateEnv(prod)).not.toThrow();
      for (const [name, url, reached] of [
        ['AUTH_GOOGLE_ISSUER', 'https://accounts.example.com', 'accounts.google.com'],
        ['AUTH_GITHUB_URL', 'https://ghe.corp.example', 'github.com'],
        ['AUTH_GITHUB_API_URL', 'https://ghe.corp.example/api/v3', 'api.github.com'],
        ['AUTH_GITHUB_URL', 'http://github.internal', 'github.com'],
      ] as const) {
        const refused = (): unknown => validateEnv({ ...prod, [name]: url });
        expect(refused).toThrow(
          `${name} is for testing against a stand-in on this machine, so production refuses it anywhere else — unset it to reach ${reached} itself.`,
        );
        expect(refused).not.toThrow(url);
        expect(() => validateEnv({ ...seams, [name]: url })).not.toThrow();
      }
      expect(() => validateEnv({ ...prod, FRONTEND_URL: 'http://sarati.example.com' })).toThrow(
        /^FRONTEND_URL must be https in production/,
      );
    });

    it('needs FRONTEND_URL to be a bare origin whichever provider is on', () => {
      expect(() => validateEnv({ ...GITHUB, FRONTEND_URL: 'https://sarati.example.com/app' })).toThrow(
        /but it carries a path — every sign-in provider's redirect URI is derived from it\.$/,
      );
    });

    it('warns that a Google or GitHub app connection is not sign-in, only while that sign-in is unset', () => {
      const said = (): string[] =>
        warned.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('OAUTH_'));
      validateEnv({ OAUTH_GOOGLE_CLIENT_ID: 'app-id', ...GITHUB });
      expect(said()).toEqual([
        'OAUTH_GOOGLE_CLIENT_ID configures Google app connections, not sign-in — sign-in with Google reads AUTH_GOOGLE_CLIENT_ID and AUTH_GOOGLE_CLIENT_SECRET.',
      ]);
      warned.mockClear();
      validateEnv({ OAUTH_GITHUB_CLIENT_ID: 'app-id', ...GOOGLE });
      expect(said()).toEqual([
        'OAUTH_GITHUB_CLIENT_ID configures GitHub app connections, not sign-in — sign-in with GitHub reads AUTH_GITHUB_CLIENT_ID and AUTH_GITHUB_CLIENT_SECRET.',
      ]);
      warned.mockClear();
      validateEnv({
        OAUTH_GOOGLE_CLIENT_ID: 'app-id',
        OAUTH_GITHUB_CLIENT_ID: 'app-id',
        ...GOOGLE,
        ...GITHUB,
      });
      expect(said()).toEqual([]);
    });
  });

  describe('open sign-up', () => {
    const GOOGLE = { AUTH_GOOGLE_CLIENT_ID: 'google-id', AUTH_GOOGLE_CLIENT_SECRET: 'google-secret-value' };
    const GITHUB = { AUTH_GITHUB_CLIENT_ID: 'github-id', AUTH_GITHUB_CLIENT_SECRET: 'github-secret-value' };
    const MAIL = { SMTP_HOST: '127.0.0.1', EMAIL_FROM: 'Sarati <no-reply@example.com>' };
    const TURNSTILE = {
      TURNSTILE_SITE_KEY: '0x4AAAAAAAsite',
      TURNSTILE_SECRET_KEY: '0x4AAAAAAAsecret-value',
    };
    const PROD_OPEN = { ...PROD, ...MAIL, FRONTEND_URL: 'https://sarati.example.com', OPEN_SIGNUP: 'true' };
    let warn: jest.SpyInstance;
    const warned = (): string[] =>
      warn.mock.calls.map((call) => String(call[0])).filter((line) => !line.startsWith('SECRET_KEY'));
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());

    it('stays off by default, opening no door and asking no breach list online', () => {
      const cfg = validateEnv({ ...MAIL, ...GOOGLE });
      expect([
        cfg.openSignup,
        cfg.openSignupDoors,
        cfg.signupAllowedDomainList,
        cfg.pwnedPasswordsUrl,
      ]).toEqual([false, [], [], null]);
    });

    it('opens email and password where the instance sends mail, and each configured Google or GitHub, never the OIDC door', () => {
      const oidc = {
        OIDC_ISSUER: 'https://login.example.com/',
        OIDC_CLIENT_ID: 'x',
        OIDC_CLIENT_SECRET: 'y',
      };
      const cfg = validateEnv({
        ...MAIL,
        ...GOOGLE,
        ...GITHUB,
        ...oidc,
        LOCAL_AUTH_ENABLED: 'true',
        OPEN_SIGNUP: 'true',
      });
      expect(cfg.openSignupDoors).toEqual(['password', 'google', 'github']);
      expect(cfg.pwnedPasswordsUrl).toBe('https://api.pwnedpasswords.com');
      expect(validateEnv({ ...GITHUB, OPEN_SIGNUP: 'true' }).openSignupDoors).toEqual(['github']);
      expect(validateEnv({ ...MAIL, OPEN_SIGNUP: 'true' }).openSignupDoors).toEqual(['password']);
    });

    it('refuses to boot when OPEN_SIGNUP opens no door', () => {
      expect(() => validateEnv({ OPEN_SIGNUP: 'true' })).toThrow(
        /^OPEN_SIGNUP=true opens no door: a stranger's email and password sign-up needs an email transport/,
      );
      expect(() =>
        validateEnv({
          OPEN_SIGNUP: 'true',
          OIDC_ISSUER: 'https://login.example.com/',
          OIDC_CLIENT_ID: 'x',
          OIDC_CLIENT_SECRET: 'y',
        }),
      ).toThrow(
        /needs LOCAL_AUTH_ENABLED=true and an email transport.*OIDC_\* sign-up follows OIDC_ALLOWED_DOMAINS instead\.$/,
      );
    });

    it('warns when passwords close for want of mail, invites included, naming the doors that do open', () => {
      validateEnv({ ...GOOGLE, ...GITHUB, OPEN_SIGNUP: 'true' });
      expect(warned()).toEqual([
        expect.stringMatching(
          /password sign-up is closed, through an invite too, since anyone here can make one\. Strangers and invited people sign up with Google and GitHub only\. Set SMTP_HOST or RESEND_API_KEY/,
        ),
      ]);
    });

    it('warns in production without Turnstile, and is quiet with it', () => {
      validateEnv(PROD_OPEN);
      expect(warned()).toEqual([
        expect.stringMatching(/^OPEN_SIGNUP is on in production without a bot check/),
      ]);
      warn.mockClear();
      expect(validateEnv({ ...PROD_OPEN, ...TURNSTILE }).turnstile).toEqual({
        siteKey: TURNSTILE.TURNSTILE_SITE_KEY,
        secretKey: TURNSTILE.TURNSTILE_SECRET_KEY,
        verifyUrl: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
        testKeys: false,
      });
      expect(warned()).toEqual([]);
    });

    it('reads SIGNUP_ALLOWED_DOMAINS in ASCII whatever form or case each is written in, and only beside OPEN_SIGNUP', () => {
      const cfg = validateEnv({
        ...MAIL,
        OPEN_SIGNUP: 'true',
        SIGNUP_ALLOWED_DOMAINS: ' Acme.com, BÜCHER.de ,xn--caf-dma.fr,',
      });
      expect(cfg.signupAllowedDomainList).toEqual(['acme.com', 'xn--bcher-kva.de', 'xn--caf-dma.fr']);
      for (const bad of ['@acme.com', 'https://acme.com', 'acme .com', 'acme.com.']) {
        expect(() => validateEnv({ ...MAIL, OPEN_SIGNUP: 'true', SIGNUP_ALLOWED_DOMAINS: bad })).toThrow(
          /^Entry 1 of SIGNUP_ALLOWED_DOMAINS is not a bare email domain — list bare email domains/,
        );
      }
      expect(() => validateEnv({ ...MAIL, SIGNUP_ALLOWED_DOMAINS: 'acme.com' })).toThrow(
        /^SIGNUP_ALLOWED_DOMAINS narrows who OPEN_SIGNUP lets make an account, so it needs OPEN_SIGNUP=true/,
      );
    });

    it('names a refused list entry or URL by its variable and place, never its value, old variables and new alike', () => {
      const refusal = (raw: Record<string, string>): string => {
        try {
          validateEnv({ ...MAIL, OPEN_SIGNUP: 'true', ...raw });
        } catch (err) {
          return (err as Error).message;
        }
        throw new Error('it booted');
      };
      const secret = 'secret-internal-name.corp!';
      const domains = refusal({ SIGNUP_ALLOWED_DOMAINS: `acme.com, ${secret}` });
      expect(domains).toMatch(/^Entry 2 of SIGNUP_ALLOWED_DOMAINS is not a bare email domain/);
      const oidc = refusal({
        OIDC_ISSUER: 'https://login.example.com/',
        OIDC_CLIENT_ID: 'sarati',
        OIDC_CLIENT_SECRET: 'client-secret-value',
        OIDC_ALLOWED_DOMAINS: `${secret},acme.com`,
      });
      expect(oidc).toMatch(/^Entry 1 of OIDC_ALLOWED_DOMAINS is not a bare email domain/);
      const value = 'not a url sk_live_123';
      const urls: Record<string, Record<string, string>> = {
        TURNSTILE_VERIFY_URL: TURNSTILE,
        PWNED_PASSWORDS_URL: {},
        COMPOSIO_BASE_URL: {},
        RESEND_API_URL: { SMTP_HOST: '', RESEND_API_KEY: 're_resend-key-value' },
      };
      for (const [name, beside] of Object.entries(urls)) {
        expect(refusal({ ...beside, [name]: value })).toBe(
          `Invalid ${name} — it must be an http(s) URL with a hostname, like https://api.example.com`,
        );
      }
      for (const message of [domains, oidc]) expect(message).not.toContain('secret-internal');
    });

    it('refuses half of Turnstile, naming the missing key and never a value', () => {
      const half = (): unknown => validateEnv({ TURNSTILE_SITE_KEY: TURNSTILE.TURNSTILE_SITE_KEY });
      expect(half).toThrow(
        'TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are set together or not at all — TURNSTILE_SECRET_KEY is missing',
      );
      expect(() => validateEnv({ TURNSTILE_SECRET_KEY: TURNSTILE.TURNSTILE_SECRET_KEY })).toThrow(
        /TURNSTILE_SITE_KEY is missing$/,
      );
      expect(() => validateEnv({ TURNSTILE_SECRET_KEY: TURNSTILE.TURNSTILE_SECRET_KEY })).not.toThrow(
        /secret-value/,
      );
    });

    it("takes Cloudflare's test keys as a pair outside production only, with a warning", () => {
      const test = {
        TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
        TURNSTILE_SECRET_KEY: `2x${'0'.repeat(31)}AA`,
      };
      expect(validateEnv(test).turnstile?.testKeys).toBe(true);
      expect(warned()).toEqual([
        expect.stringMatching(/^TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are Cloudflare's test keys/),
      ]);
      expect(() => validateEnv({ ...PROD_OPEN, ...test })).toThrow(
        /^TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are Cloudflare's test keys, .* production refuses them/,
      );
    });

    it("refuses each of Cloudflare's published test site keys in production, naming the variable and never a value", () => {
      for (const siteKey of [
        '1x00000000000000000000AA',
        '2x00000000000000000000AB',
        '1x00000000000000000000BB',
        '2x00000000000000000000BB',
        '3x00000000000000000000FF',
      ]) {
        const boot = (): unknown => validateEnv({ ...PROD_OPEN, ...TURNSTILE, TURNSTILE_SITE_KEY: siteKey });
        expect(boot).toThrow(
          /^TURNSTILE_SITE_KEY is one of Cloudflare's test keys, which pass or fail every visitor alike — production refuses them/,
        );
        expect(boot).not.toThrow(siteKey);
      }
      expect(() =>
        validateEnv({ ...PROD_OPEN, ...TURNSTILE, TURNSTILE_SECRET_KEY: `1x${'0'.repeat(31)}AA` }),
      ).toThrow(/^TURNSTILE_SECRET_KEY is one of Cloudflare's test keys/);
    });

    it('refuses a test key beside a real one anywhere, since siteverify then refuses every visitor', () => {
      expect(() => validateEnv({ ...TURNSTILE, TURNSTILE_SITE_KEY: '3x00000000000000000000FF' })).toThrow(
        "TURNSTILE_SITE_KEY is one of Cloudflare's test keys and the other Turnstile key is not, so siteverify refuses every visitor's token — set both to test keys, or both to your widget's own.",
      );
      expect(() => validateEnv({ ...TURNSTILE, TURNSTILE_SECRET_KEY: `3x${'0'.repeat(31)}AA` })).toThrow(
        /^TURNSTILE_SECRET_KEY is one of Cloudflare's test keys and the other Turnstile key is not/,
      );
    });

    it('reads TURNSTILE_VERIFY_URL and PWNED_PASSWORDS_URL as seams, in production only to this machine', () => {
      const seams = {
        ...MAIL,
        ...TURNSTILE,
        OPEN_SIGNUP: 'true',
        TURNSTILE_VERIFY_URL: 'http://127.0.0.1:9100/siteverify',
        PWNED_PASSWORDS_URL: 'http://127.0.0.1:9101/',
      };
      const cfg = validateEnv(seams);
      expect([cfg.turnstile?.verifyUrl, cfg.pwnedPasswordsUrl]).toEqual([
        'http://127.0.0.1:9100/siteverify',
        'http://127.0.0.1:9101',
      ]);
      expect(validateEnv({ ...seams, OPEN_SIGNUP: 'false' }).pwnedPasswordsUrl).toBeNull();
      const prod = { ...PROD_OPEN, ...seams };
      expect(() => validateEnv(prod)).not.toThrow();
      expect(() => validateEnv({ ...prod, TURNSTILE_VERIFY_URL: 'https://verify.example.com' })).toThrow(
        'TURNSTILE_VERIFY_URL is for testing against a stand-in on this machine, so production refuses it anywhere else — unset it to reach challenges.cloudflare.com itself.',
      );
      expect(() => validateEnv({ ...prod, PWNED_PASSWORDS_URL: 'https://range.example.com' })).toThrow(
        /^PWNED_PASSWORDS_URL is for testing .* to reach api\.pwnedpasswords\.com itself\.$/,
      );
    });

    it('needs FRONTEND_URL to be the bare origin the bot check compares hostnames with', () => {
      expect(() => validateEnv({ ...TURNSTILE, FRONTEND_URL: 'https://sarati.example.com/app' })).toThrow(
        /but it carries a path — the bot check compares it with the page a visitor passed it on\.$/,
      );
    });
  });

  it('refuses to run dev-mode against a non-local database (prod DB, insecure defaults)', () => {
    expect(() => validateEnv({ DATABASE_URL: 'postgresql://u:p@db.example.com:5432/orchestr' })).toThrow(
      /non-local host/,
    );
    // A local database in development is fine.
    expect(() => validateEnv({ DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/orchestr_svc' })).not.toThrow();
    expect(() => validateEnv({ DATABASE_URL: 'postgresql://u:p@localhost:5432/orchestr_svc' })).not.toThrow();
    expect(() => validateEnv({ DATABASE_URL: 'postgresql://u:p@127.0.0.2:5432/orchestr_svc' })).not.toThrow();
  });

  it('normalizes environment casing (Production must not bypass guards)', () => {
    expect(() =>
      validateEnv({ ENVIRONMENT: 'Production', DATABASE_URL: 'postgresql://u:p@h:5/d', FERNET_KEY: 'x' }),
    ).toThrow(/SECRET_KEY/);
  });
});
