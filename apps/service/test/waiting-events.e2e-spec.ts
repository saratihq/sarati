import { createHmac, randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { FetchLike, FetchLikeResponse } from '@sarati/actions-sdk';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { EncryptionService } from '../src/common/crypto/encryption.service';
import type { EnvConfig } from '../src/config/env.config';
import { ComposioProvider } from '../src/connections/composio.provider';
import { ConnectionsService } from '../src/connections/connections.service';
import { nameBasedId } from '../src/database/ids';
import { RunsService } from '../src/runs/runs.service';
import { unfinishedDataFull } from '../src/entitlements/run-limits';
import { ComposioTriggerProvider } from '../src/providers/composio-trigger.provider';
import { SDK_WEBHOOK_FETCH, WEBHOOK_SECRET_KEY } from '../src/providers/sdk-webhook.provider';
import type { ActivationHealth } from '../src/triggers/activation-health';
import { ADMISSION_EPOCH_KEY } from '../src/triggers/activation-store';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { TriggerSignalsService } from '../src/triggers/trigger-signals.service';
import { TriggersService } from '../src/triggers/triggers.service';
import { WaitingEventsService } from '../src/triggers/waiting-events.service';
import { insertApiKey } from './support/api-keys';
import { type ComposioFixture, startComposioFixture } from './support/composio-fixture';
import { listComposioTriggers } from './support/composio-trigger-listing';
import { failureEmailFixtures } from './support/failure-emails';
import { ir, irNode } from './support/golden-docs';
import { edgeOn, until } from './support/limits-fixture';
import { listenOnLoopback } from './support/listen';
import { type MailCatcher, startMailCatcher } from './support/mail-catcher';
import { insertPersonalOrgs } from './support/personal-org';
import { setPlatformKey } from './support/platform-keys';
import { rateMinute } from './support/rate-minute';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const MAX_RUNNING = 3;
/** Part of everything an app sends here, so any of it in the log is found. */
const SENT = 'sent-by-the-app';

/** Statuses the registered webhooks' apps answer a set-up with, the first first; 200 once there are none left. */
const setUpAnswers: number[] = [];
const appFetch: FetchLike = (_input, init) => {
  const status = (init?.method ?? 'GET').toUpperCase() === 'PUT' ? (setUpAnswers.shift() ?? 200) : 200;
  const answer: FetchLikeResponse = {
    status,
    headers: { forEach: (cb) => cb('application/json', 'content-type') },
    text: () => Promise.resolve('{}'),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  };
  return Promise.resolve(answer);
};

interface Workspace {
  user: string;
  org: string;
  key: string;
}

/** A live trigger of a workflow whose one step says which event it was started for. */
interface Live {
  at: Workspace;
  wf: string;
  activation: string;
  connection: string;
}

/** Who an app says a connection is signed in as. */
type Who = { subject: 'user' | 'workspace'; id: string | null } | null;

interface Kind {
  app: string;
  type: string;
  /** The trigger's settings, `setting` its one of them. */
  props: (setting: string) => Record<string, unknown>;
  /** What its runs are recorded as started by. */
  source: string;
  /** Where the event's own text is in what a run reads. */
  said: string;
  connect: (at: Workspace) => Promise<string>;
  send: (live: Live, event: string, says?: unknown) => Promise<request.Response>;
  /** The id the run of `event` has, whatever becomes of the trigger once it is stored. */
  runId: (live: Live, event: string) => Promise<string>;
  /** Makes the next set-up at the app fail. */
  refuseOnce: () => void;
  /** What its trigger says of an account that expired, and what mends it: a pasted key is replaced, a sign-in is not. */
  expired: { says: string; fix: 'key' | 'account' };
}

/** What an app sends while its workspace has no room for the run is stored and started once there is (constitution row 23). */
describe('app events waiting for room (e2e, isolated DB, DBOS on)', () => {
  let app: INestApplication;
  let db: Client;
  let composio: ComposioFixture;
  let catcher: MailCatcher;
  let env: EnvConfig;
  let nextMinute = (): void => undefined;
  let accounts = 0;
  const logged: string[] = [];
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const { pass, later, mailTo } = failureEmailFixtures(() => ({ app, db, catcher }));

  const inOrg = ({ org, key }: Workspace, r: request.Test): request.Test =>
    r.set('Authorization', `Bearer ${key}`).set('X-Org-Id', org);
  const check = (): Promise<void> => app.get(TriggersService).checkAppTriggers();
  const stored = async (activation: string, key: string): Promise<string | null> =>
    (
      await db.query<{ value: string }>(
        `SELECT value FROM runtime_activation_store WHERE activation_id = $1 AND key = $2`,
        [activation, key],
      )
    ).rows[0]?.value ?? null;

  const newWorkspace = async (): Promise<Workspace> => {
    const [user, org] = [randomUUID(), randomUUID()];
    await db.query(
      `INSERT INTO users (id, email, name, email_verified, created_at, updated_at) VALUES ($1, $2, 'P', true, now(), now())`,
      [user, `${user}@e2e.local`],
    );
    await insertPersonalOrgs(db, { id: org, userId: user, name: 'P' });
    await setPlatformKey(app, { kind: 'user', userId: user }, 'composio_api_key', 'ck_e2e_fake_key');
    return { user, org, key: await insertApiKey(db, user, org) };
  };

  const KINDS: Record<string, Kind> = {
    'a registered webhook': {
      app: 'typeform',
      type: 'typeform.new_response',
      source: 'webhook',
      props: (setting) => ({ formId: setting }),
      said: 'hidden.says',
      connect: async ({ user, org }) => {
        const { rows } = await db.query<{ id: string }>(
          `INSERT INTO connections (id, user_id, provider, auth_type, credential, created_at, status, org_id)
           VALUES (gen_random_uuid(), $1, 'typeform', 'token', $2, now(), 'active', $3) RETURNING id`,
          [user, app.get(EncryptionService).encryptToken(JSON.stringify({ value: 'tfp_e2e' })), org],
        );
        return rows[0]!.id;
      },
      send: async ({ wf, activation }, event, says = event) => {
        const raw = JSON.stringify({
          event_id: event,
          event_type: 'form_response',
          form_response: { form_id: 'f', token: event, hidden: { says, by: SENT }, answers: [] },
        });
        const secret = (await stored(activation, WEBHOOK_SECRET_KEY))!;
        const signed = createHmac('sha256', secret).update(raw).digest('base64');
        return http()
          .post(`/api/hooks/${wf}/production`)
          .set('Content-Type', 'application/json')
          .set('typeform-signature', `sha256=${signed}`)
          .send(raw);
      },
      runId: async ({ activation }, event) =>
        nameBasedId(activation, (await stored(activation, ADMISSION_EPOCH_KEY))!, event),
      refuseOnce: () => void setUpAnswers.push(400),
      expired: { says: 'Typeform refused the key of the account for production', fix: 'key' },
    },
    'a Composio trigger': {
      app: 'acmecrm',
      type: 'acmecrm.new_deal',
      source: 'trigger',
      props: (setting) => ({ pipeline: setting }),
      said: 'says',
      connect: async ({ user }) => {
        accounts += 1;
        const { id } = await app
          .get(ConnectionsService)
          .createManaged(user, 'acmecrm', `ca_waits_${accounts}`);
        await db.query(`UPDATE connections SET status = 'active' WHERE id = $1`, [id]);
        return id;
      },
      send: async ({ activation }, event, says = event) => {
        const { rows } = await db.query<{ ti: string }>(
          `SELECT composio_trigger_instance_id AS ti FROM runtime_trigger_activations WHERE id = $1`,
          [activation],
        );
        return http()
          .post('/api/hooks/composio')
          .set('webhook-id', event)
          .send({ metadata: { trigger_id: rows[0]!.ti }, data: { says, by: SENT } });
      },
      runId: ({ activation }, event) => Promise.resolve(nameBasedId(activation, event)),
      refuseOnce: () => {
        composio.refusesSetUp = true;
      },
      expired: { says: 'The Acmecrm account for production no longer works', fix: 'account' },
    },
  };

  const docOf = (kind: Kind, setting: string, says = 'got') => ({
    ...ir(
      [
        { ...irNode('on', kind.type, kind.props(setting)), metadata: { trigger: true } },
        irNode('say', 'text.concat', { texts: [says, `{{trigger.${kind.said}}}`], separator: ' ' }),
      ],
      [edgeOn('on', 'say')],
    ),
    name: 'On an event',
  });

  const assign = (at: Workspace, kind: Kind, connection: string): Promise<unknown> =>
    db.query(
      `INSERT INTO environment_connections (environment_id, app, connection_id)
       SELECT id, $2, $3 FROM environments WHERE org_id = $1 AND name = 'production'
       ON CONFLICT (environment_id, app) DO UPDATE SET connection_id = EXCLUDED.connection_id`,
      [at.org, kind.app, connection],
    );
  const signedInAs = (connection: string, who: Who): Promise<unknown> =>
    db.query(`UPDATE connections SET account = $2 WHERE id = $1`, [
      connection,
      who && JSON.stringify({ name: null, email: null, handle: null, ...who }),
    ]);
  const reconcile = (wf: string): Promise<void> =>
    app.get(TriggerReconcilerService).reconcile(wf, { selfHeal: true });

  const deploy = async (at: Workspace, kind: Kind, setting = 'a'): Promise<Live> => {
    const connection = await kind.connect(at);
    await assign(at, kind, connection);
    nextMinute();
    const { body } = await inOrg(
      at,
      http()
        .post('/api/deploy')
        .send({ workflow_json: docOf(kind, setting) }),
    ).expect(201);
    const wf = body.workflow_id as string;
    await reconcile(wf);
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM runtime_trigger_activations WHERE workflow_id = $1`,
      [wf],
    );
    const live = { at, wf, activation: rows[0]!.id, connection };
    expect(await healthOf(live)).toMatchObject({ listening: true, last_error: null, trouble: null });
    return live;
  };
  const publish = async ({ at, wf }: Live, doc: Record<string, unknown>): Promise<void> => {
    nextMinute();
    const { body } = await inOrg(at, http().get(`/api/workflows/${wf}/versions`)).expect(200);
    const head = (body.versions as Array<{ id: string; version_number: number }>).reduce((a, b) =>
      b.version_number > a.version_number ? b : a,
    );
    await inOrg(
      at,
      http()
        .post(`/api/workflows/${wf}/commit`)
        .send({ workflow_ir: doc, commit_message: 'next', base_version_id: head.id }),
    ).expect(201);
    await inOrg(at, http().post(`/api/workflows/${wf}/publish`).send({})).expect(201);
    await reconcile(wf);
  };

  const healthOf = async ({ wf }: Pick<Live, 'wf'>): Promise<ActivationHealth> =>
    (await app.get(TriggerSignalsService).healthOf([wf])).get(wf)![0]!;
  const waitingOf = async ({ activation }: Live): Promise<string[]> =>
    (
      await db.query<{ run_id: string }>(
        `SELECT run_id FROM trigger_waiting_events WHERE activation_id = $1 ORDER BY seq`,
        [activation],
      )
    ).rows.map((row) => row.run_id);

  interface Ran {
    run_id: string;
    source: string;
    user_id: string;
    status: string;
    error: string | null;
    environment: string;
    said: string | null;
  }
  /** The workflow's runs, the first started first, and what the step of each said. */
  const ran = async ({ wf }: Pick<Live, 'wf'>): Promise<Ran[]> =>
    (
      await db.query<Ran>(
        `SELECT r.run_id, r.source, r.user_id, r.status, r.error, r.environment,
                (SELECT s.output #>> '{}' FROM runtime_run_steps s WHERE s.run_id = r.id AND s.node_id = 'say') AS said
           FROM runtime_runs r WHERE r.workflow_id = $1 ORDER BY r.started_at, r.id`,
        [wf],
      )
    ).rows;
  /** What the workflow's runs said, once there are `count` and each has ended. */
  const said = async (live: Pick<Live, 'wf'>, count: number): Promise<Array<string | null>> => {
    let runs: Ran[] = [];
    await until(
      async () => {
        runs = await ran(live);
        return runs.length >= count && runs.every((run) => run.status === 'completed');
      },
      `${count} completed runs`,
      400,
    ).catch((err: Error) => {
      throw new Error(`${err.message}: ${JSON.stringify(runs)}`);
    });
    return runs.map((run) => run.said);
  };

  /** Fills the workspace: runs nothing runs hold all its places. */
  const fill = async ({ org, user }: Workspace, places = MAX_RUNNING): Promise<void> => {
    for (let i = 0; i < places; i++)
      await db.query(
        `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, status, started_at, org_id) VALUES ($1, $1, $2, 'p', 'running', now(), $3)`,
        [`slot-${randomUUID()}`, user, org],
      );
  };
  const empty = ({ org }: Workspace): Promise<unknown> =>
    db.query(`DELETE FROM runtime_runs WHERE id LIKE 'slot-%' AND org_id = $1`, [org]);

  /** A live trigger in a full workspace, for which `events` wait. */
  const withWaiting = async (kind: Kind, ...events: string[]): Promise<Live> => {
    const live = await deploy(await newWorkspace(), kind);
    await fill(live.at);
    for (const event of events) {
      const res = await kind.send(live, `${event}-${live.activation}`, event);
      expect({ status: res.status, body: res.body as unknown }).toMatchObject({
        status: 202,
        body: { status: 'accepted', fired: 0, waiting: 1 },
      });
    }
    expect(await waitingOf(live)).toHaveLength(events.length);
    return live;
  };
  /** As if the events of `live` had come `hours` ago. */
  const cameAgo = (live: Live, hours: number): Promise<unknown> =>
    db.query(
      `UPDATE trigger_waiting_events SET received_at = received_at - make_interval(secs => $2),
              starting_at = starting_at - make_interval(secs => $2) WHERE activation_id = $1`,
      [live.activation, hours * 3600],
    );

  beforeAll(async () => {
    composio = await startComposioFixture();
    catcher = await startMailCatcher();
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    Object.assign(process.env, {
      DATABASE_URL: url,
      PGBOSS_ENABLED: 'false',
      DBOS_ENABLED: 'true',
      THROTTLE_LIMIT: '10000',
      MOCK_AUTH: 'false',
      WORKSPACE_MAX_RUNNING_RUNS: String(MAX_RUNNING),
      COMPOSIO_BASE_URL: composio.origin,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(catcher.port),
      EMAIL_FROM: 'Sarati <no-reply@e2e.local>',
    });
    delete process.env.DBOS_SYSTEM_DATABASE_URL;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SDK_WEBHOOK_FETCH)
      .useValue(appFetch)
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    const log = (...said: unknown[]): void => void logged.push(said.map(String).join(' '));
    app.useLogger({ log, error: log, warn: log, debug: log, verbose: log });
    await app.init();
    await listenOnLoopback(app);
    listComposioTriggers(app.get(ComposioProvider), 'acmecrm.new_deal');
    jest.spyOn(app.get(ComposioTriggerProvider), 'verifyWebhook').mockResolvedValue({ ok: true });
    nextMinute = rateMinute(app);
    env = app.get<ConfigService<{ env: EnvConfig }, true>>(ConfigService).get('env', { infer: true });
    // On, so events wait; the suite makes each check itself.
    env.pgBossEnabled = true;
  }, 90_000);

  afterEach(async () => {
    composio.refusesSetUp = false;
    setUpAnswers.length = 0;
    env.pgBossEnabled = true;
    await db.query(`DELETE FROM runtime_trigger_activations`);
    await db.query(`DELETE FROM workflow_env_pointers`);
    await db.query(`DELETE FROM runtime_runs WHERE id LIKE 'slot-%'`);
  });

  afterAll(async () => {
    env.pgBossEnabled = false;
    await app.close();
    await db.end();
    await composio.close();
    await catcher.close();
    for (const name of [
      'COMPOSIO_BASE_URL',
      'SMTP_HOST',
      'SMTP_PORT',
      'EMAIL_FROM',
      'WORKSPACE_MAX_RUNNING_RUNS',
    ])
      delete process.env[name];
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.DBOS_ENABLED = 'false';
    // Every case above ran by now, the failing ones too.
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.filter((line) => line.includes(SENT))).toEqual([]);
  }, 60_000);

  describe.each(Object.entries(KINDS))('%s', (_, kind) => {
    it('its event is taken in a full workspace, said to wait, and started once there is room, under the id it was stored as', async () => {
      const live = await withWaiting(kind, 'one');
      const id = await kind.runId(live, `one-${live.activation}`);
      expect(await waitingOf(live)).toEqual([id]);
      expect(await ran(live)).toEqual([]);
      const health = await healthOf(live);
      expect(health).toMatchObject({
        status: 'at_run_limit',
        waiting_events: { count: 1, since: expect.any(String) as string },
        turned_away: null,
        thrown_away: null,
      });
      expect(health.last_error).toContain(`already has ${MAX_RUNNING} runs running`);
      expect(health.trouble).toMatchObject({ kind: 'waiting', fix: null, lasting: false });

      await empty(live.at);
      await check();
      expect(await said(live, 1)).toEqual(['got one']);
      expect((await ran(live))[0]).toMatchObject({ run_id: id, environment: 'production' });
      expect(await waitingOf(live)).toEqual([]);
      expect(await healthOf(live)).toMatchObject({
        last_error: null,
        trouble: null,
        waiting_events: null,
      });
      await check();
      expect(await ran(live)).toHaveLength(1);
    });

    it('its event sent again, while it waits or once it ran, starts nothing more', async () => {
      const live = await withWaiting(kind, 'one');
      const again = () => kind.send(live, `one-${live.activation}`, 'one');
      expect((await again()).status).toBe(202);
      expect(await waitingOf(live)).toHaveLength(1);
      await empty(live.at);
      await check();
      await said(live, 1);
      expect((await again()).body).toMatchObject({ status: 'accepted', fired: 0 });
      expect(await waitingOf(live)).toEqual([]);
      expect(await ran(live)).toHaveLength(1);
    });

    it('its events start in the order they came, one that finds room only behind those that wait', async () => {
      const live = await withWaiting(kind, 'one', 'two');
      await empty(live.at);
      const third = await kind.send(live, `three-${live.activation}`, 'three');
      expect(third.body).toMatchObject({ fired: 0, waiting: 1 });
      expect(await healthOf(live)).toMatchObject({ waiting_events: { count: 3 } });
      for (let round = 0; round < 3; round++) {
        await check();
        await said(live, 1);
      }
      expect(await said(live, 3)).toEqual(['got one', 'got two', 'got three']);
      const fourth = await kind.send(live, `four-${live.activation}`, 'four');
      expect(fourth.body).toMatchObject({ fired: 1 });
      expect(fourth.body).not.toHaveProperty('waiting');
      expect(await said(live, 4)).toHaveLength(4);
    });

    it('still waits after two checks and a renewal in a full workspace, said to since it began, and then starts', async () => {
      const live = await withWaiting(kind, 'one');
      const before = await healthOf(live);
      for (let round = 0; round < 2; round++) {
        await check();
        await reconcile(live.wf);
      }
      expect(await waitingOf(live)).toHaveLength(1);
      const after = await healthOf(live);
      expect(after).toMatchObject({
        status: 'at_run_limit',
        waiting_events: before.waiting_events,
        trouble: before.trouble,
      });
      await empty(live.at);
      await check();
      expect(await said(live, 1)).toEqual(['got one']);
    });

    it('a stop between its start and its delete runs it once', async () => {
      const live = await withWaiting(kind, 'one');
      await empty(live.at);
      const stopped = jest
        .spyOn(app.get(WaitingEventsService), 'remove')
        .mockRejectedValueOnce(new Error('stopped'));
      await check();
      stopped.mockRestore();
      expect(await said(live, 1)).toEqual(['got one']);
      expect(await waitingOf(live)).toHaveLength(1);
      const { rows } = await db.query<{ starting_as: string }>(
        `SELECT starting_as FROM trigger_waiting_events WHERE activation_id = $1 AND starting_at IS NOT NULL`,
        [live.activation],
      );
      expect(rows).toEqual([{ starting_as: (await ran(live))[0]!.user_id }]);
      await check();
      expect(await waitingOf(live)).toEqual([]);
      await check();
      expect(await ran(live)).toHaveLength(1);
      expect(await healthOf(live)).toMatchObject({ last_error: null, trouble: null, waiting_events: null });
    });

    describe('while its event waits', () => {
      const startsAs = async (live: Live, text: string): Promise<Ran> => {
        await empty(live.at);
        await check();
        expect(await said(live, 1)).toEqual([text]);
        expect(await waitingOf(live)).toEqual([]);
        expect((await healthOf(live)).thrown_away).toBeNull();
        return (await ran(live))[0]!;
      };
      const thrownAway = async (live: Live, count = 1): Promise<void> => {
        expect(await waitingOf(live)).toEqual([]);
        expect(await healthOf(live)).toMatchObject({
          waiting_events: null,
          thrown_away: { count, at: expect.any(String) as string },
        });
        await empty(live.at);
        await check();
        expect(await ran(live)).toEqual([]);
      };

      it('another version with the same trigger is published: it runs that one', async () => {
        const live = await withWaiting(kind, 'one');
        await publish(live, docOf(kind, 'a', 'the new one got'));
        await startsAs(live, 'the new one got one');
      });

      it('the live version doesn’t compile: it waits until one does', async () => {
        const live = await withWaiting(kind, 'one');
        const loop = edgeOn('say', 'say');
        const edges = (op: string): Promise<unknown> =>
          db.query(
            `UPDATE workflow_versions SET workflow_ir = jsonb_set(workflow_ir::jsonb, '{edges}', ${op})::json WHERE workflow_id = $1`,
            [live.wf],
          );
        await edges(`(workflow_ir::jsonb -> 'edges') || '${JSON.stringify([loop])}'::jsonb`);
        await empty(live.at);
        await check();
        await check();
        expect(await waitingOf(live)).toHaveLength(1);
        expect(await ran(live)).toEqual([]);
        expect((await healthOf(live)).last_error).toMatch(/cycle/);
        expect(await healthOf(live)).toMatchObject({
          trouble: { kind: 'failing', fix: 'version' },
          waiting_events: { count: 1 },
        });
        await edges(`'${JSON.stringify([edgeOn('on', 'say')])}'::jsonb`);
        await startsAs(live, 'got one');
        expect(await healthOf(live)).toMatchObject({ last_error: null, trouble: null });
      });

      it('a variable it reads has no value any more: it is used up as a failed run that names it', async () => {
        const live = await deploy(await newWorkspace(), kind);
        const { rows } = await db.query<{ id: string }>(
          `SELECT id FROM environments WHERE org_id = $1 AND name = 'production'`,
          [live.at.org],
        );
        await inOrg(
          live.at,
          http()
            .post('/api/variables')
            .send({ name: 'greeting', type: 'text', values: { [rows[0]!.id]: 'hello' } }),
        ).expect(201);
        await publish(live, docOf(kind, 'a', '{{$vars.greeting}}'));
        await fill(live.at);
        await kind.send(live, `one-${live.activation}`, 'one');
        expect(await waitingOf(live)).toHaveLength(1);
        await db.query(`DELETE FROM workspace_var_values`);
        await empty(live.at);
        await check();
        expect(await waitingOf(live)).toEqual([]);
        const [run] = await ran(live);
        expect(run).toMatchObject({
          status: 'error',
          error: expect.stringContaining('production has no value for the variable "greeting"') as string,
        });
      });

      it('its environment gets another name: it runs under that one', async () => {
        const live = await withWaiting(kind, 'one');
        await db.query(`UPDATE environments SET name = 'shop' WHERE org_id = $1 AND name = 'production'`, [
          live.at.org,
        ]);
        await reconcile(live.wf);
        expect(await startsAs(live, 'got one')).toMatchObject({ environment: 'shop' });
      });

      it('this Sarati gets another address: it still starts', async () => {
        const live = await withWaiting(kind, 'one');
        const { publicBaseUrl } = env;
        env.publicBaseUrl = 'https://elsewhere.example.com';
        try {
          await reconcile(live.wf);
        } finally {
          env.publicBaseUrl = publicBaseUrl;
        }
        await startsAs(live, 'got one');
      });

      it('the same account is connected anew: it starts, and goes with that connection from now on', async () => {
        const live = await deploy(await newWorkspace(), kind);
        await signedInAs(live.connection, { subject: 'user', id: 'u1' });
        await fill(live.at);
        await kind.send(live, `one-${live.activation}`, 'one');
        // As a stop leaves it between an earlier change it stayed through and the set-up that change asked for.
        await db.query(`UPDATE trigger_waiting_events SET epoch = NULL WHERE activation_id = $1`, [
          live.activation,
        ]);
        const again = await kind.connect(live.at);
        await signedInAs(again, { subject: 'user', id: 'u1' });
        await assign(live.at, kind, again);
        await reconcile(live.wf);
        await db.query(`DELETE FROM connections WHERE id = $1`, [live.connection]);
        expect(await waitingOf(live)).toHaveLength(1);
        await startsAs(live, 'got one');
      });

      it.each<[string, Who, Who]>([
        ['another account', { subject: 'user', id: 'u1' }, { subject: 'user', id: 'u2' }],
        [
          'an account whose app names only the workspace',
          { subject: 'workspace', id: 'T1' },
          { subject: 'workspace', id: 'T1' },
        ],
        ['an account whose app gives it no id', { subject: 'user', id: null }, { subject: 'user', id: null }],
        ['an account its app says nothing of', null, null],
      ])('%s takes its place: it is thrown away, which the trigger says', async (_name, before, after) => {
        const live = await deploy(await newWorkspace(), kind);
        await signedInAs(live.connection, before);
        await fill(live.at);
        for (const event of ['one', 'two']) await kind.send(live, `${event}-${live.activation}`, event);
        const other = await kind.connect(live.at);
        await signedInAs(other, after);
        await assign(live.at, kind, other);
        await reconcile(live.wf);
        await thrownAway(live, 2);
      });

      it('its settings change: it is thrown away, and one that comes after runs', async () => {
        const live = await withWaiting(kind, 'one');
        await app.get(WaitingEventsService).noteTurnedAway(live.activation);
        await publish(live, docOf(kind, 'b'));
        await thrownAway(live);
        expect((await healthOf(live)).turned_away).toBeNull();
        expect((await kind.send(live, `two-${live.activation}`, 'two')).body).toMatchObject({ fired: 1 });
        expect(await said(live, 1)).toEqual(['got two']);
      });

      it('its account expires: it starts all the same', async () => {
        const live = await withWaiting(kind, 'one');
        await db.query(`UPDATE connections SET status = 'expired' WHERE id = $1`, [live.connection]);
        await reconcile(live.wf);
        expect(await healthOf(live)).toMatchObject({
          held_back_by_slot: true,
          waiting_events: { count: 1 },
        });
        await startsAs(live, 'got one');
        expect(await healthOf(live)).toMatchObject({ held_back_by_slot: true });
      });

      describe('its workflow is switched off', () => {
        const turn = (live: Live, on: boolean): request.Test =>
          inOrg(live.at, http().put(`/api/workflows/${live.wf}/switch`).send({ on })).expect(200);
        // What its app still has to be told takes a while: its rows stand until then.
        const offWithItsRows = async (live: Live): Promise<void> => {
          const held = jest.spyOn(app.get(TriggerReconcilerService), 'reconcile').mockResolvedValue();
          await turn(live, false);
          const late = await kind.send(live, `late-${live.activation}`, 'late');
          expect(late.body).not.toMatchObject({ fired: 1 });
          expect(late.body).not.toMatchObject({ waiting: 1 });
          expect(await waitingOf(live)).toEqual([]);
          held.mockRestore();
        };
        const onAgain = async (live: Live): Promise<Live> => {
          const { body } = await turn(live, true);
          expect(body.triggers).toEqual([expect.objectContaining({ listening: true, trouble: null })]);
          const { rows } = await db.query<{ id: string }>(
            `SELECT id FROM runtime_trigger_activations WHERE workflow_id = $1`,
            [live.wf],
          );
          expect(rows).toHaveLength(1);
          return { ...live, activation: rows[0]!.id };
        };

        it('they are counted before, thrown away with it and never a failed run, and on again only what comes after runs', async () => {
          const live = await withWaiting(kind, 'one', 'two');
          const effects = await inOrg(live.at, http().get(`/api/workflows/${live.wf}/switch`)).expect(200);
          expect(effects.body).toEqual({ runs_under_way: 0, waiting_events: 2, callers: [] });
          await offWithItsRows(live);
          await empty(live.at);
          await check();
          await reconcile(live.wf);
          await app.get(TriggersService).reapOrphanedComposioSubscriptions();
          expect(await ran(live)).toEqual([]);

          nextMinute();
          const again = await onAgain(live);
          await app.get(TriggersService).reapOrphanedComposioSubscriptions();
          expect((await kind.send(again, `three-${again.activation}`, 'three')).body).toMatchObject({
            fired: 1,
          });
          expect(await said(live, 1)).toEqual(['got three']);
        });

        it('one its expired account holds starts nothing either', async () => {
          const live = await deploy(await newWorkspace(), kind);
          await db.query(`UPDATE connections SET status = 'expired' WHERE id = $1`, [live.connection]);
          await reconcile(live.wf);
          expect(await healthOf(live)).toMatchObject({ held_back_by_slot: true });
          expect((await kind.send(live, `one-${live.activation}`, 'one')).body).toMatchObject({ fired: 1 });
          expect(await said(live, 1)).toEqual(['got one']);
          await offWithItsRows(live);
          await check();
          expect(await said(live, 1)).toEqual(['got one']);
        });

        it('on again before its app was told, one its expired account held says that it starts none until that works', async () => {
          const live = await deploy(await newWorkspace(), kind);
          await db.query(`UPDATE connections SET status = 'expired' WHERE id = $1`, [live.connection]);
          await reconcile(live.wf);
          await offWithItsRows(live);
          const { body } = await turn(live, true);
          expect(body.triggers).toEqual([
            expect.objectContaining({
              listening: false,
              held_back_by_slot: true,
              trouble: expect.objectContaining({ kind: 'not_listening', fix: kind.expired.fix }) as unknown,
              last_error: expect.stringContaining(
                `${kind.expired.says}, so this trigger starts no runs`,
              ) as string,
            }),
          ]);

          await db.query(`UPDATE connections SET status = 'active' WHERE id = $1`, [live.connection]);
          await reconcile(live.wf);
          expect(await healthOf(live)).toMatchObject({ listening: true, trouble: null });
          expect((await kind.send(live, `one-${live.activation}`, 'one')).body).toMatchObject({ fired: 1 });
          expect(await said(live, 1)).toEqual(['got one']);
        });
      });

      it.each<[string, (live: Live) => Promise<unknown>]>([
        [
          'its workflow is deleted',
          ({ at, wf }) => inOrg(at, http().delete(`/api/workflows/${wf}`)).expect(200),
        ],
        [
          'its connection is deleted',
          ({ connection }) => db.query(`DELETE FROM connections WHERE id = $1`, [connection]),
        ],
        [
          'its trigger is taken out',
          (live) =>
            publish(live, {
              ...ir([irNode('say', 'text.concat', { texts: ['x'], separator: '' })], []),
              name: 'No trigger',
            }),
        ],
      ])('%s: it goes too', async (_name, change) => {
        const live = await withWaiting(kind, 'one');
        await change(live);
        expect(await waitingOf(live)).toEqual([]);
        await empty(live.at);
        await check();
        expect(await ran(live)).toEqual([]);
      });

      it('setting it up again with the same account fails at first: it waits for the one that works', async () => {
        const live = await deploy(await newWorkspace(), kind);
        await signedInAs(live.connection, { subject: 'user', id: 'u1' });
        await fill(live.at);
        await kind.send(live, `one-${live.activation}`, 'one');
        const again = await kind.connect(live.at);
        await signedInAs(again, { subject: 'user', id: 'u1' });
        await assign(live.at, kind, again);
        kind.refuseOnce();
        await reconcile(live.wf);
        expect((await healthOf(live)).last_error).not.toBeNull();
        expect(await waitingOf(live)).toHaveLength(1);
        await empty(live.at);
        await check();
        expect(await waitingOf(live)).toHaveLength(1);
        expect(await ran(live)).toEqual([]);
        composio.refusesSetUp = false;
        await reconcile(live.wf);
        await startsAs(live, 'got one');
      });

      it('its trigger isn’t the live version’s any more, or not yet: it waits until it is', async () => {
        const live = await withWaiting(kind, 'one');
        const node = (from: string, to: string): Promise<unknown> =>
          db.query(
            `UPDATE workflow_versions SET workflow_ir = replace(workflow_ir::text, $2, $3)::json WHERE workflow_id = $1`,
            [live.wf, from, to],
          );
        await node('"a"', '"b"');
        await empty(live.at);
        await check();
        expect(await waitingOf(live)).toHaveLength(1);
        expect(await ran(live)).toEqual([]);
        await node('"b"', '"a"');
        await startsAs(live, 'got one');
      });

      it('a change of its trigger under way is waited for before another is stored', async () => {
        const live = await withWaiting(kind, 'one');
        const changing = new Client({ connectionString: process.env.DATABASE_URL });
        await changing.connect();
        try {
          await changing.query('BEGIN');
          await changing.query(
            `UPDATE runtime_trigger_activations SET paused = true, updated_at = now() WHERE id = $1`,
            [live.activation],
          );
          const answer = kind.send(live, `two-${live.activation}`, 'two');
          await until(
            async () =>
              (
                await db.query(
                  `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
                )
              ).rowCount! > 0,
            'the event wait for the change',
            200,
          );
          await changing.query('COMMIT');
          expect((await answer).status).toBe(429);
        } finally {
          await changing.end();
        }
        expect(await waitingOf(live)).toHaveLength(1);
      });

      it('its trigger changes just as an event is to be stored: the app is told to send that one again', async () => {
        const live = await withWaiting(kind, 'one');
        const waits = app.get(WaitingEventsService);
        const store = waits.store.bind(waits);
        const changed = jest.spyOn(waits, 'store').mockImplementationOnce(async (...args) => {
          await publish(live, docOf(kind, 'b'));
          return store(...args);
        });
        const refused = await kind.send(live, `two-${live.activation}`, 'two');
        changed.mockRestore();
        expect(refused.status).toBe(429);
        expect(refused.headers['retry-after']).toBe('10');
        expect((await healthOf(live)).turned_away).not.toBeNull();
        await thrownAway(live);
      });

      it('its trigger changes just as the first event finds no room: that one is told of as turned away too', async () => {
        const live = await deploy(await newWorkspace(), kind);
        await fill(live.at);
        const waits = app.get(WaitingEventsService);
        const store = waits.store.bind(waits);
        const changed = jest.spyOn(waits, 'store').mockImplementationOnce(async (...args) => {
          await publish(live, docOf(kind, 'b'));
          return store(...args);
        });
        const refused = await kind.send(live, `one-${live.activation}`, 'one');
        changed.mockRestore();
        expect(refused.status).toBe(429);
        expect(await waitingOf(live)).toEqual([]);
        expect((await healthOf(live)).turned_away).not.toBeNull();
      });

      it('one of its events ran before a stop kept it from being deleted, and its settings change: only the others count as thrown away', async () => {
        const live = await withWaiting(kind, 'one', 'two');
        await empty(live.at);
        const stopped = jest
          .spyOn(app.get(WaitingEventsService), 'remove')
          .mockRejectedValueOnce(new Error('stopped'));
        await check();
        stopped.mockRestore();
        expect(await said(live, 1)).toEqual(['got one']);
        expect(await waitingOf(live)).toHaveLength(2);
        await publish(live, docOf(kind, 'b'));
        expect(await waitingOf(live)).toEqual([]);
        expect(await healthOf(live)).toMatchObject({ thrown_away: { count: 1 } });
        await empty(live.at);
        await check();
        expect(await ran(live)).toHaveLength(1);
      });

      it('an earlier release sets it up anew: it is thrown away, since that one may have changed it', async () => {
        const live = await withWaiting(kind, 'one');
        await db.query(
          `UPDATE runtime_activation_store SET value = '"another"' WHERE activation_id = $1 AND key = $2`,
          [live.activation, ADMISSION_EPOCH_KEY],
        );
        await empty(live.at);
        await check();
        await thrownAway(live);
      });
    });

    it('one that holds a NUL and half an emoji waits and runs as one that found room does', async () => {
      const odd = 'a\u0000b\ud83dc';
      const roomy = await deploy(await newWorkspace(), kind);
      expect((await kind.send(roomy, `odd-${roomy.activation}`, odd)).status).toBe(202);
      const [direct] = await said(roomy, 1);
      const live = await deploy(await newWorkspace(), kind);
      await fill(live.at);
      expect((await kind.send(live, `odd-${live.activation}`, odd)).body).toMatchObject({ waiting: 1 });
      await empty(live.at);
      await check();
      expect(await said(live, 1)).toEqual([direct]);
      expect(direct).toMatch(/^got a.*b.*c$/s);
    });

    it('one no run can hold never waits: it is refused for now in a full workspace, and recorded as refused where there is room, whatever waits', async () => {
      const live = await withWaiting(kind);
      const deep = JSON.parse(`${'{"in":'.repeat(300)}1${'}'.repeat(300)}`) as unknown;
      const send = () => kind.send(live, `deep-${live.activation}`, deep);
      const alone = await send();
      expect(alone.status).toBe(429);
      expect(alone.body).toMatchObject({ code: 'workspace_run_limit' });
      await kind.send(live, `one-${live.activation}`, 'one');
      expect((await send()).status).toBe(429);
      expect(await waitingOf(live)).toHaveLength(1);
      expect(await ran(live)).toEqual([]);
      await empty(live.at);
      expect((await send()).status).toBe(202);
      expect(await waitingOf(live)).toHaveLength(1);
      expect(await ran(live)).toEqual([
        expect.objectContaining({
          status: 'error',
          error: expect.stringContaining('nested too deeply') as string,
        }),
      ]);
    });

    it('one that couldn’t be given up in time is not started late', async () => {
      const live = await withWaiting(kind, 'one');
      await cameAgo(live, 25);
      await empty(live.at);
      const failed = jest
        .spyOn(app.get(RunsService), 'recordGivenUp')
        .mockRejectedValueOnce(new Error('not now'));
      await check();
      failed.mockRestore();
      expect(await waitingOf(live)).toHaveLength(1);
      expect(await ran(live)).toEqual([]);
      await check();
      expect(await waitingOf(live)).toEqual([]);
      expect(await ran(live)).toEqual([expect.objectContaining({ status: 'error' })]);
      expect(await healthOf(live)).toMatchObject({ last_error: null, trouble: null, waiting_events: null });
    });

    it('past 100 for one trigger the app is told to send it again later, which the trigger says, and another trigger there still has room', async () => {
      const live = await withWaiting(kind, 'one');
      const other = await deploy(live.at, kind, 'other');
      await db.query(
        `INSERT INTO trigger_waiting_events (run_id, activation_id, connection_id, epoch, event, bytes)
         SELECT gen_random_uuid(), activation_id, connection_id, epoch, event, bytes FROM trigger_waiting_events, generate_series(1, 98)`,
      );
      expect((await kind.send(live, `last-${live.activation}`, 'last')).body).toMatchObject({ waiting: 1 });
      expect((await healthOf(live)).turned_away).toBeNull();
      const refused = await kind.send(live, `more-${live.activation}`, 'more');
      expect(refused.status).toBe(429);
      expect(refused.headers['retry-after']).toBe('60');
      expect(refused.body).toMatchObject({ detail: expect.stringContaining('100 already wait') as string });
      expect(await waitingOf(live)).toHaveLength(100);
      const { turned_away: noted } = await healthOf(live);
      expect(noted).toMatchObject({ since: noted!.last });
      await kind.send(live, `more-${live.activation}`, 'more');
      expect((await healthOf(live)).turned_away).toMatchObject({ since: noted!.since });
      expect((await kind.send(other, `one-${other.activation}`, 'one')).body).toMatchObject({ waiting: 1 });
    });

    it('past 20 MB for one workspace the app is told to send it again later, and another workspace still has room', async () => {
      const live = await withWaiting(kind, 'one');
      await db.query(`UPDATE trigger_waiting_events SET bytes = $1`, [20 * 1024 * 1024 - 10]);
      const refused = await kind.send(live, `more-${live.activation}`, 'more');
      expect(refused.status).toBe(429);
      expect(refused.body).toMatchObject({ detail: expect.stringContaining('20 MB') as string });
      expect((await healthOf(live)).turned_away).not.toBeNull();
      await withWaiting(kind, 'one');
    });

    it('one nobody made room for in a day is a failed run that says so, and counts and is emailed as one', async () => {
      const live = await withWaiting(kind, 'old', 'new');
      await db.query(
        `UPDATE trigger_waiting_events SET received_at = '2026-12-01T10:15:00Z' WHERE run_id = $1`,
        [(await waitingOf(live))[0]],
      );
      await check();
      expect(await waitingOf(live)).toHaveLength(1);
      const [run] = await ran(live);
      expect(run).toMatchObject({
        run_id: await kind.runId(live, `old-${live.activation}`),
        source: kind.source,
        status: 'error',
        error: "This event couldn't start for 24 hours. It came on 2026-12-01 10:15 UTC.",
        said: null,
      });
      await check();
      expect(await ran(live)).toHaveLength(1);

      catcher.messages.length = 0;
      await db.query(
        `UPDATE runtime_runs SET finished_at = finished_at - interval '11 minutes' WHERE run_id = $1`,
        [run!.run_id],
      );
      await later(1);
      await pass();
      const failed = await db.query(`SELECT 1 FROM failure_alerts WHERE workflow_id = $1`, [live.wf]);
      expect(failed.rowCount).toBeGreaterThan(0);
      expect(mailTo({ email: `${live.at.user}@e2e.local` }).map((mail) => mail.subject)).toEqual([
        expect.stringContaining('On an event'),
      ]);
    });

    it('one started before it had waited its longest, and not seen to end, is not given up as well', async () => {
      const live = await withWaiting(kind, 'one');
      await empty(live.at);
      const stopped = jest
        .spyOn(app.get(WaitingEventsService), 'remove')
        .mockRejectedValueOnce(new Error('stopped'));
      await check();
      stopped.mockRestore();
      await said(live, 1);
      await cameAgo(live, 25);
      await check();
      expect(await waitingOf(live)).toEqual([]);
      expect(await said(live, 1)).toEqual(['got one']);
    });

    it('where nothing checks for events that wait, the app is told to send it again later, as before', async () => {
      env.pgBossEnabled = false;
      const live = await deploy(await newWorkspace(), kind);
      await fill(live.at);
      const refused = await kind.send(live, `one-${live.activation}`, 'one');
      expect(refused.status).toBe(429);
      expect(refused.body).toMatchObject({ code: 'workspace_run_limit' });
      expect(await waitingOf(live)).toEqual([]);
      await empty(live.at);
      expect((await kind.send(live, `one-${live.activation}`, 'one')).body).toMatchObject({ fired: 1 });
      expect(await said(live, 1)).toEqual(['got one']);
    });
  });

  it('a full workspace keeps no other from starting what waits there', async () => {
    const [webhook, subscription] = Object.values(KINDS) as [Kind, Kind];
    const full = await withWaiting(webhook, 'one');
    const roomy = await withWaiting(subscription, 'one');
    await empty(roomy.at);
    await check();
    expect(await said(roomy, 1)).toEqual(['got one']);
    expect(await waitingOf(full)).toHaveLength(1);
  });

  it('a check goes on with what comes while it starts others, for ten seconds, and leaves the rest to the next', async () => {
    const kind = KINDS['a Composio trigger']!;
    const waits = app.get(WaitingEventsService);
    const remove = waits.remove.bind(waits);
    let [came, clock] = [0, 0];
    const time = jest.spyOn(performance, 'now').mockImplementation(() => clock);
    const removed = jest.spyOn(waits, 'remove');
    /** One check, during which each start brings another event, `most` in all, and the clock goes on by `ms`. */
    const checkWhileMoreCome = async (live: Live, most: number, ms: number): Promise<void> => {
      came = 0;
      let started = (await ran(live)).length;
      removed.mockImplementation(async (runId) => {
        await said(live, (started += 1));
        if (came < most) await kind.send(live, `more-${started}-${live.activation}`, `more ${(came += 1)}`);
        clock += ms;
        await remove(runId);
      });
      await check();
    };
    try {
      const live = await withWaiting(kind, 'one', 'two');
      await empty(live.at);
      await checkWhileMoreCome(live, 3, 1_000);
      expect(await said(live, 5)).toEqual(['got one', 'got two', 'got more 1', 'got more 2', 'got more 3']);
      expect(await waitingOf(live)).toEqual([]);

      const busy = await withWaiting(kind, 'one', 'two');
      await empty(busy.at);
      await checkWhileMoreCome(busy, 99, 10_000);
      expect(await said(busy, 2)).toEqual(['got one', 'got two']);
      expect(await waitingOf(busy)).toHaveLength(2);
    } finally {
      time.mockRestore();
      removed.mockRestore();
    }
  });

  it('an event for triggers of two workspaces runs in the one with room and waits in the other, and sent again does neither', async () => {
    const kind = KINDS['a Composio trigger']!;
    const full = await withWaiting(kind);
    const roomy = await newWorkspace();
    const connect = jest.spyOn(kind, 'connect').mockImplementationOnce(async ({ user }) => {
      const { id } = await app.get(ConnectionsService).createManaged(user, 'acmecrm', `ca_waits_${accounts}`);
      await db.query(`UPDATE connections SET status = 'active' WHERE id = $1`, [id]);
      return id;
    });
    const other = await deploy(roomy, kind);
    connect.mockRestore();
    expect((await kind.send(full, 'shared', 'one')).body).toEqual({
      status: 'accepted',
      fired: 1,
      waiting: 1,
    });
    expect((await kind.send(full, 'shared', 'one')).body).toMatchObject({ fired: 0, duplicate: true });
    expect(await said(other, 1)).toEqual(['got one']);
    await empty(full.at);
    await check();
    expect(await said(full, 1)).toEqual(['got one']);
    expect(await ran(other)).toHaveLength(1);
  });

  it.each([
    ['its workspace', 'workspace', 1],
    ['this Sarati', 'instance', 0],
  ] as const)('one with more data than %s has room for', async (_name, whose, started) => {
    const [webhook, subscription] = Object.values(KINDS) as [Kind, Kind];
    const big = await withWaiting(webhook, 'one', 'two');
    const small = await deploy(big.at, subscription);
    await subscription.send(small, `one-${small.activation}`, 'one');
    const { since } = (await healthOf(big)).trouble!;
    await empty(big.at);
    const full = unfinishedDataFull(whose, 1000);
    const runs = app.get(RunsService);
    const admit = runs.admit.bind(runs);
    const refused = jest
      .spyOn(runs, 'admit')
      .mockImplementation((plan, opts) =>
        opts.workflowId === big.wf ? Promise.reject(full) : admit(plan, opts),
      );
    await check();
    const asked = refused.mock.calls.filter(([, opts]) => opts.workflowId === big.wf);
    refused.mockRestore();
    expect(asked).toHaveLength(1);
    // Its own trigger's others wait behind it; another trigger there starts, unless the whole server is full.
    expect(await said(small, started)).toHaveLength(started);
    expect(await waitingOf(small)).toHaveLength(1 - started);
    expect(await waitingOf(big)).toHaveLength(2);
    expect(await healthOf(big)).toMatchObject({
      status: 'at_run_limit',
      last_error: full.message,
      trouble: { kind: 'waiting', since },
    });
  });

  it('a delivery sent again before all its runs were admitted finds its event waiting, however many do', async () => {
    const kind = KINDS['a Composio trigger']!;
    const live = await withWaiting(kind, 'one');
    await db.query(
      `INSERT INTO trigger_waiting_events (run_id, activation_id, connection_id, epoch, event, bytes)
       SELECT gen_random_uuid(), activation_id, connection_id, epoch, event, bytes FROM trigger_waiting_events, generate_series(1, 99)`,
    );
    await db.query(`UPDATE composio_webhook_deliveries SET admitted_at = NULL WHERE webhook_id = $1`, [
      `one-${live.activation}`,
    ]);
    const again = await kind.send(live, `one-${live.activation}`, 'one');
    expect({ status: again.status, body: again.body as unknown }).toMatchObject({
      status: 202,
      body: { fired: 0, waiting: 1 },
    });
    expect(await waitingOf(live)).toHaveLength(100);
  });

  it.each([
    ['started again', 0],
    ['given up', 25],
  ])(
    'one whose run was started as somebody else before a stop is not %s as whoever has its trigger now',
    async (_what, hours) => {
      const live = await withWaiting(KINDS['a Composio trigger']!, 'one');
      const [id] = await waitingOf(live);
      const before = await newWorkspace();
      await db.query(
        `INSERT INTO runtime_runs (id, run_id, user_id, plan_id, status, started_at, org_id) VALUES ($1, $2, $3, 'p', 'completed', now(), $4)`,
        [`${before.user}:${id}`, id, before.user, before.org],
      );
      await db.query(
        `UPDATE trigger_waiting_events SET starting_at = now(), starting_as = $2 WHERE run_id = $1`,
        [id, before.user],
      );
      await cameAgo(live, hours);
      await empty(live.at);
      await check();
      expect(await waitingOf(live)).toEqual([]);
      expect(await ran(live)).toEqual([]);
    },
  );

  it('one whose start was begun so long ago that its run may be deleted by now is recorded as nothing', async () => {
    const live = await withWaiting(KINDS['a registered webhook']!, 'one');
    const { runHistoryMaxAgeHours } = env;
    env.runHistoryMaxAgeHours = 2;
    try {
      await db.query(
        `UPDATE trigger_waiting_events SET starting_at = now(), starting_as = $2 WHERE activation_id = $1`,
        [live.activation, live.at.user],
      );
      await cameAgo(live, 2.1);
      await check();
      expect(await waitingOf(live)).toEqual([]);
      expect(await ran(live)).toEqual([]);
    } finally {
      env.runHistoryMaxAgeHours = runHistoryMaxAgeHours;
    }
  });

  it('they wait no longer than runs are kept here', async () => {
    const live = await withWaiting(KINDS['a registered webhook']!, 'one');
    const { runHistoryMaxAgeHours } = env;
    env.runHistoryMaxAgeHours = 2;
    try {
      // Asked for room in the meantime, which is no start.
      await check();
      await cameAgo(live, 2.1);
      await check();
      expect((await ran(live))[0]).toMatchObject({
        status: 'error',
        error: expect.stringContaining("couldn't start for 2 hours") as string,
      });
    } finally {
      env.runHistoryMaxAgeHours = runHistoryMaxAgeHours;
    }
  });
});
