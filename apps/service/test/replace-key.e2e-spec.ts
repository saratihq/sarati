import { createHmac } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import type { FetchLike } from '@sarati/actions-sdk';
import { Client } from 'pg';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ConnectionsService, KEY_CHECK_FETCH } from '../src/connections/connections.service';
import { SDK_ACTIONS_FETCH } from '../src/providers/sdk-actions.provider';
import { SDK_POLLING_FETCH } from '../src/providers/sdk-polling.provider';
import { SDK_WEBHOOK_FETCH } from '../src/providers/sdk-webhook.provider';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { DbActivationStore } from '../src/triggers/activation-store';
import { TriggerSignalsService } from '../src/triggers/trigger-signals.service';
import { TriggersService } from '../src/triggers/triggers.service';
import { type Account, addMember, insertAccount } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'an-e2e-secret-key-for-replaced-keys';
const REFUSED = 'The app refuses this key — replace it with a new one.';
const UNCHECKED = "This key couldn't be checked, because the app gave no clear answer — test it again later.";
const NOT_ASKED = "We can't check this key. The first run will show whether it works.";
const NO_WEBHOOKS = { listening: 0, failed: [], failed_unlisted: 0, setting_up: [], setting_up_unlisted: 0 };

/** What an app says of a key: its answer to the check, whether the key may change webhooks, and whether it sees them at all. */
interface Key {
  status?: number;
  says?: unknown;
  mayHook?: boolean;
  seesHooks?: boolean;
}

const person = (id: number, login: string): Key => ({
  says: { id, login, name: null, email: `${login}@e2e.local` },
});
const notionOf = (id: string, name: string): Key => ({
  says: { object: 'user', id: 'bot', type: 'bot', bot: { workspace_id: id, workspace_name: name } },
});

/** A pasted key is replaced in place: whatever names its connection goes on with the new one, and one the app refuses changes nothing. */
describe('replacing a key in place (e2e, the apps faked at their own addresses)', () => {
  let app: INestApplication;
  let db: Client;
  let owner: Account;
  let other: Account;
  let org: string;
  let staging: string;

  const keys = new Map<string, Key>();
  /** Held until it resolves, the answer to the check of a key. */
  let answersAfter: Promise<unknown> = Promise.resolve();
  /** Every request an app got, with the key it was signed with. */
  let sent: { method: string; url: string; key: string }[] = [];
  /** GitHub's hooks by path, and where each delivers to: one for each address in a repository. */
  const hooks = new Map<string, string>();
  let hookSeq = 100;
  /** What is in the Airtable table every trigger there reads. */
  let records: { id: string; createdTime: string; fields: object }[] = [];

  const keyIn = (init: Parameters<FetchLike>[1]): string => {
    const headers = JSON.stringify([...new Headers(init?.headers)]);
    return [...keys.keys()].find((key) => headers.includes(`${key}"`)) ?? '';
  };
  const heard: FetchLike = (input, init) => {
    const key = keyIn(init);
    sent.push({ method: init?.method ?? 'GET', url: String(input), key });
    return Promise.resolve(new Response(null, { status: 404 }));
  };
  const checked: FetchLike = async (input, init) => {
    await heard(input, init);
    const { status = 200, says = {} } = keys.get(keyIn(init)) ?? { status: 401 };
    await answersAfter;
    return Response.json(says, { status });
  };
  const github: FetchLike = async (input, init) => {
    await heard(input, init);
    const { pathname } = new URL(String(input));
    if (!pathname.includes('/hooks')) {
      return keys.get(keyIn(init))?.status === 401
        ? Response.json({ message: 'Bad credentials' }, { status: 401 })
        : Response.json([{ number: 1, title: `seen by ${keyIn(init)}` }]);
    }
    if (keys.get(keyIn(init))?.seesHooks === false) {
      return Response.json({ message: 'Not Found' }, { status: 404 });
    }
    if (keys.get(keyIn(init))?.mayHook === false) {
      return Response.json({ message: 'Must have admin rights to Repository.' }, { status: 403 });
    }
    if (init?.method === 'DELETE') {
      return hooks.delete(pathname)
        ? new Response(null, { status: 204 })
        : Response.json({ message: 'Not Found' }, { status: 404 });
    }
    const url = (JSON.parse(String(init?.body)) as { config: { url: string } }).config.url;
    if ([...hooks.values()].includes(url)) {
      return Response.json({ message: 'Hook already exists on this repository' }, { status: 422 });
    }
    hookSeq += 1;
    hooks.set(`${pathname}/${hookSeq}`, url);
    return Response.json({ id: hookSeq }, { status: 201 });
  };

  const airtable: FetchLike = async (input, init) => {
    await heard(input, init);
    if (keys.get(keyIn(init))?.status === 401)
      return Response.json({ error: 'AUTHENTICATION_REQUIRED' }, { status: 401 });
    return Response.json({ records });
  };

  const http = () => request(app.getHttpServer());
  const as = (who: Account | string, r: request.Test): request.Test =>
    r.set('Authorization', `Bearer ${typeof who === 'string' ? who : who.session}`);
  let made = 0;
  /** A key of its own for every test, as `says` it at its app. */
  const newKey = (key: Key = {}): string => {
    made += 1;
    const value = `e2e-key-${made}-${Math.random().toString(36).slice(2, 10)}`;
    keys.set(value, key);
    return value;
  };
  const connect = async (provider: string, key: string, name = 'Work'): Promise<string> =>
    (
      await as(owner, http().post('/api/connections'))
        .send({ provider, credential: { value: key }, display_name: name })
        .expect(201)
    ).body.id as string;
  const replace = (
    id: string,
    key: string,
    more: Record<string, unknown> = {},
    who: Account | string = owner,
  ): request.Test =>
    as(who, http().post(`/api/connections/${id}/key`)).send({ credential: { value: key }, ...more });
  /** Replaces it as a person does who is asked first and says yes. */
  const agreed = async (id: string, key: string) => {
    const { body: asked } = await replace(id, key).expect(409);
    const { body } = await replace(id, key, { confirmed: asked.confirm as string }).expect(200);
    return { asked, body };
  };
  const test = (id: string): request.Test => as(owner, http().post(`/api/connections/${id}/test`));
  const row = async (id: string): Promise<Record<string, unknown>> =>
    (await db.query<Record<string, unknown>>(`SELECT * FROM connections WHERE id = $1`, [id])).rows[0]!;
  const usedKey = async (id: string): Promise<unknown> =>
    JSON.parse(
      JSON.stringify(
        app
          .get(ConnectionsService)
          .storedKey({ credential: (await row(id)).credential } as Parameters<
            ConnectionsService['storedKey']
          >[0]),
      ),
    ) as unknown;

  const PUSH = { id: 'push', name: 'On a push', node_type: 'github.new_push' };
  const SAY = { id: 'say', name: 'Say', node_type: 'text.concat', parameters: { texts: ['started'] } };
  const LIST = {
    id: 'list',
    name: 'List issues',
    node_type: 'github.list_issues',
    parameters: { owner: 'e2e', repo: 'steps' },
  };
  const node = (over: Record<string, unknown>): Record<string, unknown> => ({
    type_version: 1,
    parameters: {},
    position: { x: 0, y: 0 },
    metadata: {},
    ...over,
  });
  const edge = (source: string, target: string): Record<string, unknown> => ({
    id: `${source}-${target}`,
    source_node_id: source,
    source_port: 0,
    target_node_id: target,
    target_port: 0,
    port_type: 'main',
  });
  const doc = (name: string, nodes: Record<string, unknown>[]): Record<string, unknown> => ({
    version: '1.0',
    name,
    description: '',
    nodes,
    edges: nodes.slice(1).map((n, i) => edge(String(nodes[i]!.id), String(n.id))),
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  });

  /** Live since this test began; its end deletes them, so the next one's connection has only its own. */
  const liveNow: string[] = [];
  /** A workflow live in staging that starts at `trigger`, as that environment's account of its app, `id`. */
  const live = async (
    id: string,
    name: string,
    trigger: Record<string, unknown>,
    then: Record<string, unknown> = SAY,
  ): Promise<string> => {
    const [provider] = String(trigger.node_type).split('.');
    await as(owner, http().put(`/api/environments/${staging}/slots/${provider}`))
      .set('X-Org-Id', org)
      .send({ connection_id: id })
      .expect(200);
    const flow = doc(name, [node({ ...trigger, metadata: { trigger: true } }), node(then)]);
    const deployed = await as(owner, http().post('/api/deploy'))
      .set('X-Org-Id', org)
      .send({ workflow_json: flow })
      .expect(201);
    const wf = deployed.body.workflow_id as string;
    liveNow.push(wf);
    const versions = await as(owner, http().get(`/api/workflows/${wf}/versions`))
      .set('X-Org-Id', org)
      .expect(200);
    await as(owner, http().post(`/api/workflows/${wf}/promote`))
      .set('X-Org-Id', org)
      .send({ version_id: (versions.body.versions as { id: string }[])[0]!.id, environment: 'staging' })
      .expect(201);
    await app.get(TriggerReconcilerService).reconcile(wf);
    return wf;
  };
  /** One that listens to pushes of `repo` as the GitHub account `id`. */
  const listening = (id: string, repo: string): Promise<string> =>
    live(id, `Watches ${repo}`, { ...PUSH, parameters: { owner: 'e2e', repo } });
  /** One that checks an Airtable table for new records as the account `id`. */
  const checking = (id: string, name: string): Promise<string> =>
    live(id, name, {
      id: 'record',
      name: 'On a record',
      node_type: 'airtable.new_record',
      parameters: { baseId: 'app1', tableId: 'Tasks' },
    });
  const check = (): Promise<unknown> => app.get(TriggersService).checkAppTriggers();
  const added = (id: string): void => {
    records.push({ id, createdTime: new Date().toISOString(), fields: {} });
  };
  const runsOf = async (wf: string): Promise<number> =>
    (await db.query(`SELECT 1 FROM runtime_runs WHERE workflow_id = $1`, [wf])).rows.length;
  const activationOf = async (wf: string): Promise<string> =>
    (
      await db.query<{ id: string }>(
        `SELECT id FROM runtime_trigger_activations WHERE workflow_id = $1 AND environment_id = $2`,
        [wf, staging],
      )
    ).rows[0]!.id;
  /** Has `count` events wait for room at the trigger of `wf`, as its app sent them. */
  const letWait = async (wf: string, count: number): Promise<void> => {
    const activation = await activationOf(wf);
    const epoch = await new DbActivationStore(app.get(DataSource).manager, activation).admissionEpoch();
    await db.query(
      `INSERT INTO trigger_waiting_events (run_id, activation_id, connection_id, epoch, event, bytes)
       SELECT gen_random_uuid(), id, connection_id, $2, '{}', 2
         FROM runtime_trigger_activations, generate_series(1, $3) WHERE id = $1`,
      [activation, epoch, count],
    );
    expect(await waitingFor(wf)).toBe(count);
  };
  const waitingFor = async (wf: string): Promise<number> =>
    (
      await db.query(`SELECT 1 FROM trigger_waiting_events WHERE activation_id = $1`, [
        await activationOf(wf),
      ])
    ).rows.length;
  const pendingDeletes = async (
    wf: string,
  ): Promise<{ hook: string; refused_key_revision: number | null }[]> =>
    (
      await db.query<{ hook: string; refused_key_revision: number | null }>(
        `SELECT webhook -> 'registration' ->> 'subscriptionId' AS hook, refused_key_revision
           FROM trigger_retired_webhooks WHERE workflow_id = $1`,
        [wf],
      )
    ).rows;
  /** A push of `repo` as GitHub delivers it to the webhook that is registered. */
  const push = async (wf: string, repo: string): Promise<request.Response> => {
    const { rows } = await db.query<{ value: string }>(
      `SELECT value #>> '{}' AS value FROM runtime_activation_store WHERE key = 'webhook.secret' AND activation_id = $1`,
      [await activationOf(wf)],
    );
    const raw = JSON.stringify({
      ref: 'refs/heads/main',
      after: 'abc',
      repository: { full_name: `e2e/${repo}` },
    });
    return http()
      .post(`/api/hooks/${wf}/staging`)
      .set('content-type', 'application/json')
      .set('x-github-event', 'push')
      .set('x-hub-signature-256', `sha256=${createHmac('sha256', rows[0]!.value).update(raw).digest('hex')}`)
      .send(raw);
  };
  const hooksOf = (repo: string): string[] =>
    [...hooks.keys()].filter((path) => path.startsWith(`/repos/e2e/${repo}/hooks/`));
  const standing = async (wf: string): Promise<Record<string, unknown>> =>
    (
      (
        await as(owner, http().get(`/api/triggers/activations?workflow_id=${wf}`))
          .set('X-Org-Id', org)
          .expect(200)
      ).body.activations as Record<string, unknown>[]
    ).find((a) => a.environment === 'staging')!;

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    process.env.DATABASE_URL = url;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.PUBLIC_BASE_URL = 'https://hooks.e2e.example';
    process.env.FERNET_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    db = new Client({ connectionString: url });
    await db.connect();
    owner = await insertAccount(db, 'owner', SECRET_KEY);
    other = await insertAccount(db, 'other', SECRET_KEY);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: () =>
          Promise.resolve({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }),
      })
      .overrideProvider(KEY_CHECK_FETCH)
      .useValue(checked)
      .overrideProvider(SDK_WEBHOOK_FETCH)
      .useValue(github)
      .overrideProvider(SDK_POLLING_FETCH)
      .useValue(airtable)
      .overrideProvider(SDK_ACTIONS_FETCH)
      .useValue(github)
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);

    org = (await as(owner, http().post('/api/orgs')).send({ name: 'Keys' }).expect(201)).body.id as string;
    await addMember(db, org, other.id, 'admin');
    staging = (
      await db.query<{ id: string }>(
        `SELECT id FROM environments WHERE org_id = $1 AND lower(name) = 'staging'`,
        [org],
      )
    ).rows[0]!.id;
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    delete process.env.PUBLIC_BASE_URL;
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.LOCAL_AUTH_ENABLED = 'false';
  });

  beforeEach(() => {
    sent = [];
    records = [];
    answersAfter = Promise.resolve();
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    answersAfter = Promise.resolve();
    for (const wf of liveNow.splice(0)) {
      await as(owner, http().delete(`/api/workflows/${wf}`))
        .set('X-Org-Id', org)
        .expect(200);
      await app.get(TriggerReconcilerService).reconcile(wf);
    }
  });

  it('goes on under the same id and name, and the next step of a workflow signs in with the new key', async () => {
    const old = newKey(person(1, 'nina'));
    const id = await connect('github', old);
    const flow = doc('Reads issues', [
      node({
        id: 'list',
        name: 'List',
        node_type: 'github.list_issues',
        parameters: { owner: 'e2e', repo: 'steps', connectionId: id },
      }),
      node({
        id: 'who',
        name: 'Who',
        node_type: 'github.list_issues',
        parameters: { owner: 'e2e', repo: '{{$account.handle}}', connectionId: id },
      }),
    ]);
    await test(id).expect(200);
    await as(owner, http().post('/api/runs/from-ir')).send({ workflow_ir: flow }).expect(201);
    expect(sent.at(-1)).toMatchObject({ url: expect.stringContaining('/repos/e2e/nina/'), key: old });

    keys.set(old, { status: 401 });
    expect((await test(id).expect(200)).body).toMatchObject({ ok: false, status: 'failed', detail: REFUSED });
    const before = await row(id);

    const fresh = newKey(person(1, 'nina'));
    const { body } = await replace(id, fresh).expect(200);
    expect(body).toEqual({
      connection: expect.objectContaining({
        id,
        display_name: 'Work',
        status: 'active',
        status_reason: null,
        never_checked: false,
        account: { subject: 'user', id: '1', handle: 'nina', email: 'nina@e2e.local', name: null },
      }),
      key_revision: 1,
      detail: null,
      same_account: true,
      events: null,
      webhooks: NO_WEBHOOKS,
    });
    expect(JSON.stringify(body)).not.toContain(fresh);
    expect(await usedKey(id)).toEqual({ value: fresh });
    expect(await row(id)).toMatchObject({ created_at: before.created_at, user_id: before.user_id });

    sent = [];
    await as(owner, http().post('/api/runs/from-ir')).send({ workflow_ir: flow }).expect(201);
    expect(sent.map(({ key }) => key)).toEqual([fresh, fresh]);
  });

  it('changes nothing for a key the app refuses, whatever is sent with it', async () => {
    const id = await connect('notion', newKey(notionOf('w-1', 'Acme')));
    await test(id).expect(200);
    const before = await row(id);
    for (const more of [{}, { confirmed: 'KEY_UNCHECKED' }, { confirmed: 'CONFIRM_ACCOUNT:w-1' }]) {
      const { body } = await replace(id, newKey({ status: 401 }), more).expect(422);
      expect(body).toMatchObject({
        code: 'KEY_REFUSED',
        detail: 'The app refuses this key, so the old one stays',
      });
    }
    expect(await row(id)).toEqual(before);
  });

  it('keeps the old key where the app gives no clear answer, until the person says to replace it anyway', async () => {
    const id = await connect('notion', newKey(notionOf('w-1', 'Acme')));
    await test(id).expect(200);
    const before = await row(id);
    const fresh = newKey({ status: 503 });
    await replace(id, fresh, { confirmed: 'ACCOUNT_UNKNOWN' }).expect(409);
    expect(await row(id)).toEqual(before);

    const { asked, body } = await agreed(id, fresh);
    expect(asked).toMatchObject({ code: 'KEY_UNCHECKED', account: null, was: { id: 'w-1' } });
    expect(body).toMatchObject({
      detail: UNCHECKED,
      same_account: false,
      connection: { status: 'active', status_reason: UNCHECKED, last_checked_at: null, account: null },
    });
    expect(await usedKey(id)).toEqual({ value: fresh });
  });

  it('takes a key that lacks a right, and says which', async () => {
    const id = await connect('hubspot', newKey());
    const { body } = await agreed(id, newKey({ status: 403 }));
    const lacks =
      'The app knows this key, but it may not read owners — steps that need a right it lacks will fail.';
    expect(body).toMatchObject({ detail: lacks, connection: { status: 'active', status_reason: lacks } });
  });

  it("takes a key of an app that can't be asked, and says so", async () => {
    const id = await connect('openai', newKey());
    const fresh = newKey();
    const { body } = await agreed(id, fresh);
    expect(body).toMatchObject({
      detail: NOT_ASKED,
      connection: { status: 'active', status_reason: null, last_checked_at: null },
    });
    expect(sent).toEqual([]);
    expect(await usedKey(id)).toEqual({ value: fresh });
  });

  it('asks where nobody can say whose the key is, whether the old one works or not, but not of the very key it holds', async () => {
    for (const [provider, name] of [
      ['stripe', 'Stripe'],
      ['hubspot', 'HubSpot'],
      ['openai', 'OpenAI'],
    ] as const) {
      const old = newKey();
      const id = await connect(provider, old);
      const before = await row(id);
      const { body } = await replace(id, newKey()).expect(409);
      expect(body).toEqual({
        detail: `${name} doesn't say which account this key belongs to`,
        code: 'ACCOUNT_UNKNOWN',
        confirm: 'ACCOUNT_UNKNOWN',
        account: null,
        was: null,
        mode: null,
      });
      expect(await row(id)).toEqual(before);
      expect((await replace(id, old).expect(200)).body).toMatchObject({ same_account: true });
    }
  });

  it.each([
    ['test', 'live'],
    ['live', 'test'],
  ])('asks before a Stripe %s key gives way to a %s one, by name', async (was, now) => {
    const key = (mode: string): string => {
      const value = `${mode === 'live' ? 'rk' : 'sk'}_${mode}_e2e${newKey().replace(/\W/g, '')}`;
      keys.set(value, {});
      return value;
    };
    const id = await connect('stripe', key(was));
    const { asked, body } = await agreed(id, key(now));
    expect(asked).toMatchObject({
      detail: `This is a ${now} key, and the old one a ${was} key`,
      code: 'KEY_MODE',
      confirm: `KEY_MODE:${now}`,
      mode: { was, now },
    });
    expect(body.same_account).toBe(false);
    expect((await replace(id, key(now)).expect(409)).body).toMatchObject({ code: 'ACCOUNT_UNKNOWN' });
  });

  describe('a key of another account', () => {
    const calendly = (uuid: string): Key => ({
      says: {
        resource: { uri: `https://api.calendly.com/users/${uuid}`, name: uuid, email: `${uuid}@e2e.local` },
      },
    });
    const intercom = (id: string): Key => ({
      says: { type: 'admin', id: '1', app: { id_code: id, name: id } },
    });
    const linear = (id: string): Key => ({
      says: { data: { viewer: { id: 'u' }, organization: { id, name: id } } },
    });
    const airtable = (id: string): Key => ({ says: { id, email: `${id}@e2e.local` } });
    const asana = (gid: string): Key => ({ says: { data: { gid, name: gid, email: `${gid}@e2e.local` } } });

    it.each([
      { provider: 'notion', was: notionOf('w-1', 'Acme'), now: notionOf('w-2', 'Other'), id: 'w-2' },
      { provider: 'intercom', was: intercom('i-1'), now: intercom('i-2'), id: 'i-2' },
      { provider: 'linear', was: linear('l-1'), now: linear('l-2'), id: 'l-2' },
      {
        provider: 'calendly',
        was: calendly('nina'),
        now: calendly('omar'),
        id: 'https://api.calendly.com/users/omar',
      },
    ])(
      'never takes the place of one at $provider, though the person agrees',
      async ({ provider, was, now, id }) => {
        const connection = await connect(provider, newKey(was));
        await test(connection).expect(200);
        const before = await row(connection);
        const { body } = await replace(connection, newKey(now), {
          confirmed: `CONFIRM_ACCOUNT:${id}`,
        }).expect(422);
        expect(body).toMatchObject({ code: 'OTHER_ACCOUNT', account: { id } });
        expect(body.was.id).not.toBe(id);
        expect(await row(connection)).toEqual(before);
      },
    );

    it.each([
      { provider: 'github', was: person(1, 'nina'), now: person(2, 'omar'), id: '2' },
      { provider: 'airtable', was: airtable('usrNina'), now: airtable('usrOmar'), id: 'usrOmar' },
      { provider: 'asana', was: asana('11'), now: asana('22'), id: '22' },
    ])(
      'is named beside the old one at $provider, and taken once the person agrees to that one',
      async (c) => {
        const connection = await connect(c.provider, newKey(c.was));
        await test(connection).expect(200);
        const before = await row(connection);
        const fresh = newKey(c.now);
        for (const more of [
          {},
          { confirmed: 'CONFIRM_ACCOUNT:somebody-else' },
          { confirmed: 'KEY_UNCHECKED' },
        ]) {
          const { body } = await replace(connection, fresh, more).expect(409);
          expect(body).toMatchObject({ code: 'CONFIRM_ACCOUNT', account: { id: c.id }, was: before.account });
        }
        expect(await row(connection)).toEqual(before);

        const { body } = await replace(connection, fresh, {
          confirmed: `CONFIRM_ACCOUNT:${c.id}`,
        }).expect(200);
        expect(body.same_account).toBe(false);
        expect(body.connection.account).toMatchObject({ id: c.id });
        expect(await usedKey(connection)).toEqual({ value: fresh });
      },
    );

    it('is told alone where the old one can no longer be asked, and beside the old one where it still can', async () => {
      const lost = await connect('notion', newKey({ status: 401 }));
      await test(lost).expect(200);
      const told = await replace(lost, newKey(notionOf('w-9', 'Nine'))).expect(409);
      expect(told.body).toEqual({
        detail: 'This key belongs to Nine',
        code: 'CONFIRM_ACCOUNT',
        confirm: 'CONFIRM_ACCOUNT:w-9',
        account: expect.objectContaining({ subject: 'workspace', id: 'w-9', name: 'Nine' }),
        was: null,
        mode: null,
      });

      const neverAsked = await connect('notion', newKey(notionOf('w-1', 'Acme')));
      await replace(neverAsked, newKey(notionOf('w-1', 'Acme'))).expect(200);
      const { body } = await replace(neverAsked, newKey(notionOf('w-2', 'Other'))).expect(422);
      expect(body.detail).toBe(
        'This key belongs to Other, and this connection to Acme — connect it as a new one instead',
      );
    });
  });

  it('is only for the person whose connection it is, signed in, for a pasted key, and for a key', async () => {
    const id = await connect('notion', newKey(notionOf('w-1', 'Acme')));
    const before = await row(id);
    const fresh = newKey(notionOf('w-1', 'Acme'));
    await replace(id, fresh, {}, other).expect(404);
    await http()
      .post(`/api/connections/${id}/key`)
      .send({ credential: { value: fresh } })
      .expect(401);
    const full = await insertApiKey(db, owner.id, owner.personalOrg);
    const writes = await insertApiKey(db, owner.id, owner.personalOrg, { scopes: ['connection:write'] });
    for (const key of [full, writes]) await replace(id, fresh, {}, key).expect(403);
    await replace('not-an-id', fresh).expect(404);
    for (const credential of [undefined, null, '', { value: '' }, { note: 'no key' }]) {
      await as(owner, http().post(`/api/connections/${id}/key`))
        .send({ credential })
        .expect(400);
    }
    expect(sent).toEqual([]);
    expect(await row(id)).toEqual(before);

    await db.query(`UPDATE connections SET auth_type = 'oauth2' WHERE id = $1`, [id]);
    expect((await replace(id, fresh).expect(400)).body).toMatchObject({ code: 'NO_KEY' });
  });

  it('never lets a Test begun with the old key speak of the new one', async () => {
    for (const [provider, was, is] of [
      ['stripe', { status: 401 }, {}],
      ['stripe', { status: 503 }, {}],
      ['github', person(1, 'nina'), person(2, 'omar')],
    ] as const) {
      const old = newKey(was);
      const id = await connect(provider, old);
      sent = [];
      let answer = (): void => undefined;
      answersAfter = new Promise<void>((resolve) => (answer = resolve));
      const late = test(id).then((r) => r);
      await eventually(() => sent.some(({ key }) => key === old));
      answersAfter = Promise.resolve();
      await agreed(id, newKey(is));
      const after = await row(id);
      answer();
      await late;
      expect(await row(id)).toEqual(after);
    }
  });

  it('lets one of two replacements at once through, and tells the other', async () => {
    const id = await connect('stripe', newKey());
    const [first, second] = [newKey(), newKey()];
    let answer = (): void => undefined;
    answersAfter = new Promise<void>((resolve) => (answer = resolve));
    const both = [first, second].map((key) =>
      replace(id, key, { confirmed: 'ACCOUNT_UNKNOWN' }).then((r) => r),
    );
    await eventually(() => sent.length === 2);
    answer();
    const answers = await Promise.all(both);
    expect(answers.map(({ status }) => status).sort((a, b) => a - b)).toEqual([200, 409]);
    expect(answers.find(({ status }) => status === 409)!.body).toMatchObject({ code: 'KEY_CHANGED' });
    expect(await usedKey(id)).toEqual({ value: answers[0]!.status === 200 ? first : second });
  });

  it('names the workflows that use a connection to a key only where it may read workflows', async () => {
    const id = await connect('github', newKey(person(1, 'nina')), 'Mine');
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM environments WHERE org_id = $1 AND is_prod`,
      [owner.personalOrg],
    );
    await as(owner, http().put(`/api/environments/${rows[0]!.id}/slots/github`))
      .send({ connection_id: id })
      .expect(200);
    const list = { id: 'list', name: 'List', node_type: 'github.list_issues' };
    const { body } = await as(owner, http().post('/api/deploy'))
      .send({
        workflow_json: doc('Lists mine', [node({ ...list, parameters: { owner: 'e2e', repo: 'mine' } })]),
      })
      .expect(201);

    const toldTo = async (...scopes: string[]): Promise<unknown> => {
      const key = await insertApiKey(db, owner.id, owner.personalOrg, { scopes });
      const asked = http().get(`/api/connections/${id}/references`).set('Authorization', `Bearer ${key}`);
      return (await asked.expect(200)).body.references;
    };
    const production = { environment: 'production', workspace: 'Personal', workflows_affected: 1 };
    const named = [{ id: body.workflow_id as string, name: 'Lists mine' }];
    expect(await toldTo('connection:read', 'workflow:read')).toEqual([
      { ...production, environment_id: rows[0]!.id, workflows: named },
    ]);
    expect(await toldTo('connection:read')).toEqual([{ ...production, environment_id: rows[0]!.id }]);

    await as(owner, http().delete(`/api/workflows/${body.workflow_id as string}`)).expect(200);
    await as(owner, http().delete(`/api/connections/${id}?force=true`)).expect(200);
  });

  it('is recorded in every workspace whose environments use the connection, without the key, and shows there as its account', async () => {
    const id = await connect('github', newKey(person(1, 'nina')), 'Code');
    await test(id).expect(200);
    const wf = await listening(id, 'recorded');
    const bystander = await live(await connect('airtable', newKey({ says: { id: 'usr1' } })), 'Elsewhere', {
      id: 'record',
      name: 'On a record',
      node_type: 'airtable.new_record',
      parameters: { baseId: 'app1', tableId: 'Tasks' },
    });
    const { body: use } = await as(owner, http().get(`/api/connections/${id}/references`)).expect(200);
    const [inStaging] = use.references as {
      environment: string;
      workflows: { id: string; name: string }[];
    }[];
    expect(inStaging).toMatchObject({ environment: 'staging', workspace: 'Keys' });
    expect(inStaging!.workflows).toContainEqual({ id: wf, name: 'Watches recorded' });
    expect(inStaging!.workflows.map((w) => w.id)).not.toContain(bystander);

    const label = async (): Promise<unknown> =>
      (
        (await as(other, http().get('/api/environments')).set('X-Org-Id', org).expect(200)).body
          .environments as { id: string; slots: { app: string; account_label: string }[] }[]
      )
        .find((e) => e.id === staging)!
        .slots.find((slot) => slot.app === 'github')!.account_label;
    expect(await label()).toBe('Code · nina@e2e.local');
    const events = async (): Promise<Record<string, unknown>[]> =>
      (
        await db.query<Record<string, unknown>>(
          `SELECT org_id, actor_user_id, actor_type, type, payload FROM domain_events WHERE subject_id = $1`,
          [id],
        )
      ).rows;
    await replace(id, newKey(person(2, 'omar'))).expect(409);
    expect(await events()).toEqual([]);

    const fresh = newKey(person(2, 'omar'));
    await agreed(id, fresh);
    expect(await label()).toBe('Code · omar@e2e.local');
    const recorded = await events();
    expect(recorded).toEqual([
      {
        org_id: org,
        actor_user_id: owner.id,
        actor_type: 'user',
        type: 'connection.key_replaced',
        payload: { app: 'github', environments: ['staging'], same_account: false },
      },
    ]);
    expect(JSON.stringify(recorded)).not.toContain(fresh);
  });

  describe('one its app refuses, wherever a workflow stops for it', () => {
    const NOBODY_ELSE = /nina/;
    const nina = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
      connection_id: id,
      key_revision: 0,
      app: 'GitHub',
      account: 'nina@e2e.local',
      trouble: 'refused',
      replaced: false,
      note: null,
      ...over,
    });
    const said = expect.stringContaining('Bad credentials') as string;
    const read = async (who: Account | string, path: string, inOrg = org) => {
      const asked = as(who, http().get(path));
      const { body } = await (typeof who === 'string' ? asked : asked.set('X-Org-Id', inOrg)).expect(200);
      return body;
    };
    const failedRunOf = async (wf: string): Promise<string> => {
      for (let tries = 0; tries < 100; tries++) {
        const { rows } = await db.query<{ run_id: string }>(
          `SELECT run_id FROM runtime_runs WHERE workflow_id = $1 AND status = 'error'`,
          [wf],
        );
        if (rows[0]) return rows[0].run_id;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('no run failed');
    };

    it('is told to its owner in the run, and to nobody else whose key it was', async () => {
      const old = newKey(person(1, 'nina'));
      const id = await connect('github', old);
      await test(id).expect(200);
      const wf = await live(id, 'Fails', { ...PUSH, parameters: { owner: 'e2e', repo: 'fails' } }, LIST);
      keys.set(old, { ...person(1, 'nina'), status: 401 });
      expect((await push(wf, 'fails')).status).toBeLessThan(300);
      const run = `/api/runs/${await failedRunOf(wf)}`;

      const mine = await read(owner, run);
      expect(mine.steps.at(-1)).toMatchObject({
        error: expect.stringMatching(
          /^GitHub refused the key of the account for staging \(.*Bad credentials.*\), so "List issues" can't run there\. The owner of the GitHub key replaces it under Integrations\.$/,
        ),
        refused_key: nina(id, { note: said }),
        fix: 'key',
      });
      const listed = await read(other, `/api/runs?workflow_id=${wf}`);
      const theirs = await read(other, `/api/runs/${encodeURIComponent(listed.runs[0].id as string)}`);
      expect(theirs.steps.at(-1)).toMatchObject({
        error: mine.steps.at(-1).error,
        refused_key: null,
        fix: 'key',
      });
      for (const told of [theirs, listed, await read(owner, '/api/runs')])
        expect(JSON.stringify(told)).not.toMatch(NOBODY_ELSE);

      const { body } = await replace(id, newKey(person(1, 'nina'))).expect(200);
      expect(body.key_revision).toBe(mine.steps.at(-1).refused_key.key_revision + 1);
      expect((await read(owner, run)).steps.at(-1).refused_key).toEqual(
        nina(id, { account: null, replaced: true, note: said }),
      );
    });

    it('is told to them by the editor too, and by a test, but not to a key of theirs', async () => {
      const old = newKey(person(1, 'nina'));
      const id = await connect('github', old);
      await test(id).expect(200);
      keys.set(old, { ...person(1, 'nina'), status: 401 });
      const key = await insertApiKey(db, owner.id, owner.personalOrg);
      const step = { ...LIST, parameters: { ...LIST.parameters, connectionId: id } };
      const flow = doc('Lists', [node(step)]);

      const post = (who: Account | string, path: string, body: object): request.Test =>
        as(who, http().post(path)).send(body);
      for (const who of [owner, key]) {
        const { body: failed } = await post(who, '/api/runs/from-ir', { workflow_ir: flow }).expect(422);
        expect(failed).toMatchObject({
          code: 'run_failed',
          detail: expect.stringMatching(/whose key GitHub refused/),
          run_id: expect.any(String),
        });
        expect(failed).not.toHaveProperty('refused_key');
        const ran = await read(who, `/api/runs/${failed.run_id as string}`, owner.personalOrg);
        const { body: tested } = await post(who, '/api/runs/test-step', { node: step }).expect(422);
        const told = who === owner ? nina(id, { note: said }) : null;
        expect(ran.steps[0].refused_key).toEqual(told);
        expect(tested.refused_key).toEqual(told);
        if (who === key) expect(JSON.stringify([failed, ran, tested])).not.toMatch(NOBODY_ELSE);
      }

      await test(id).expect(200);
      for (const who of [owner, key]) {
        const { body } = await post(who, '/api/connections/run-as', { workflow_json: flow }).expect(200);
        expect(body.steps[0]).toMatchObject({
          state: 'inactive',
          message: expect.stringMatching(/whose key GitHub refused — replace the key under Integrations/),
          refused_key: who === owner ? nina(id) : null,
        });
        if (who === key) expect(JSON.stringify(body)).not.toMatch(NOBODY_ELSE);
      }
    });

    it('is told to them by what a branch test would refuse, before it runs', async () => {
      const old = newKey(person(1, 'nina'));
      const id = await connect('github', old);
      await test(id).expect(200);
      const trigger = { ...PUSH, parameters: { owner: 'e2e', repo: 'branch' } };
      const wf = await live(id, 'Branch', trigger, LIST);
      const make = async (path: string, body: object): Promise<Record<string, unknown>> =>
        (await as(owner, http().post(path)).set('X-Org-Id', org).send(body).expect(201)).body;
      await make(`/api/workflows/${wf}/branches`, { name: 'reworded' });
      const flow = doc('Branch', [node({ ...trigger, metadata: { trigger: true } }), node(LIST)]);
      await make(`/api/workflows/${wf}/commit`, {
        workflow_json: { ...flow, description: 'Reworded' },
        branch: 'reworded',
      });
      const review = await make(`/api/workflows/${wf}/reviews`, {
        source_branch: 'reworded',
        title: 'Reworded',
      });
      keys.set(old, { status: 401 });
      await test(id).expect(200);

      const blockedFor = async (who: Account): Promise<unknown[]> =>
        (
          await read(
            who,
            `/api/workflows/${wf}/reviews/${review.id as string}/test/readiness?environment_id=${staging}`,
          )
        ).blocked;
      const step = {
        node_name: 'List issues',
        reason: 'inactive_slot',
        message: expect.stringMatching(/^GitHub refused the key of the account for staging, so /),
      };
      expect(await blockedFor(owner)).toMatchObject([{ ...step, refused_key: nina(id) }]);
      const theirs = await blockedFor(other);
      expect(theirs).toMatchObject([{ ...step, refused_key: null }]);
      expect(JSON.stringify(theirs)).not.toMatch(NOBODY_ELSE);
    });

    it('is told to them by the trigger it holds, whose environment says it is a key', async () => {
      const old = newKey(person(1, 'nina'));
      const id = await connect('github', old);
      await test(id).expect(200);
      const wf = await listening(id, 'held');
      keys.set(old, { status: 401 });
      await test(id).expect(200);
      await app.get(TriggerReconcilerService).reconcile(wf);

      const health = async (who: Account): Promise<Record<string, unknown>> =>
        (await read(who, `/api/triggers/activations?workflow_id=${wf}`)).activations.find(
          (a: { environment: string }) => a.environment === 'staging',
        );
      const held = {
        held_back_by_slot: true,
        trouble: { kind: 'held', fix: 'key' },
        last_error:
          "GitHub refused the key of the account for staging. New events still start runs, but Sarati can't change this trigger until that is fixed. The owner of the GitHub key replaces it under Integrations.",
      };
      expect(await health(owner)).toMatchObject({
        ...held,
        refused_key: nina(id, {
          note: "New events still start runs, but Sarati can't change this trigger until that is fixed.",
        }),
      });
      const theirs = await health(other);
      expect(theirs).toMatchObject({ ...held, refused_key: null });
      expect(JSON.stringify(theirs)).not.toMatch(NOBODY_ELSE);

      const slotOf = async (who: Account): Promise<unknown> =>
        (await read(who, '/api/environments')).environments
          .find((e: { id: string }) => e.id === staging)
          .slots.find((slot: { app: string }) => slot.app === 'github');
      expect(await slotOf(other)).toMatchObject({ connection_id: id, pasted_key: true, status: 'failed' });

      await replace(id, newKey(person(1, 'nina'))).expect(200);
      expect(await health(owner)).toMatchObject({ trouble: null, last_error: null, refused_key: null });
    });

    it('is marked for its owner where a poll is refused, and mended by the new key', async () => {
      const old = newKey({ says: { id: 'usrNina', email: 'nina@e2e.local' } });
      const id = await connect('airtable', old);
      await test(id).expect(200);
      const wf = await checking(id, 'Refused');
      await check();
      keys.set(old, { status: 401 });
      await check();
      expect(await standing(wf)).toMatchObject({
        trouble: { kind: 'failing', fix: 'key' },
        refused_key: { connection_id: id, app: 'Airtable', account: 'nina@e2e.local', replaced: false },
      });
      await replace(id, newKey({ says: { id: 'usrNina', email: 'nina@e2e.local' } })).expect(200);
      await check();
      expect(await standing(wf)).toMatchObject({ trouble: null, refused_key: null });
    });
  });

  describe('its events', () => {
    const table = (id: string): Key => ({ says: { id, email: `${id}@e2e.local` } });

    it('go on where they stopped as the same account: what came since the old key ran out comes in now', async () => {
      const old = newKey(table('usrNina'));
      const id = await connect('airtable', old);
      await test(id).expect(200);
      const wf = await checking(id, 'Goes on');
      await check();
      await letWait(wf, 2);
      keys.set(old, { status: 401 });
      await test(id).expect(200);
      await app.get(TriggerReconcilerService).reconcile(wf);
      added('rec-missed');
      await check();
      expect(await runsOf(wf)).toBe(0);

      const { body } = await replace(id, newKey(table('usrNina'))).expect(200);
      expect(body).toMatchObject({ same_account: true, events: 'catching_up' });
      await app.get(TriggerReconcilerService).reconcile(wf);
      expect(await waitingFor(wf)).toBe(2);
      await check();
      expect(await runsOf(wf)).toBe(1);
      expect(await standing(wf)).toMatchObject({ trouble: { kind: 'waiting' }, thrown_away: null });
    });

    it('say nothing where the old key still worked', async () => {
      const id = await connect('airtable', newKey(table('usrNina')));
      await test(id).expect(200);
      await checking(id, 'Still works');
      expect((await replace(id, newKey(table('usrNina'))).expect(200)).body.events).toBeNull();
    });

    it('start from now as another account: what waited is dropped and said so, and what was there is passed over', async () => {
      const id = await connect('airtable', newKey(table('usrNina')));
      await test(id).expect(200);
      const wf = await checking(id, 'Starts anew');
      await check();
      await letWait(wf, 2);
      added('rec-before');

      const { body } = await agreed(id, newKey(table('usrOmar')));
      expect(body).toMatchObject({ same_account: false, events: 'from_now' });
      await app.get(TriggerReconcilerService).reconcile(wf);
      expect(await waitingFor(wf)).toBe(0);
      expect(await standing(wf)).toMatchObject({ thrown_away: { count: 2 }, trouble: null });
      await check();
      expect(await runsOf(wf)).toBe(0);
      added('rec-after');
      await check();
      expect(await runsOf(wf)).toBe(1);

      // The same account again: neither its place nor what waits is touched.
      await letWait(wf, 1);
      expect((await replace(id, newKey(table('usrOmar'))).expect(200)).body.events).toBeNull();
      await app.get(TriggerReconcilerService).reconcile(wf);
      expect(await waitingFor(wf)).toBe(1);
    });

    it('never start a run as another account before its triggers are set up anew', async () => {
      const notYet = (): void => {
        const signals = app.get(TriggerSignalsService);
        jest.spyOn(signals, 'settleEach').mockResolvedValue(new Set());
        jest.spyOn(signals, 'enqueue').mockResolvedValue();
      };
      const base = await connect('airtable', newKey(table('usrNina')));
      await test(base).expect(200);
      const checks = await checking(base, 'Not yet');
      const code = await connect('github', newKey(person(1, 'nina')));
      await test(code).expect(200);
      const pushes = await listening(code, 'not-yet');
      expect((await push(pushes, 'not-yet')).status).toBe(202);
      expect(await runsOf(pushes)).toBe(1);
      added('rec-early');

      notYet();
      await agreed(base, newKey(table('usrOmar')));
      await agreed(code, newKey(person(2, 'omar')));
      await check();
      expect(await runsOf(checks)).toBe(0);
      expect((await push(pushes, 'not-yet')).status).toBeLessThan(300);
      expect(await runsOf(pushes)).toBe(1);

      jest.restoreAllMocks();
      for (const wf of [checks, pushes]) await app.get(TriggerReconcilerService).reconcile(wf);
      expect((await push(pushes, 'not-yet')).status).toBe(202);
      expect(await runsOf(pushes)).toBe(2);
      await check();
      expect(await runsOf(checks)).toBe(0);
    });

    it('that wait for a webhook stay as the same account and go as another', async () => {
      const id = await connect('github', newKey(person(1, 'nina')));
      await test(id).expect(200);
      const wf = await listening(id, 'waits');
      await letWait(wf, 2);
      await replace(id, newKey(person(1, 'nina'))).expect(200);
      expect(await waitingFor(wf)).toBe(2);
      const { body } = await agreed(id, newKey(person(2, 'omar')));
      expect(body).toMatchObject({ events: 'from_now', webhooks: { listening: 1 } });
      expect(await waitingFor(wf)).toBe(0);
      expect(await standing(wf)).toMatchObject({ thrown_away: { count: 2 } });
    });
  });

  describe('its webhooks', () => {
    it('are registered again with the new key, and the old ones deleted with it', async () => {
      const old = newKey(person(1, 'nina'));
      const id = await connect('github', old);
      const wf = await listening(id, 'again');
      const [hook] = hooksOf('again');
      expect(await standing(wf)).toMatchObject({ listening: true });

      sent = [];
      const fresh = newKey(person(1, 'nina'));
      const { body } = await replace(id, fresh).expect(200);
      expect(body.webhooks).toEqual({ ...NO_WEBHOOKS, listening: 1 });
      expect(
        sent.filter(({ url }) => url.includes('/hooks')).map(({ method, key }) => [method, key]),
      ).toEqual([
        ['DELETE', fresh],
        ['POST', fresh],
      ]);
      expect(hooksOf('again')).toHaveLength(1);
      expect(hooksOf('again')).not.toEqual([hook]);
      expect(await standing(wf)).toMatchObject({ listening: true, last_error: null });

      sent = [];
      await app.get(TriggerReconcilerService).reconcile(wf);
      expect(sent).toEqual([]);
    });

    it('listen again where the old key had run out', async () => {
      const old = newKey(person(1, 'nina'));
      const id = await connect('github', old);
      await test(id).expect(200);
      const wf = await listening(id, 'ran-out');
      keys.set(old, { status: 401, mayHook: false });
      await test(id).expect(200);
      await app.get(TriggerReconcilerService).reconcile(wf);
      expect(await standing(wf)).toMatchObject({ held_back_by_slot: true });

      const { body } = await replace(id, newKey(person(1, 'nina'))).expect(200);
      expect(body.webhooks).toEqual({ ...NO_WEBHOOKS, listening: 1 });
      expect(await standing(wf)).toMatchObject({ listening: true, held_back_by_slot: false, trouble: null });
      expect(hooksOf('ran-out')).toHaveLength(1);
    });

    it('that the new key may not register are named with the reason, and the key stays replaced', async () => {
      const id = await connect('github', newKey(person(1, 'nina')));
      const wf = await listening(id, 'no-admin');
      const weak = newKey({ ...person(1, 'nina'), mayHook: false });
      const { body } = await replace(id, weak).expect(200);
      expect(body.webhooks).toEqual({
        ...NO_WEBHOOKS,
        failed: [
          {
            workflow_id: wf,
            workflow_name: 'Watches no-admin',
            environment: 'staging',
            reason: expect.stringMatching(/admin rights|already exists/),
          },
        ],
      });
      expect(await usedKey(id)).toEqual({ value: weak });
      expect(await standing(wf)).toMatchObject({
        listening: false,
        last_error: body.webhooks.failed[0].reason,
      });

      const { body: put } = await replace(id, newKey(person(1, 'nina'))).expect(200);
      expect(put.webhooks).toEqual({ ...NO_WEBHOOKS, listening: 1 });
      expect(hooksOf('no-admin')).toHaveLength(1);
    });

    it('that the new key may not even see are kept to be deleted, and deleted with the next key that may', async () => {
      const id = await connect('github', newKey(person(1, 'nina')));
      await test(id).expect(200);
      const wf = await listening(id, 'out-of-sight');
      const [old] = hooksOf('out-of-sight');
      const { body } = await agreed(id, newKey({ ...person(2, 'omar'), seesHooks: false }));
      expect(body.webhooks.failed).toHaveLength(1);
      expect(hooksOf('out-of-sight')).toEqual([old]);
      expect(await pendingDeletes(wf)).toEqual([{ hook: old!.split('/').at(-1), refused_key_revision: 1 }]);

      expect((await agreed(id, newKey(person(1, 'nina')))).body.webhooks).toEqual({
        ...NO_WEBHOOKS,
        listening: 1,
      });
      expect(hooksOf('out-of-sight')).toHaveLength(1);
      expect(hooksOf('out-of-sight')).not.toEqual([old]);
      expect(await pendingDeletes(wf)).toEqual([]);
    });

    it('that somebody removed at the app are registered again, and nobody hears of the old one', async () => {
      const id = await connect('github', newKey(person(1, 'nina')));
      const wf = await listening(id, 'by-hand');
      const [old] = hooksOf('by-hand');
      hooks.delete(old!);
      const { body } = await replace(id, newKey(person(1, 'nina'))).expect(200);
      expect(body.webhooks).toEqual({ ...NO_WEBHOOKS, listening: 1 });
      expect(await pendingDeletes(wf)).toHaveLength(1);
      expect(await standing(wf)).toMatchObject({ listening: true, last_error: null, trouble: null });
      expect((await db.query(`SELECT 1 FROM failure_alerts WHERE workflow_id = $1`, [wf])).rows).toEqual([]);

      sent = [];
      for (let pass = 0; pass < 2; pass++) await app.get(TriggerReconcilerService).reconcile(wf);
      await app.get(TriggerReconcilerService).retriesSettled();
      expect(sent).toEqual([]);
    });

    describe('of a workflow that is switched off', () => {
      const turn = async (wf: string, on: boolean): Promise<unknown> => {
        const { body } = await as(owner, http().put(`/api/workflows/${wf}/switch`))
          .set('X-Org-Id', org)
          .send({ on })
          .expect(200);
        return (body.triggers as { environment: string }[]).find((t) => t.environment === 'staging');
      };
      const activations = async (wf: string): Promise<{ key_revision: number }[]> =>
        (
          await db.query<{ key_revision: number }>(
            `SELECT key_revision FROM runtime_trigger_activations WHERE workflow_id = $1 AND connection_id IS NOT NULL`,
            [wf],
          )
        ).rows;
      const switchedOff = async (wf: string): Promise<void> => {
        await turn(wf, false);
        await app.get(TriggerReconcilerService).reconcile(wf);
        expect(await activations(wf)).toEqual([]);
      };

      it.each([
        ['the same account', 1],
        ['another account', 2],
      ])(
        'are not set up by a new key of %s, and with that key once it is switched on',
        async (whose, person_) => {
          const repo = `off-${person_}`;
          const id = await connect('github', newKey(person(1, 'nina')));
          await test(id).expect(200);
          const off = await listening(id, repo);
          const on = await listening(id, `on-${person_}`);
          await switchedOff(off);
          expect(hooksOf(repo)).toEqual([]);

          sent = [];
          const fresh = newKey(person(person_, person_ === 1 ? 'nina' : 'omar'));
          const { body } = whose === 'the same account' ? await replace(id, fresh) : await agreed(id, fresh);
          expect(body.webhooks).toEqual({ ...NO_WEBHOOKS, listening: 1 });
          expect(await standing(on)).toMatchObject({ listening: true });
          const reconciler = app.get(TriggerReconcilerService);
          await reconciler.reconcile(off);
          await reconciler.sweepAll();
          await reconciler.reconcileStale();
          expect(sent.filter(({ url }) => url.includes(`/${repo}/`))).toEqual([]);
          expect(await activations(off)).toEqual([]);

          expect(await turn(off, true)).toMatchObject({ listening: true, trouble: null });
          expect(sent.filter(({ url }) => url.includes(`/${repo}/`))).toMatchObject([
            { method: 'POST', key: fresh },
          ]);
          expect(await activations(off)).toEqual([{ key_revision: 1 }]);
          expect((await push(off, repo)).status).toBe(202);
          expect(await runsOf(off)).toBe(1);
        },
      );

      it('are deleted with the new key where the old one no longer could, and still not set up', async () => {
        const old = newKey(person(1, 'nina'));
        const id = await connect('github', old);
        await test(id).expect(200);
        const wf = await listening(id, 'off-dead');
        const [hook] = hooksOf('off-dead');
        keys.set(old, { ...person(1, 'nina'), status: 401, mayHook: false });
        await test(id).expect(200);
        await switchedOff(wf);
        expect(hooksOf('off-dead')).toEqual([hook]);
        expect(await pendingDeletes(wf)).toHaveLength(1);

        sent = [];
        const fresh = newKey(person(1, 'nina'));
        expect((await replace(id, fresh).expect(200)).body.webhooks).toEqual(NO_WEBHOOKS);
        await app.get(TriggerReconcilerService).reconcile(wf);
        await app.get(TriggerReconcilerService).retriesSettled();
        expect(
          sent.filter(({ url }) => url.includes('/off-dead/')).map(({ method, key }) => [method, key]),
        ).toEqual([['DELETE', fresh]]);
        expect(hooksOf('off-dead')).toEqual([]);
        expect(await pendingDeletes(wf)).toEqual([]);

        await turn(wf, true);
        expect(await standing(wf)).toMatchObject({ listening: true, last_error: null, trouble: null });
        expect(hooksOf('off-dead')).toHaveLength(1);
      });
    });

    it("are counted, not named, in a workflow the person can't open", async () => {
      const id = await connect('github', newKey(person(1, 'nina')));
      const wf = await listening(id, 'left');
      await db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [org, owner.id]);
      try {
        const { body } = await replace(id, newKey({ ...person(1, 'nina'), mayHook: false })).expect(200);
        expect(body.webhooks).toEqual({ ...NO_WEBHOOKS, failed_unlisted: 1 });
        expect(JSON.stringify(body)).not.toContain(wf);
      } finally {
        await addMember(db, org, owner.id, 'owner');
      }
    });

    it('that take too long are said to be still being set up', async () => {
      const id = await connect('github', newKey(person(1, 'nina')));
      const wf = await listening(id, 'slow');
      jest.spyOn(app.get(TriggerSignalsService), 'settleEach').mockResolvedValue(new Set());
      const { body } = await replace(id, newKey(person(1, 'nina'))).expect(200);
      expect(body.webhooks).toEqual({
        ...NO_WEBHOOKS,
        setting_up: [
          { workflow_id: wf, workflow_name: 'Watches slow', environment: 'staging', reason: null },
        ],
      });
    });

    it('are registered again by the next reconcile where the service stopped right after the key was stored', async () => {
      const id = await connect('github', newKey(person(1, 'nina')));
      const wf = await listening(id, 'stopped');
      const [hook] = hooksOf('stopped');
      jest.spyOn(app.get(TriggerSignalsService), 'settleEach').mockRejectedValue(new Error('stopped'));
      const fresh = newKey(person(1, 'nina'));
      await replace(id, fresh).expect(500);
      expect(await usedKey(id)).toEqual({ value: fresh });
      expect(hooksOf('stopped')).toEqual([hook]);

      sent = [];
      await app.get(TriggerReconcilerService).reconcile(wf);
      expect(sent.map(({ key }) => key)).toEqual([fresh, fresh]);
      expect(hooksOf('stopped')).toHaveLength(1);
      expect(hooksOf('stopped')).not.toEqual([hook]);
    });
  });
});

async function eventually(holds: () => boolean): Promise<void> {
  const until = Date.now() + 5_000;
  while (!holds()) {
    if (Date.now() > until) throw new Error('it never came to that');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
