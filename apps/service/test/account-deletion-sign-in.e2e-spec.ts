import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from 'pg';
import { EntityManager } from 'typeorm';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { deletionFinished, markDeletion } from '../src/accounts/account-deletion.sql';
import { UserEntity } from '../src/database/entities/user.entity';
import { sqlOverClient } from '../src/database/sql-port';
import { insertAccount, type Account } from './support/accounts';
import { bounded, lockProbes } from './support/lock-probes';
import { OidcBrowser } from './support/oidc-browser';
import { type IdpAccount, type RealIdp, startRealIdp } from './support/oidc-idp';
import {
  REDIRECT_URI,
  SSO_SECRET_KEY,
  bootSsoApp,
  clientAddress,
  from,
  newBinding,
  snapshotEnv,
} from './support/sso-app';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const ACCOUNTS: Record<string, IdpAccount> = {
  'sub-witness': { email: 'witness@example.com', email_verified: true, name: 'Witness' },
  'sub-gone': { email: 'gone@example.com', email_verified: true, name: 'Gone Person' },
  'sub-linking': { email: 'linking.sso@example.com', email_verified: true },
  'sub-moving': { email: 'moving@example.com', email_verified: true },
};

interface Flow {
  binding: string;
  state: string;
  authorizeUrl: string;
  address: string;
}

/** A Clerk instance on loopback: its JWKS, and the profile its backend API answers for each subject. */
async function fakeClerk(): Promise<{
  issuer: string;
  profiles: Map<string, string>;
  token: (sub: string) => Promise<string>;
  close: () => Promise<void>;
}> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const profiles = new Map<string, string>();
  const server: Server = createServer((req, res) => {
    const user = /^\/v1\/users\/([^/]+)$/.exec(req.url ?? '')?.[1];
    const email = user ? profiles.get(user) : undefined;
    const body =
      req.url === '/.well-known/jwks.json'
        ? { keys: [jwk] }
        : email
          ? { primary_email_address_id: 'e1', email_addresses: [{ id: 'e1', email_address: email }] }
          : null;
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sign = (sub: string): Promise<string> =>
    new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(issuer)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
  return {
    issuer,
    profiles,
    token: sign,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

const clerkId = (): string => `user_${randomBytes(12).toString('hex')}`;

/** Every sign-in door but a session's, across a deletion: single sign-on through a real OpenID provider, then Clerk (e2e, isolated DB). */
describe('a deleted account at the single sign-on and Clerk doors (e2e, isolated DB)', () => {
  let idp: RealIdp;
  let app: INestApplication;
  let db: Client;
  let databaseUrl: string;
  let restoreEnv: () => void;
  const probes = lockProbes(
    () => app,
    () => db,
  );
  const deletion = (): AccountDeletionService => app.get(AccountDeletionService);
  const person = (label: string): Promise<Account> => insertAccount(db, label, SSO_SECRET_KEY);

  /** Marks `userId` on a connection of its own, as the operator's CLI does, while the app's request is held. */
  async function markElsewhere(userId: string): Promise<void> {
    const other = new Client({ connectionString: databaseUrl });
    await other.connect();
    try {
      await other.query('BEGIN');
      expect((await markDeletion(sqlOverClient(other), userId)).blockers).toEqual([]);
      await other.query('COMMIT');
    } finally {
      await other.end();
    }
  }

  const rowOf = async (id: string): Promise<Record<string, unknown> | undefined> =>
    (
      await db.query(
        `SELECT email, name, email_verified, clerk_user_id, deleted_at IS NOT NULL AS deleted FROM users WHERE id = $1`,
        [id],
      )
    ).rows[0];

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    idp = await startRealIdp({ redirectUri: REDIRECT_URI, accounts: ACCOUNTS });
    databaseUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: databaseUrl });
    await db.connect();
    await person('witness');
    app = await bootSsoApp(databaseUrl, {
      OIDC_ISSUER: idp.issuer,
      OIDC_CLIENT_ID: idp.clientId,
      OIDC_CLIENT_SECRET: idp.clientSecret,
      LOCAL_AUTH_ENABLED: 'true',
    });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    await idp?.stop();
    delete process.env.CLERK_API_URL;
    delete process.env.CLERK_SECRET_KEY;
    restoreEnv();
  });

  describe('single sign-on', () => {
    async function start(path = '/api/auth/oidc/start', token?: string, password?: string): Promise<Flow> {
      const address = clientAddress();
      const { binding, bindingHash } = newBinding();
      const req = from(app, address).post(path);
      if (token) void req.set('Authorization', `Bearer ${token}`);
      const res = await req
        .send({ binding_hash: bindingHash, ...(password ? { current_password: password } : {}) })
        .expect(200);
      return {
        binding,
        state: res.body.state as string,
        authorizeUrl: res.body.authorize_url as string,
        address,
      };
    }

    async function complete(flow: Flow, login: string, path = '/api/auth/oidc/complete', token?: string) {
      const callback = await new OidcBrowser().authorize(flow.authorizeUrl, REDIRECT_URI, login);
      const req = from(app, flow.address).post(path);
      if (token) void req.set('Authorization', `Bearer ${token}`);
      return req.send({ code: callback.code, state: flow.state, binding: flow.binding, iss: callback.iss });
    }

    const signIn = async (login: string) => complete(await start(), login);

    it('6/7: once marked, the deleted account’s identity signs in to a fresh, empty account at its address, never to it, and the finish leaves that account alone', async () => {
      expect((await signIn('sub-witness')).status).toBe(200);
      const first = await signIn('sub-gone');
      expect(first.status).toBe(200);
      const goneId = first.body.user.id as string;
      const goneSession = first.body.token as string;

      await deletion().mark(goneId);

      await from(app).get('/api/auth/me').set('Authorization', `Bearer ${goneSession}`).expect(401);
      const again = await signIn('sub-gone');
      expect(again.status).toBe(200);
      const freshId = again.body.user.id as string;
      expect(freshId).not.toBe(goneId);
      expect(again.body.user.email).toBe('gone@example.com');

      await deletion().finish(goneId);

      expect(await deletionFinished(sqlOverClient(db), goneId)).toBe(true);
      expect(await rowOf(freshId)).toEqual({
        email: 'gone@example.com',
        name: 'Gone Person',
        email_verified: true,
        clerk_user_id: null,
        deleted: false,
      });
      const identities = await db.query(`SELECT user_id FROM user_identities WHERE subject = 'sub-gone'`);
      expect(identities.rows).toEqual([{ user_id: freshId }]);
      await from(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${again.body.token as string}`)
        .expect(200);
    });

    it('a single sign-on that found the account before a deletion marked it gives the deleted account no address, and signs nothing in', async () => {
      const first = await signIn('sub-moving');
      expect(first.status).toBe(200);
      const p = first.body.user.id as string;
      await db.query(`UPDATE users SET email = 'moved.away@example.com' WHERE id = $1`, [p]);
      const hold = bounded(probes.holdQuery(/pg_advisory_xact_lock/, 'before'), 'the sign-in');
      try {
        const signingIn = signIn('sub-moving').then((res) => res);
        await hold.arrived;
        await markElsewhere(p);
        hold.release();
        const res = await signingIn;
        expect(res.status).toBe(401);
        expect(res.body.code).toBe('account_deleted');
      } finally {
        hold.restore();
      }
      expect(await rowOf(p)).toEqual(
        expect.objectContaining({ email: 'moved.away@example.com', email_verified: false, deleted: true }),
      );
      await deletion().finish(p);
      expect(await deletionFinished(sqlOverClient(db), p)).toBe(true);
    });

    it('connects nothing to an account a deletion marks while its single sign-on link completes', async () => {
      const p = await person('linking');
      const flow = await start('/api/auth/oidc/link/start', p.session, p.password);
      const hold = bounded(probes.holdQuery(/pg_advisory_xact_lock/, 'before'), 'the link');
      try {
        const linking = complete(flow, 'sub-linking', '/api/auth/oidc/link/complete', p.session).then(
          (res) => res,
        );
        await hold.arrived;
        await markElsewhere(p.id);
        hold.release();
        const res = await linking;
        expect(res.status).toBe(401);
        expect(res.body.code).toBe('account_deleted');
      } finally {
        hold.restore();
      }
      expect((await db.query(`SELECT 1 FROM user_identities WHERE user_id = $1`, [p.id])).rows).toEqual([]);
      await deletion().finish(p.id);
      expect(await deletionFinished(sqlOverClient(db), p.id)).toBe(true);
    });
  });

  describe('Clerk', () => {
    let clerk: Awaited<ReturnType<typeof fakeClerk>>;
    const me = async (sub: string) =>
      from(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${await clerk.token(sub)}`);

    beforeAll(async () => {
      clerk = await fakeClerk();
      await app.close();
      process.env.CLERK_API_URL = clerk.issuer;
      process.env.CLERK_SECRET_KEY = 'sk_test_loopback';
      app = await bootSsoApp(databaseUrl, { CLERK_ISSUER: clerk.issuer, LOCAL_AUTH_ENABLED: 'true' });
    }, 60_000);

    afterAll(async () => {
      await clerk?.close();
    });

    it('6: a Clerk sign-in at a deleted account’s address provisions a fresh account and never reaches it', async () => {
      const p = await person('clerk-old-address');
      await deletion().mark(p.id);
      const sub = clerkId();
      clerk.profiles.set(sub, p.email);

      const res = await me(sub);

      expect(res.status).toBe(200);
      expect(res.body.user.id).not.toBe(p.id);
      expect(res.body.user.email).toBe(p.email);
      expect((await rowOf(p.id))?.clerk_user_id).toBeNull();
      await deletion().finish(p.id);
    });

    it('a Clerk adopt that read the account before a deletion marked it adopts nothing, and provisions a fresh account', async () => {
      const p = await person('clerk-adopt-race');
      const sub = clerkId();
      clerk.profiles.set(sub, p.email);
      const findOne = EntityManager.prototype.findOne;
      let resolveArrived = (): void => undefined;
      let release = (): void => undefined;
      const arrived = new Promise<void>((resolve) => (resolveArrived = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      let held = false;
      const spy = jest.spyOn(EntityManager.prototype, 'findOne').mockImplementation(async function (
        this: EntityManager,
        ...args: Parameters<EntityManager['findOne']>
      ) {
        const found: unknown = await findOne.apply(this, args);
        const where = (args[1] as { where?: Record<string, unknown> } | undefined)?.where;
        if (!held && args[0] === UserEntity && where && 'clerkUserId' in where && 'email' in where) {
          held = true;
          resolveArrived();
          await released;
        }
        return found as never;
      });
      try {
        const signingIn = me(sub).then((res) => res);
        await arrived;
        await markElsewhere(p.id);
        release();
        const res = await signingIn;
        expect(res.status).toBe(200);
        expect(res.body.user.id).not.toBe(p.id);
      } finally {
        release();
        spy.mockRestore();
      }
      expect(await rowOf(p.id)).toEqual({
        email: p.email,
        name: 'Deleted user',
        email_verified: false,
        clerk_user_id: null,
        deleted: true,
      });
      await deletion().finish(p.id);
      expect(await deletionFinished(sqlOverClient(db), p.id)).toBe(true);
    });

    it('a Clerk sign-in never signs in as a deleted account that holds its Clerk id', async () => {
      const p = await person('clerk-held');
      await deletion().mark(p.id);
      const sub = clerkId();
      await db.query(`UPDATE users SET clerk_user_id = $2 WHERE id = $1`, [p.id, sub]);

      const res = await me(sub);

      expect(res.status).toBe(401);
      await db.query(`UPDATE users SET clerk_user_id = NULL WHERE id = $1`, [p.id]);
      await deletion().finish(p.id);
    });
  });
});
