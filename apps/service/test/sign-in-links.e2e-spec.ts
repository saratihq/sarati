import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** The sign-in screen learns the instance's terms and privacy policy from the status it reads before anyone signs in. */
describe('sign-in links to the terms and privacy policy (e2e, isolated DB)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.CLERK_ISSUER = '';
    process.env.DBOS_ENABLED = 'false';
    process.env.SECRET_KEY = 'a-test-secret-key-for-local-sessions';
    process.env.TERMS_URL = 'https://example.com/legal/terms';
    process.env.PRIVACY_POLICY_URL = 'https://example.com/legal/privacy';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    process.env.DATABASE_URL = ADMIN_URL;
    delete process.env.TERMS_URL;
    delete process.env.PRIVACY_POLICY_URL;
  });

  it('carries both links to a caller that has not signed in', async () => {
    const res = await request(app.getHttpServer()).get('/api/auth/local/status').expect(200);
    expect(res.body).toEqual({
      enabled: true,
      awaiting_bootstrap: true,
      oidc: false,
      providers: [],
      email_delivery: false,
      password_reset: false,
      open_signup: [],
      open_signup_narrowed: false,
      bot_check: null,
      terms_url: 'https://example.com/legal/terms',
      privacy_policy_url: 'https://example.com/legal/privacy',
    });
  });
});
