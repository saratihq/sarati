import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import type { FetchLike } from '@sarati/actions-sdk';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ConnectionsService, KEY_CHECK_FETCH } from '../src/connections/connections.service';
import { SDK_ACTIONS_FETCH } from '../src/providers/sdk-actions.provider';
import { SDK_WEBHOOK_FETCH } from '../src/providers/sdk-webhook.provider';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { TriggerSignalsService } from '../src/triggers/trigger-signals.service';
import { type Account, addMember, insertAccount } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'an-e2e-secret-key-for-replaced-keys';
const REFUSED = 'The app refuses this key — replace it with a new one.';
const UNCHECKED = "This key couldn't be checked, because the app gave no clear answer — test it again later.";
const NOT_ASKED = "We can't check this key. The first run will show whether it works.";
const NO_WEBHOOKS = { listening: 0, failed: [], failed_unlisted: 0, setting_up: [], setting_up_unlisted: 0 };

/** What an app says of a key: its answer to the check, and whether the key may change webhooks. */
interface Key {
  status?: number;
  says?: unknown;
  mayHook?: boolean;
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
    if (!pathname.includes('/hooks')) return Response.json([{ number: 1, title: `seen by ${keyIn(init)}` }]);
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

  /** A workflow live in staging that listens to pushes of `repo` as that environment's GitHub account, `id`. */
  const listening = async (id: string, repo: string): Promise<string> => {
    await as(owner, http().put(`/api/environments/${staging}/slots/github`))
      .set('X-Org-Id', org)
      .send({ connection_id: id })
      .expect(200);
    const flow = doc(`Watches ${repo}`, [
      node({ ...PUSH, parameters: { owner: 'e2e', repo }, metadata: { trigger: true } }),
      node({ id: 'say', name: 'Say', node_type: 'text.concat', parameters: { texts: ['pushed'] } }),
    ]);
    const deployed = await as(owner, http().post('/api/deploy'))
      .set('X-Org-Id', org)
      .send({ workflow_json: flow })
      .expect(201);
    const wf = deployed.body.workflow_id as string;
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
    answersAfter = Promise.resolve();
  });
  afterEach(() => jest.restoreAllMocks());

  it('goes on under the same id and name, and the next step of a workflow signs in with the new key', async () => {
    const old = newKey(person(1, 'nina'));
    const id = await connect('github', old);
    const flow = doc('Reads issues', [
      node({ id: 'start', name: 'Start', node_type: 'orchestr:manual', metadata: { trigger: true } }),
      node({
        id: 'list',
        name: 'List',
        node_type: 'github.list_repository_issues',
        parameters: { owner: 'e2e', repo: 'steps', connectionId: id },
      }),
      node({
        id: 'who',
        name: 'Who',
        node_type: 'github.list_repository_issues',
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
      detail: null,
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
    for (const more of [{}, { unchecked: true }, { unchecked: true, account_id: 'w-1' }]) {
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
    expect((await replace(id, fresh).expect(409)).body).toMatchObject({ code: 'KEY_UNCHECKED' });
    expect(await row(id)).toEqual(before);

    const { body } = await replace(id, fresh, { unchecked: true }).expect(200);
    expect(body).toMatchObject({
      detail: UNCHECKED,
      connection: { status: 'active', status_reason: UNCHECKED, last_checked_at: null, account: null },
    });
    expect(await usedKey(id)).toEqual({ value: fresh });
  });

  it('takes a key that lacks a right, and says which', async () => {
    const id = await connect('hubspot', newKey());
    const { body } = await replace(id, newKey({ status: 403 })).expect(200);
    const lacks =
      'The app knows this key, but it may not read owners — steps that need a right it lacks will fail.';
    expect(body).toMatchObject({ detail: lacks, connection: { status: 'active', status_reason: lacks } });
  });

  it("takes a key of an app that can't be asked, and says so", async () => {
    const id = await connect('openai', newKey());
    const fresh = newKey();
    const { body } = await replace(id, fresh).expect(200);
    expect(body).toMatchObject({
      detail: NOT_ASKED,
      connection: { status: 'active', status_reason: null, last_checked_at: null },
    });
    expect(sent).toEqual([]);
    expect(await usedKey(id)).toEqual({ value: fresh });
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
        const { body } = await replace(connection, newKey(now), { account_id: id }).expect(422);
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
        for (const more of [{}, { account_id: 'somebody-else' }, { unchecked: true }]) {
          const { body } = await replace(connection, fresh, more).expect(409);
          expect(body).toMatchObject({ code: 'CONFIRM_ACCOUNT', account: { id: c.id }, was: before.account });
        }
        expect(await row(connection)).toEqual(before);

        const { body } = await replace(connection, fresh, { account_id: c.id }).expect(200);
        expect(body.connection.account).toMatchObject({ id: c.id });
        expect(await usedKey(connection)).toEqual({ value: fresh });
      },
    );

    it('is told alone where the old one can no longer be asked, and beside the old one where it still can', async () => {
      const lost = await connect('notion', newKey({ status: 401 }));
      await test(lost).expect(200);
      const told = await replace(lost, newKey(notionOf('w-9', 'Nine'))).expect(409);
      expect(told.body).toEqual({
        detail: 'This key belongs to Nine (w-9)',
        code: 'CONFIRM_ACCOUNT',
        account: expect.objectContaining({ subject: 'workspace', id: 'w-9', name: 'Nine' }),
        was: null,
      });

      const neverAsked = await connect('notion', newKey(notionOf('w-1', 'Acme')));
      await replace(neverAsked, newKey(notionOf('w-1', 'Acme'))).expect(200);
      const { body } = await replace(neverAsked, newKey(notionOf('w-2', 'Other'))).expect(422);
      expect(body.detail).toBe(
        'This key belongs to Other (w-2), and this connection to Acme (w-1) — connect it as a new one instead',
      );
    });
  });

  it('is only for the person whose connection it is, for a pasted key, and for a key', async () => {
    const id = await connect('notion', newKey(notionOf('w-1', 'Acme')));
    const before = await row(id);
    const fresh = newKey(notionOf('w-1', 'Acme'));
    await replace(id, fresh, {}, other).expect(404);
    await http()
      .post(`/api/connections/${id}/key`)
      .send({ credential: { value: fresh } })
      .expect(401);
    const reads = await insertApiKey(db, owner.id, owner.personalOrg, { scopes: ['connection:read'] });
    await replace(id, fresh, {}, reads).expect(403);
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
    for (const status of [401, 503]) {
      const old = newKey({ status });
      const id = await connect('stripe', old);
      let answer = (): void => undefined;
      answersAfter = new Promise<void>((resolve) => (answer = resolve));
      const late = test(id).then((r) => r);
      await eventually(() => sent.some(({ key }) => key === old));
      answersAfter = Promise.resolve();
      await replace(id, newKey()).expect(200);
      const after = await row(id);
      answer();
      await late;
      expect(await row(id)).toEqual(after);
      sent = [];
    }
  });

  it('lets one of two replacements at once through, and tells the other', async () => {
    const id = await connect('stripe', newKey());
    const [first, second] = [newKey(), newKey()];
    let answer = (): void => undefined;
    answersAfter = new Promise<void>((resolve) => (answer = resolve));
    const both = [first, second].map((key) => replace(id, key).then((r) => r));
    await eventually(() => sent.length === 2);
    answer();
    const answers = await Promise.all(both);
    expect(answers.map(({ status }) => status).sort((a, b) => a - b)).toEqual([200, 409]);
    expect(answers.find(({ status }) => status === 409)!.body).toMatchObject({ code: 'KEY_CHANGED' });
    expect(await usedKey(id)).toEqual({ value: answers[0]!.status === 200 ? first : second });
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
      const wf = await listening(id, 'ran-out');
      keys.set(old, { status: 401, mayHook: false });
      await test(id).expect(200);
      await app.get(TriggerReconcilerService).reconcile(wf);
      expect(await standing(wf)).toMatchObject({ held_back_by_slot: true });

      const { body } = await replace(id, newKey(person(1, 'nina')), { account_id: '1' }).expect(200);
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
      jest.spyOn(app.get(TriggerSignalsService), 'settleAll').mockResolvedValue(new Set());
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
      jest.spyOn(app.get(TriggerSignalsService), 'settleAll').mockRejectedValue(new Error('stopped'));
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
