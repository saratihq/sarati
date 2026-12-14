import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SignJWT, decodeJwt } from 'jose';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { LOCAL_ISSUER } from '../src/auth/sessions/access-token';
import { configureApp } from '../src/bootstrap';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

// Throwaway e2e Fernet key (32 zero bytes base64url) — never a real secret.
const TEST_FERNET_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const SECRET_KEY = 'an-e2e-secret-key-for-the-auth-slice';
const PASSWORD = 'a-long-enough-passphrase';

describe('auth slice (e2e, isolated DB)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.FERNET_KEY = TEST_FERNET_KEY;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    process.env.DATABASE_URL = ADMIN_URL;
    delete process.env.LOCAL_AUTH_ENABLED;
    delete process.env.SECRET_KEY;
  });

  const me = (token?: string): request.Test => {
    const req = request(app.getHttpServer()).get('/api/auth/me');
    return token === undefined ? req : req.set('Authorization', `Bearer ${token}`);
  };

  it('answers no token, a garbage one and an expired session 401, each saying which', async () => {
    const owner = await request(app.getHttpServer())
      .post('/api/auth/local/register')
      .send({ email: 'owner@e2e.local', password: PASSWORD, name: 'Owner' })
      .expect(201);
    const token = owner.body.token as string;
    await me(token).expect(200);
    const { sub, sid, method } = decodeJwt(token);
    const lapsed = await new SignJWT({ method, sid })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(LOCAL_ISSUER)
      .setSubject(sub!)
      .setIssuedAt(Math.floor(Date.now() / 1000) - 15 * 60)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(new TextEncoder().encode(SECRET_KEY));

    const none = await me().expect(401);
    const garbage = await me('not-a-jwt').expect(401);
    const expired = await me(lapsed).expect(401);
    expect(
      [none, garbage, expired].map((res) => ({
        detail: res.body.detail as unknown,
        code: res.body.code as unknown,
        challenge: res.headers['www-authenticate'],
      })),
    ).toEqual([
      { detail: 'Not authenticated', code: 'no_credentials', challenge: 'Bearer' },
      { detail: 'Invalid token', code: 'token_rejected', challenge: undefined },
      { detail: 'Token expired', code: 'token_expired', challenge: undefined },
    ]);
  });
});

describe('mock-auth mode (e2e, isolated DB)', () => {
  let app: INestApplication;
  let e2eUrl: string;

  beforeAll(async () => {
    e2eUrl = await createE2eDatabase(ADMIN_URL);
    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'true';
    process.env.FERNET_KEY = TEST_FERNET_KEY;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.MOCK_AUTH = 'false';
  });

  it('mock user parity: fixed id, /auth/me works without a token', async () => {
    const res = await request(app.getHttpServer()).get('/api/auth/me').expect(200);
    expect(res.body.user.id).toBe('00000000-0000-0000-0000-000000000001');
    expect(res.body.user.email).toBe('test@example.com');
  });
});
