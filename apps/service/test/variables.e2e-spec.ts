import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { TEAM_SCOPES } from '../src/auth/scopes';
import { configureApp } from '../src/bootstrap';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { addMember, insertAccount, type Account } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { listenOnLoopback } from './support/listen';
import { bounded, lockProbes } from './support/lock-probes';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const SECRET_KEY = 'an-e2e-secret-key-for-variables-sessions';

interface Recorded {
  actor_user_id: string;
  actor_type: string;
  payload: Record<string, unknown>;
}

describe("a workspace's variables (e2e, isolated DB)", () => {
  let app: INestApplication;
  let db: Client;
  let owner: Account;
  let admin: Account;
  let member: Account;
  let stranger: Account;
  let n = 0;

  /** A workspace of the owner's with an admin and a member, and its environments' ids by name. */
  interface Team {
    org: string;
    env: Record<string, string>;
  }

  const { holdQuery, lockWaiters } = lockProbes(
    () => app,
    () => db,
  );

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (token: string, org: string, r: request.Test): request.Test =>
    r.set('Authorization', `Bearer ${token}`).set('X-Org-Id', org);
  const read = (token: string, org: string): request.Test => as(token, org, http().get('/api/variables'));
  const add = (token: string, org: string, body: object): request.Test =>
    as(token, org, http().post('/api/variables')).send(body);
  const change = (token: string, org: string, name: string, body: object): request.Test =>
    as(token, org, http().patch(`/api/variables/${name}`)).send(body);
  const remove = (token: string, org: string, name: string): request.Test =>
    as(token, org, http().delete(`/api/variables/${name}`));

  const team = async (): Promise<Team> => {
    const org = (await app.get(OrgManagementService).createOrg(owner.id, `Acme ${++n}`)).id;
    await addMember(db, org, admin.id, 'admin');
    await addMember(db, org, member.id, 'member');
    const { rows } = await db.query<{ id: string; name: string }>(
      `SELECT id, name FROM environments WHERE org_id = $1`,
      [org],
    );
    return { org, env: Object.fromEntries(rows.map(({ id, name }) => [name, id])) };
  };

  const recorded = async (name: string, org: string | null): Promise<Recorded[]> =>
    (
      await db.query<Recorded>(
        `SELECT actor_user_id, actor_type, payload FROM domain_events
          WHERE type = 'environment.value_changed' AND subject_id = $1 AND org_id IS NOT DISTINCT FROM $2
          ORDER BY created_at, id`,
        [name, org],
      )
    ).rows;

  beforeAll(async () => {
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    process.env.DATABASE_URL = url;
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    owner = await insertAccount(db, 'owner', SECRET_KEY);
    admin = await insertAccount(db, 'admin', SECRET_KEY);
    member = await insertAccount(db, 'member', SECRET_KEY);
    stranger = await insertAccount(db, 'stranger', SECRET_KEY);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('holds one value in each environment and one under Default, where an empty text is a value and "not set" is none', async () => {
    const { org, env } = await team();
    const channel = {
      name: 'channel',
      type: 'text',
      default_value: '#test',
      values: { [env.production!]: '#sales', [env.staging!]: '' },
    };
    expect((await add(owner.session, org, channel).expect(201)).body).toEqual(channel);
    await add(admin.session, org, { name: 'vip_limit', type: 'number', values: { [env.uat!]: 0 } }).expect(
      201,
    );
    await add(admin.session, org, { name: 'send', type: 'boolean', default_value: false }).expect(201);

    expect((await read(member.session, org).expect(200)).body).toEqual({
      variables: [
        channel,
        { name: 'send', type: 'boolean', default_value: false, values: {} },
        { name: 'vip_limit', type: 'number', default_value: null, values: { [env.uat!]: 0 } },
      ],
    });
  });

  it("takes an environment's id in capitals too", async () => {
    const { org, env } = await team();
    const [production, staging] = [env.production!, env.staging!];
    const shouted = { [production.toUpperCase()]: '#sales' };
    const added = await add(owner.session, org, { name: 'channel', type: 'text', values: shouted }).expect(
      201,
    );
    expect(added.body.values).toEqual({ [production]: '#sales' });
    const values = { [production.toUpperCase()]: null, [staging.toUpperCase()]: '#test' };
    const changed = await change(owner.session, org, 'channel', { values }).expect(200);
    expect(changed.body.values).toEqual({ [staging]: '#test' });
  });

  it('changes each value named and no other; null takes one away', async () => {
    const { org, env } = await team();
    const { production, staging, uat } = env;
    await add(owner.session, org, {
      name: 'channel',
      type: 'text',
      default_value: '#test',
      values: { [production!]: '#sales', [staging!]: '#staging' },
    }).expect(201);
    const changed = await change(admin.session, org, 'channel', {
      values: { [production!]: null, [uat!]: '#uat' },
    }).expect(200);
    const expected = {
      name: 'channel',
      type: 'text',
      default_value: '#test',
      values: { [staging!]: '#staging', [uat!]: '#uat' },
    };
    expect(changed.body).toEqual(expected);
    await change(admin.session, org, 'channel', { default_value: null }).expect(200);
    expect((await read(owner.session, org)).body.variables).toEqual([{ ...expected, default_value: null }]);
  });

  it('everyone in the workspace reads them, only an owner or admin changes them, and its keys do neither', async () => {
    const { org } = await team();
    await add(owner.session, org, { name: 'channel', type: 'text', default_value: '#test' }).expect(201);
    const changes = (token: string): request.Test[] => [
      add(token, org, { name: 'other', type: 'text' }),
      change(token, org, 'channel', { default_value: '#mine' }),
      remove(token, org, 'channel'),
    ];
    const before = [{ name: 'channel', type: 'text', default_value: '#test', values: {} }];
    for (const token of [owner.session, admin.session, member.session]) {
      expect((await read(token, org).expect(200)).body.variables).toEqual(before);
    }
    for (const sent of changes(member.session)) {
      expect((await sent.expect(403)).body.detail).toBe('Only owners and admins can manage variables');
    }
    const key = await insertApiKey(db, owner.id, org, { scopes: Object.keys(TEAM_SCOPES) });
    for (const sent of [read(key, org), ...changes(key)]) {
      const { body } = await sent.expect(403);
      expect(body.code).toBe('closed_to_team_keys');
      expect(JSON.stringify(body)).not.toMatch(/channel|#test/);
    }
    expect((await read(owner.session, org)).body.variables).toEqual(before);
    await change(admin.session, org, 'channel', { default_value: '#live' }).expect(200);
  });

  it("a personal workspace's key reads them with workflow:read and changes them with workflow:deploy", async () => {
    const org = owner.personalOrg;
    await add(owner.session, org, { name: 'channel', type: 'text', default_value: '#test' }).expect(201);
    const key = (scope: string): Promise<string> => insertApiKey(db, owner.id, org, { scopes: [scope] });
    const [reading, calling, deploying] = [
      await key('workflow:read'),
      await key('workflow:invoke'),
      await key('workflow:deploy'),
    ];

    expect((await read(reading, org).expect(200)).body.variables).toHaveLength(1);
    for (const token of [calling, deploying]) {
      const refused = await read(token, org).expect(403);
      expect(JSON.stringify(refused.body)).not.toContain('channel');
    }
    for (const token of [reading, calling]) {
      const answers = [
        await add(token, org, { name: 'other', type: 'text' }),
        await change(token, org, 'channel', { default_value: '#mine' }),
        await remove(token, org, 'channel'),
      ];
      for (const { status, body } of answers) {
        expect([status, body.detail]).toEqual([403, expect.stringContaining('workflow:deploy')]);
      }
    }
    expect((await read(owner.session, org)).body.variables).toEqual([
      { name: 'channel', type: 'text', default_value: '#test', values: {} },
    ]);
    await change(deploying, org, 'channel', { default_value: '#live' }).expect(200);
    expect((await recorded('channel', org)).at(-1)).toMatchObject({
      actor_user_id: owner.id,
      actor_type: 'api_key',
      payload: { from: '#test', to: '#live' },
    });
  });

  it('someone removed from the workspace, and someone never in it, reads and changes none', async () => {
    const { org } = await team();
    await add(owner.session, org, { name: 'channel', type: 'text', default_value: '#test' }).expect(201);
    const key = await insertApiKey(db, member.id, org, { scopes: ['workflow:view'] });
    await read(member.session, org).expect(200);
    await as(owner.session, org, http().delete(`/api/orgs/${org}/members/${member.id}`)).expect(200);

    for (const [token, status] of [
      [member.session, 403],
      [key, 401],
      [stranger.session, 403],
    ] as const) {
      const answers = [
        await read(token, org),
        await change(token, org, 'channel', { default_value: 'x' }),
        await remove(token, org, 'channel'),
      ];
      for (const refused of answers) {
        expect(refused.status).toBe(status);
        expect(JSON.stringify(refused.body)).not.toMatch(/channel|#test/);
      }
    }
  });

  it("keeps workspaces apart: another one's environment and variable aren't found, and one name is free in each", async () => {
    const [a, b] = [await team(), await team()];
    await add(owner.session, a.org, { name: 'channel', type: 'text', default_value: 'a' }).expect(201);
    await change(owner.session, b.org, 'channel', { default_value: 'b' }).expect(404);
    await remove(owner.session, b.org, 'channel').expect(404);
    for (const id of [a.env.production!, 'not-an-id']) {
      const refused = await add(owner.session, b.org, { name: 'limit', type: 'number', values: { [id]: 1 } });
      expect([refused.status, refused.body.detail]).toEqual([404, 'Environment not found']);
    }
    await add(owner.session, b.org, { name: 'channel', type: 'text', default_value: 'b' }).expect(201);
    expect((await read(owner.session, a.org)).body.variables).toEqual([
      { name: 'channel', type: 'text', default_value: 'a', values: {} },
    ]);
  });

  it('refuses a name or value it can not hold, saying where, and saves nothing of that request', async () => {
    const { org, env } = await team();
    const values = { [env.production!]: 'x', [env.staging!]: 'y'.repeat(1_001) };
    const refusals: Array<[object | string, string]> = [
      [{ name: 'Channel', type: 'text' }, 'starts with a small letter'],
      [{ name: 'a'.repeat(51), type: 'text' }, '50 characters at most'],
      [{ name: 'limit', type: 'date' }, 'type must be one of'],
      [{ name: 'limit', type: 'number', default_value: '5' }, 'The value for Default must be a number.'],
      ['{"name":"limit","type":"number","default_value":1e999}', 'The value for Default must be a number.'],
      [
        '{"name":"limit","type":"number","default_value":12345678901234567890}',
        'The value for Default is too long to be kept exactly. Use a text for it.',
      ],
      [{ name: 'channel', type: 'text', values }, 'The value for staging can have at most 1000 characters'],
    ];
    for (const [body, why] of refusals) {
      const refused = await as(owner.session, org, http().post('/api/variables'))
        .set('Content-Type', 'application/json')
        .send(body);
      expect([refused.status, JSON.stringify(refused.body.detail)]).toEqual([
        expect.any(Number),
        expect.stringContaining(why),
      ]);
      expect([400, 422]).toContain(refused.status);
    }
    expect((await read(owner.session, org)).body.variables).toEqual([]);

    await add(owner.session, org, { name: 'channel', type: 'text', default_value: 'x' }).expect(201);
    const taken = await add(owner.session, org, { name: 'channel', type: 'number' }).expect(409);
    expect(taken.body.detail).toBe("This workspace already has a variable named 'channel'");
    await change(owner.session, org, 'channel', { default_value: 'z', values: { [env.uat!]: 5 } }).expect(
      400,
    );
    expect((await read(owner.session, org)).body.variables[0].default_value).toBe('x');
    expect(await recorded('channel', org)).toHaveLength(1);
  });

  it('keeps a value with a character the database refuses, with \ufffd in its place', async () => {
    const { org, env } = await team();
    const broken = { default_value: 'a\0b', values: { [env.production!]: 'half \ud83d' } };
    await add(owner.session, org, { name: 'channel', type: 'text', ...broken }).expect(201);
    expect((await read(owner.session, org)).body.variables).toEqual([
      { name: 'channel', type: 'text', default_value: 'a�b', values: { [env.production!]: 'half �' } },
    ]);
  });

  it('two people adding the hundredth variable at once: one gets it, the other hears the limit', async () => {
    const { org } = await team();
    await db.query(
      `INSERT INTO workspace_vars (org_id, name, type) SELECT $1, 'v' || i, 'text' FROM generate_series(1, 99) i`,
      [org],
    );
    const hold = bounded(holdQuery(/^INSERT INTO workspace_vars /, 'after'), 'the first add');
    try {
      const first = add(owner.session, org, { name: 'first', type: 'text' }).then((r) => r);
      await hold.arrived;
      const second = add(admin.session, org, { name: 'second', type: 'text' }).then((r) => r);
      await lockWaiters(1, { until: second });
      hold.release();
      expect((await first).status).toBe(201);
      const refused = await second;
      expect([refused.status, refused.body.detail]).toEqual([
        409,
        'A workspace can have at most 100 variables — delete one first',
      ]);
    } finally {
      hold.restore();
    }
    await remove(owner.session, org, 'v1').expect(200);
    await add(admin.session, org, { name: 'second', type: 'text' }).expect(201);
  });

  it('two changes of one value at once: the later is recorded as following the earlier', async () => {
    const { org } = await team();
    await add(owner.session, org, { name: 'channel', type: 'text', default_value: 'one' }).expect(201);
    const hold = bounded(holdQuery(/^UPDATE workspace_vars /, 'after'), 'the first change');
    try {
      const first = change(owner.session, org, 'channel', { default_value: 'two' }).then((r) => r);
      await hold.arrived;
      const second = change(admin.session, org, 'channel', { default_value: 'three' }).then((r) => r);
      await lockWaiters(1, { until: second });
      hold.release();
      expect([(await first).status, (await second).status]).toEqual([200, 200]);
    } finally {
      hold.restore();
    }
    expect((await recorded('channel', org)).map(({ payload }) => [payload.from, payload.to])).toEqual([
      [null, 'one'],
      ['one', 'two'],
      ['two', 'three'],
    ]);
  });

  it('a value set in an environment that is being deleted waits for the delete and answers 404', async () => {
    const { org, env } = await team();
    await add(owner.session, org, { name: 'channel', type: 'text' }).expect(201);
    const hold = bounded(holdQuery(/^DELETE FROM environments /, 'after'), 'the environment delete');
    try {
      const gone = as(owner.session, org, http().delete(`/api/environments/${env.staging!}`)).then((r) => r);
      await hold.arrived;
      const late = change(admin.session, org, 'channel', { values: { [env.staging!]: 'x' } }).then((r) => r);
      await lockWaiters(1, { until: late });
      hold.release();
      expect([(await gone).status, (await late).status]).toEqual([200, 404]);
    } finally {
      hold.restore();
    }
  });

  it('records who changed which value from what to what, and a value set to what it was not at all', async () => {
    const { org, env } = await team();
    const production = env.production!;
    await add(owner.session, org, { name: 'channel', type: 'text', values: { [production]: '' } }).expect(
      201,
    );
    await change(admin.session, org, 'channel', { default_value: null, values: { [production]: '' } }).expect(
      200,
    );
    await change(admin.session, org, 'channel', {
      default_value: '#a',
      values: { [production]: null },
    }).expect(200);
    const at = { name: 'channel', environment_id: production, environment: 'production' };
    // The last two are of one request, so of one moment.
    const records = await recorded('channel', org);
    expect(records).toHaveLength(3);
    expect(records).toEqual(
      expect.arrayContaining([
        { actor_user_id: owner.id, actor_type: 'user', payload: { ...at, from: null, to: '' } },
        {
          actor_user_id: admin.id,
          actor_type: 'user',
          payload: { name: 'channel', environment_id: null, environment: 'Default', from: null, to: '#a' },
        },
        { actor_user_id: admin.id, actor_type: 'user', payload: { ...at, from: '', to: null } },
      ]),
    );
  });

  it("deleting a variable takes its values out of its records, not another's, and keeps who and when", async () => {
    const { org } = await team();
    await add(owner.session, org, { name: 'password', type: 'text', default_value: 'hunter2' }).expect(201);
    await change(admin.session, org, 'password', { default_value: 'hunter3' }).expect(200);
    await add(owner.session, org, { name: 'channel', type: 'text', default_value: '#test' }).expect(201);
    expect((await remove(admin.session, org, 'password').expect(200)).body).toEqual({ removed: true });

    const at = { name: 'password', environment_id: null, environment: 'Default' };
    expect(await recorded('password', org)).toEqual([
      { actor_user_id: owner.id, actor_type: 'user', payload: at },
      { actor_user_id: admin.id, actor_type: 'user', payload: at },
      { actor_user_id: admin.id, actor_type: 'user', payload: { name: 'password', deleted: true } },
    ]);
    expect((await recorded('channel', org))[0]!.payload).toMatchObject({ to: '#test' });
    await remove(admin.session, org, 'password').expect(404);
  });

  it("an environment's delete takes its values with it, and a workspace's takes every value out of the records it leaves", async () => {
    const { org, env } = await team();
    await add(owner.session, org, {
      name: 'secretish',
      type: 'text',
      default_value: 'kept',
      values: { [env.staging!]: 'gone' },
    }).expect(201);
    await as(owner.session, org, http().delete(`/api/environments/${env.staging!}`)).expect(200);
    expect((await read(owner.session, org)).body.variables).toEqual([
      { name: 'secretish', type: 'text', default_value: 'kept', values: {} },
    ]);
    await as(owner.session, org, http().delete(`/api/orgs/${org}`)).expect(200);
    const left = await recorded('secretish', null);
    expect(left).toHaveLength(2);
    for (const { payload } of left)
      expect(Object.keys(payload).sort()).toEqual(['environment', 'environment_id', 'name']);
    const { rows } = await db.query(`SELECT 1 FROM workspace_vars WHERE org_id = $1`, [org]);
    expect(rows).toEqual([]);
  });
});
