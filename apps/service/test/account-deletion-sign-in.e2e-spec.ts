import type { INestApplication } from '@nestjs/common';
import { Client } from 'pg';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { deletionFinished, markDeletion } from '../src/accounts/account-deletion.sql';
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

/** Every sign-in door but a session's, across a deletion: single sign-on through a real OpenID provider (e2e, isolated DB). */
describe('a deleted account at the single sign-on door (e2e, isolated DB)', () => {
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
      expect((await markDeletion(sqlOverClient(other), userId, false)).blockers).toEqual([]);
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
    jest.spyOn(deletion(), 'sweep').mockResolvedValue();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    await idp?.stop();
    restoreEnv();
  });

  describe('single sign-on', () => {
    async function start(path = '/api/auth/oidc/start', token?: string): Promise<Flow> {
      const address = clientAddress();
      const { binding, bindingHash } = newBinding();
      const req = from(app, address).post(path);
      if (token) void req.set('Authorization', `Bearer ${token}`);
      const res = await req.send({ binding_hash: bindingHash }).expect(200);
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
      const flow = await start('/api/auth/oidc/link/start', p.session);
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
});
