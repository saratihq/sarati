import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import type { EnvConfig } from '../src/config/env.config';
import { ComposioProvider } from '../src/connections/composio.provider';
import { ConnectionsService } from '../src/connections/connections.service';
import { ComposioTriggerProvider } from '../src/providers/composio-trigger.provider';
import type { ActivationFault } from '../src/triggers/activation-fault';
import type { ActivationHealth } from '../src/triggers/activation-health';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { TriggerSignalsService } from '../src/triggers/trigger-signals.service';
import { TriggersService } from '../src/triggers/triggers.service';
import { insertApiKey } from './support/api-keys';
import { type ComposioFixture, startComposioFixture } from './support/composio-fixture';
import { listComposioTriggers } from './support/composio-trigger-listing';
import { failureEmailFixtures } from './support/failure-emails';
import { ir, irNode } from './support/golden-docs';
import { edgeOn } from './support/limits-fixture';
import { listenOnLoopback } from './support/listen';
import { type MailCatcher, startMailCatcher } from './support/mail-catcher';
import { insertPersonalOrgs } from './support/personal-org';
import { seedPlatformKeyEverywhere } from './support/platform-keys';
import { rateMinute } from './support/rate-minute';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const NO_EVENTS = 'Acmecrm no longer sends events for this trigger, so it starts no runs.';
const PAUSED = { disabled_at: '2026-12-24T08:00:00Z', disabled_reason: 'connection_expired' };

const onNewDeal = (pipeline: string, says = 'hi') => ({
  ...ir(
    [
      { ...irNode('sub', 'acmecrm.new_deal', { pipeline }), metadata: { trigger: true } },
      irNode('say', 'text.concat', { texts: [says], separator: '' }),
    ],
    [edgeOn('sub', 'say')],
  ),
  name: 'On new deal',
});

/** Composio pauses a trigger and tells nobody; the clean-up's look at its list notices, against real Postgres and a stand-in that keeps triggers and accounts. */
describe('a trigger that Composio paused (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let composio: ComposioFixture;
  let catcher: MailCatcher;
  let nextMinute = (): void => undefined;
  let key = '';
  let accounts = 0;
  const userId = randomUUID();
  const orgId = randomUUID();
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const { pass, later, mailTo } = failureEmailFixtures(() => ({ app, db, catcher }));
  const asOwner = (r: request.Test): request.Test =>
    r.set('Authorization', `Bearer ${key}`).set('X-Org-Id', orgId);

  const look = (): Promise<void> => app.get(TriggersService).reapOrphanedComposioSubscriptions();
  const renew = (wf: string): Promise<void> =>
    app.get(TriggerReconcilerService).reconcile(wf, { selfHeal: true });
  const healthOf = async (wf: string): Promise<ActivationHealth> =>
    (await app.get(TriggerSignalsService).healthOf([wf])).get(wf)![0]!;
  const faultOf = async (wf: string): Promise<ActivationFault | null> =>
    (
      await db.query<{ fault: ActivationFault | null }>(
        `SELECT fault FROM runtime_trigger_activations WHERE workflow_id = $1`,
        [wf],
      )
    ).rows[0]!.fault;
  /** As if its trouble had begun `hours` ago. */
  const began = (wf: string, hours: number): Promise<unknown> =>
    db.query(
      `UPDATE runtime_trigger_activations SET fault = fault || jsonb_build_object('since', $2::text) WHERE workflow_id = $1`,
      [wf, new Date(Date.now() - hours * 3_600_000).toISOString()],
    );
  const questions = (account: string): number =>
    composio.arrivals.filter((x) => x.call === `GET /api/v3/connected_accounts/${account}`).length;
  const connectionState = async (id: string): Promise<unknown> =>
    (await db.query(`SELECT status, status_reason FROM connections WHERE id = $1`, [id])).rows[0];

  const deploy = async (doc: Record<string, unknown>): Promise<string> => {
    nextMinute();
    const deployed = await asOwner(http().post('/api/deploy').send({ workflow_json: doc })).expect(201);
    return deployed.body.workflow_id as string;
  };
  const publish = async (wf: string, doc: Record<string, unknown>): Promise<void> => {
    nextMinute();
    const { body } = await asOwner(http().get(`/api/workflows/${wf}/versions`)).expect(200);
    const head = (body.versions as Array<{ id: string; version_number: number }>).reduce((a, b) =>
      b.version_number > a.version_number ? b : a,
    );
    await asOwner(
      http()
        .post(`/api/workflows/${wf}/commit`)
        .send({ workflow_ir: doc, commit_message: 'next', base_version_id: head.id }),
    ).expect(201);
    await asOwner(http().post(`/api/workflows/${wf}/publish`).send({})).expect(201);
  };

  interface Live {
    wf: string;
    connection: string;
    account: string;
    instance: string;
  }
  /** A live trigger on an account of its own, which production uses from now on. */
  const live = async (): Promise<Live> => {
    accounts += 1;
    const account = `ca_own_${accounts}`;
    const { id } = await app.get(ConnectionsService).createManaged(userId, 'acmecrm', account);
    await db.query(`UPDATE connections SET status = 'active' WHERE id = $1`, [id]);
    await db.query(
      `INSERT INTO environment_connections (environment_id, app, connection_id)
       SELECT id, 'acmecrm', $2 FROM environments WHERE org_id = $1 AND name = 'production'
       ON CONFLICT (environment_id, app) DO UPDATE SET connection_id = EXCLUDED.connection_id`,
      [orgId, id],
    );
    const wf = await deploy(onNewDeal('won'));
    const instance = `ti_${account}`;
    composio.active.push({ id: instance, connected_account_id: account, disabled_at: null });
    expect(await healthOf(wf)).toMatchObject({ listening: true, last_error: null, trouble: null });
    return { wf, connection: id, account, instance };
  };
  const pause = ({ instance }: Pick<Live, 'instance'>): void => {
    Object.assign(
      composio.active.find(({ id }) => id === instance)!,
      PAUSED,
    );
  };
  const resume = ({ instance }: Live): void => {
    Object.assign(
      composio.active.find(({ id }) => id === instance)!,
      { disabled_at: null },
    );
  };
  const event = async ({ instance, account }: Live): Promise<{ fired: number }> => {
    const body = {
      metadata: { trigger_id: instance, connected_account_id: account },
      data: { deal: 1 },
    };
    return app.get(TriggersService).fireComposioDelivery({
      body,
      rawBody: Buffer.from(JSON.stringify(body)),
      headers: { 'webhook-id': randomUUID() },
    });
  };

  beforeAll(async () => {
    composio = await startComposioFixture();
    catcher = await startMailCatcher();
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    await db.query(
      `INSERT INTO users (id, email, name, email_verified, created_at, updated_at) VALUES ($1, 'p@e2e.local', 'P', true, now(), now())`,
      [userId],
    );
    await insertPersonalOrgs(db, { id: orgId, userId, name: 'P' });
    key = await insertApiKey(db, userId, orgId);
    Object.assign(process.env, {
      DATABASE_URL: url,
      PGBOSS_ENABLED: 'false',
      THROTTLE_LIMIT: '10000',
      MOCK_AUTH: 'false',
      COMPOSIO_BASE_URL: composio.origin,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(catcher.port),
      EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    await seedPlatformKeyEverywhere(app, 'composio_api_key', 'ck_e2e_fake_key');
    listComposioTriggers(app.get(ComposioProvider), 'acmecrm.new_deal');
    jest.spyOn(app.get(ComposioTriggerProvider), 'verifyWebhook').mockResolvedValue({ ok: true });
    nextMinute = rateMinute(app);
    app
      .get<ConfigService<{ env: EnvConfig }, true>>(ConfigService)
      .get('env', { infer: true }).pgBossEnabled = true;
  }, 60_000);

  afterEach(async () => {
    composio.active.length = 0;
    composio.accounts.clear();
    composio.unreadablePages.clear();
    composio.refusesSetUp = false;
    await db.query(`DELETE FROM runtime_trigger_activations`);
    await db.query(`DELETE FROM workflow_env_pointers`);
  });

  afterAll(async () => {
    await app.close();
    await db.end();
    await composio.close();
    await catcher.close();
    for (const name of ['COMPOSIO_BASE_URL', 'SMTP_HOST', 'SMTP_PORT', 'EMAIL_FROM'])
      delete process.env[name];
    process.env.DATABASE_URL = ADMIN_URL;
  });

  describe('because its account expired', () => {
    it('the account reads as expired, as after its Test, and the trigger as not listening at once, but not as lasting for an hour; it is asked about once', async () => {
      const one = await live();
      pause(one);
      composio.accounts.set(one.account, 'EXPIRED');

      await look();
      const noticed = await connectionState(one.connection);
      expect(noticed).toMatchObject({ status: 'expired' });
      const health = await healthOf(one.wf);
      expect(health).toMatchObject({ held_back_by_slot: true, listening: true });
      expect(health.trouble).toMatchObject({ kind: 'not_listening', fix: 'account', lasting: false });
      expect(health.last_error).toContain('Acmecrm account for production');
      expect(await faultOf(one.wf)).toMatchObject({ during: 'pause', cause: 'account' });

      const since = (await faultOf(one.wf))!.since;
      for (let round = 0; round < 3; round++) {
        await renew(one.wf);
        await look();
      }
      expect(questions(one.account)).toBe(1);
      expect((await faultOf(one.wf))!.since).toBe(since);
      await began(one.wf, 1.1);
      expect((await healthOf(one.wf)).trouble).toMatchObject({ kind: 'not_listening', lasting: true });

      // What Test says of the same account is the same.
      await db.query(`UPDATE connections SET status = 'active', status_reason = NULL WHERE id = $1`, [
        one.connection,
      ]);
      await app.get(ConnectionsService).test(userId, one.connection);
      expect(await connectionState(one.connection)).toEqual(noticed);
    });

    it('a test that finds the account working ends it, and so does an event of the trigger, which stays held', async () => {
      const one = await live();
      pause(one);
      composio.accounts.set(one.account, 'EXPIRED');
      await look();

      expect(await event(one)).toEqual({ fired: 1 });
      expect((await healthOf(one.wf)).trouble).toMatchObject({ kind: 'held', fix: 'account' });
      await look();
      expect((await healthOf(one.wf)).trouble).toMatchObject({ kind: 'not_listening' });

      composio.accounts.delete(one.account);
      await app.get(ConnectionsService).test(userId, one.connection);
      await renew(one.wf);
      expect(await healthOf(one.wf)).toMatchObject({ last_error: null, trouble: null });
    });

    it('it stays known as paused when what it is held for is said in other words', async () => {
      const one = await live();
      pause(one);
      composio.accounts.set(one.account, 'EXPIRED');
      await look();
      const { since } = (await faultOf(one.wf))!;
      const rename = (from: string, to: string): Promise<unknown> =>
        db.query(`UPDATE environments SET name = $3 WHERE org_id = $1 AND name = $2`, [orgId, from, to]);
      await rename('production', 'shop');
      try {
        await renew(one.wf);
        expect((await healthOf(one.wf)).last_error).toContain('Acmecrm account for shop');
        expect(await faultOf(one.wf)).toMatchObject({ during: 'pause', cause: 'account', since });
        expect((await healthOf(one.wf)).trouble).toMatchObject({ kind: 'not_listening' });
      } finally {
        await rename('shop', 'production');
      }
    });

    it('two triggers on one account are both noticed, for one question', async () => {
      const one = await live();
      const other = await deploy(onNewDeal('won'));
      pause(one);
      composio.accounts.set(one.account, 'FAILED');
      await look();
      for (const wf of [one.wf, other])
        expect((await healthOf(wf)).trouble).toMatchObject({ kind: 'not_listening' });
      expect(await connectionState(one.connection)).toMatchObject({ status: 'failed' });
      expect(questions(one.account)).toBe(1);
    });
  });

  describe('though its account works', () => {
    it('it gets one round to be renewed, then reads as failing until the list shows it running, however many renewals work or fail', async () => {
      const one = await live();
      pause(one);
      await look();
      expect(await healthOf(one.wf)).toMatchObject({ last_error: null, trouble: null });
      await renew(one.wf);
      await look();
      const said = await healthOf(one.wf);
      expect(said).toMatchObject({ status: 'error', last_error: NO_EVENTS, listening: true });
      expect(said.trouble).toMatchObject({ kind: 'failing', fix: 'trigger', lasting: false });
      expect(await connectionState(one.connection)).toMatchObject({ status: 'active' });

      const known = await faultOf(one.wf);
      expect(known).toMatchObject({ during: 'pause', cause: 'refused' });
      for (const refused of [false, false, false, true, false]) {
        composio.refusesSetUp = refused;
        await renew(one.wf);
        await look();
        expect(await faultOf(one.wf)).toEqual(known);
      }
      await began(one.wf, 1.1);
      expect((await healthOf(one.wf)).trouble).toMatchObject({ kind: 'failing', lasting: true });

      resume(one);
      await look();
      expect(await healthOf(one.wf)).toMatchObject({ last_error: null, trouble: null });
    });

    it('one that a renewal put right in its round is never said to be paused, and the next pause gets a round again', async () => {
      const one = await live();
      pause(one);
      await look();
      resume(one);
      await look();
      pause(one);
      await look();
      expect(await healthOf(one.wf)).toMatchObject({ last_error: null, trouble: null });
      await look();
      expect(await healthOf(one.wf)).toMatchObject({ last_error: NO_EVENTS });
    });

    it('an event that arrives ends it', async () => {
      const one = await live();
      pause(one);
      await look();
      await look();
      expect(await event(one)).toEqual({ fired: 1 });
      expect(await healthOf(one.wf)).toMatchObject({ last_error: null, trouble: null });
    });

    it('a version that leaves the trigger as it is leaves it, and one that sets it up anew ends it', async () => {
      const one = await live();
      pause(one);
      await look();
      await look();
      await publish(one.wf, onNewDeal('won', 'hello'));
      expect(await healthOf(one.wf)).toMatchObject({ last_error: NO_EVENTS });
      await publish(one.wf, onNewDeal('lost', 'hello'));
      expect(await healthOf(one.wf)).toMatchObject({ last_error: null, trouble: null });
    });

    it('its account expiring later says so instead, still as not listening, since when it began', async () => {
      const one = await live();
      pause(one);
      await look();
      await look();
      const { since } = (await faultOf(one.wf))!;
      composio.accounts.set(one.account, 'EXPIRED');
      await look();
      expect(await faultOf(one.wf)).toMatchObject({ during: 'pause', cause: 'account', since });
      expect((await healthOf(one.wf)).trouble).toMatchObject({ kind: 'not_listening', fix: 'account' });
    });
  });

  describe('is left as it was', () => {
    it.each([
      ['its account can’t be read', (one: Live) => composio.accounts.set(one.account, 'unreadable')],
      ['the list can’t be read', () => composio.unreadablePages.add('0')],
      ['a later page of the list can’t be read', () => composio.unreadablePages.add('50')],
    ])('while %s: neither noticed nor ended, and nothing is deleted', async (_, broken) => {
      const one = await live();
      const orphan = { id: 'ti_nobody', connected_account_id: one.account };
      const foreign = Array.from({ length: 50 }, (_x, i) => ({
        id: `ti_foreign_${i}`,
        connected_account_id: 'ca_another_install',
      }));
      composio.active.push(...foreign);
      pause(one);
      broken(one);
      for (let round = 0; round < 3; round++) await look();
      expect(await healthOf(one.wf)).toMatchObject({ last_error: null, trouble: null });
      expect(await connectionState(one.connection)).toMatchObject({ status: 'active' });

      composio.accounts.clear();
      composio.unreadablePages.clear();
      await look();
      await look();
      expect(await healthOf(one.wf)).toMatchObject({ last_error: NO_EVENTS });
      broken(one);
      const deletes = composio.deletes().length;
      if (composio.unreadablePages.size > 0) {
        resume(one);
        composio.active.push(orphan);
      }
      for (let round = 0; round < 3; round++) await look();
      expect(await healthOf(one.wf)).toMatchObject({ last_error: NO_EVENTS });
      expect(composio.deletes()).toHaveLength(deletes);
    });
  });

  describe('its email', () => {
    const me = { email: 'p@e2e.local' };
    const subjects = (): string[] => mailTo(me).map((mail) => mail.subject);
    const ABOUT = "The trigger of “On new deal” isn't working in production";
    beforeEach(async () => {
      for (const table of ['failure_emails', 'failure_alerts']) await db.query(`DELETE FROM ${table}`);
      catcher.messages.length = 0;
    });

    it('for an expired account comes once, after an hour, and says to assign a working one', async () => {
      const one = await live();
      pause(one);
      composio.accounts.set(one.account, 'EXPIRED');
      await look();
      await began(one.wf, 0.9);
      await pass();
      expect(subjects()).toEqual([]);
      await began(one.wf, 1.1);
      await pass();
      await pass();
      expect(subjects()).toEqual([ABOUT]);
      expect(mailTo(me)[0]!.text).toContain(
        'Assign a working account to production, under Integrations → Environments.',
      );
    });

    it('for a working account comes once, after an hour through renewals that work, never with Composio’s reason, and stops once the list shows it running', async () => {
      const one = await live();
      pause(one);
      await look();
      await look();
      await began(one.wf, 0.9);
      for (let round = 0; round < 3; round++) {
        await renew(one.wf);
        await look();
        await pass();
      }
      expect(subjects()).toEqual([]);
      await began(one.wf, 1.1);
      for (let round = 0; round < 3; round++) {
        await renew(one.wf);
        await look();
        await pass();
      }
      expect(subjects()).toEqual([ABOUT]);
      const [mail] = mailTo(me);
      expect(mail!.text).toContain('Open the workflow. Its Trigger card says what is wrong.');
      expect(`${mail!.text}${mail!.html}`).not.toMatch(/connection_expired|composio/i);

      resume(one);
      await look();
      await pass();
      await later(48 * 3_600_000);
      await pass();
      expect(subjects()).toHaveLength(1);
    });
  });

  it('of 1,000 triggers in one project, only ours is asked about; the clean-up deletes a paused one that is nobody’s, and none that is in use', async () => {
    const one = await live();
    pause(one);
    composio.active.push(
      { id: 'ti_left_over', connected_account_id: one.account, ...PAUSED },
      ...Array.from({ length: 998 }, (_, i) => ({
        id: `ti_foreign_${i}`,
        connected_account_id: `ca_another_install_${i}`,
        ...PAUSED,
      })),
    );
    const before = composio.arrivals.length;
    await look();
    const calls = composio.arrivals.slice(before).map((x) => x.call);
    expect(calls.filter((call) => call.startsWith('GET /api/v3/trigger_instances/active'))).toHaveLength(20);
    expect(calls.filter((call) => call.startsWith('GET /api/v3/connected_accounts/'))).toEqual([
      `GET /api/v3/connected_accounts/${one.account}`,
    ]);
    expect(calls).toHaveLength(21);
    await look();
    await look();
    const deletes = new Set(composio.deletes().map((x) => x.call.split('/').at(-1)));
    expect([...deletes].filter((id) => id === 'ti_left_over' || id === one.instance)).toEqual([
      'ti_left_over',
    ]);
    expect([...deletes].filter((id) => id?.startsWith('ti_foreign'))).toEqual([]);
  });
});
