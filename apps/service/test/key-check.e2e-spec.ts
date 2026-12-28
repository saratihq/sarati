import { type INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { guardedFetch, type FetchLike } from '@sarati/actions-sdk';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { KEY_CHECK_FETCH } from '../src/connections/connections.service';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const REFUSED = 'The app refuses this key — replace it with a new one.';
const UNCHECKED = "This key couldn't be checked, because the app gave no clear answer — test it again later.";
const NOT_ASKED = "We can't check this key. The first run will show whether it works.";

type Listed = {
  id: string;
  status: string;
  status_reason: string | null;
  last_checked_at: string | null;
  checkable: boolean;
  never_checked: boolean;
};

/** A pasted key is asked about at its app: only a clear refusal marks the connection, and the key is always saved. */
describe('the check of a pasted key (e2e, apps faked at their one request)', () => {
  let app: INestApplication;
  let asked: { url: string; authorization: string | null }[] = [];
  let answer: () => Promise<Response> = () => Promise.reject(new Error('no answer set'));
  /** In the app's place, the request as it is really sent. */
  let sentFor: FetchLike | null = null;

  const answers = (status: number, data: unknown = {}): void => {
    answer = () => Promise.resolve(Response.json(data, { status }));
  };
  const appAsked: FetchLike = (url, init) => {
    if (sentFor) return sentFor(url, init);
    asked.push({
      url: String(url),
      authorization: new Headers(init?.headers).get('authorization'),
    });
    return answer();
  };

  const http = () => request(app.getHttpServer());
  const connect = async (provider: string, credential: unknown): Promise<string> =>
    (await http().post('/api/connections').send({ provider, credential }).expect(201)).body.id;
  const test = async (id: string): Promise<{ ok: boolean; status: string; detail: string }> =>
    (await http().post(`/api/connections/${id}/test`).expect(200)).body;
  const listed = async (id: string): Promise<Listed | undefined> =>
    ((await http().get('/api/connections').expect(200)).body as Listed[]).find((row) => row.id === id);

  beforeAll(async () => {
    process.env.DATABASE_URL = await createE2eDatabase(ADMIN_URL);
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'true';
    process.env.FERNET_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: () =>
          Promise.resolve({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }),
      })
      .overrideProvider(KEY_CHECK_FETCH)
      .useValue(appAsked)
      .compile();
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

  beforeEach(() => {
    asked = [];
    sentFor = null;
  });

  it('saves the key without asking, and asks its app once at a check', async () => {
    answers(200, { results: [] });
    const id = await connect('hubspot', { value: 'key-1' });
    expect(asked).toEqual([]);
    expect(await listed(id)).toMatchObject({
      status: 'active',
      status_reason: null,
      last_checked_at: null,
      never_checked: true,
    });

    expect(await test(id)).toEqual({ ok: true, status: 'active', detail: 'The app accepts this key.' });
    expect(asked).toEqual([
      { url: 'https://api.hubapi.com/crm/v3/owners?limit=1', authorization: 'Bearer key-1' },
    ]);
    expect(await listed(id)).toMatchObject({
      status: 'active',
      status_reason: null,
      last_checked_at: expect.any(String),
      never_checked: false,
    });
  });

  it('marks a key the app refuses, and takes the mark back once the app accepts it', async () => {
    const id = await connect('asana', { token: 'key-2' });
    answers(401);
    expect(await test(id)).toEqual({ ok: false, status: 'failed', detail: REFUSED });
    expect(await listed(id)).toMatchObject({ status: 'failed', status_reason: REFUSED });

    answers(200);
    expect(await test(id)).toMatchObject({ ok: true, status: 'active' });
    expect(await listed(id)).toMatchObject({ status: 'active', status_reason: null });
  });

  it.each([
    { provider: 'hubspot', reads: 'owners' },
    { provider: 'airtable', reads: 'the account it belongs to' },
  ])('leaves a $provider key that lacks a right connected, and says which', async ({ provider, reads }) => {
    const detail = `The app knows this key, but it may not read ${reads} — steps that need a right it lacks will fail.`;
    const id = await connect(provider, { value: 'key-3' });
    answers(403);
    expect(await test(id)).toEqual({ ok: false, status: 'active', detail });
    expect(await listed(id)).toMatchObject({ status: 'active', status_reason: detail });

    answers(503);
    expect(await test(id)).toEqual({ ok: false, status: 'active', detail: UNCHECKED });
    expect(await listed(id)).toMatchObject({ status: 'active', status_reason: detail });
  });

  it.each([
    { what: 'is asked too often', respond: () => Promise.resolve(Response.json({}, { status: 429 })) },
    { what: 'fails', respond: () => Promise.resolve(Response.json({}, { status: 500 })) },
    { what: 'answers with a web page', respond: () => Promise.resolve(new Response('<html></html>')) },
    { what: 'is not reached', respond: () => Promise.reject(new TypeError('fetch failed')) },
  ])('says the key is not checked when the app $what, on the connection too', async ({ respond }) => {
    const id = await connect('notion', { value: 'key-4' });
    answer = respond;
    expect(await test(id)).toEqual({ ok: false, status: 'active', detail: UNCHECKED });
    expect(asked).toHaveLength(1);
    expect(await listed(id)).toMatchObject({
      status: 'active',
      status_reason: UNCHECKED,
      last_checked_at: null,
    });

    answers(200);
    expect(await test(id)).toMatchObject({ ok: true });
    expect(await listed(id)).toMatchObject({ status_reason: null });
  });

  it.each([
    { message: 'API rate limit exceeded for user ID 1.', detail: UNCHECKED },
    {
      message: 'Resource not accessible by personal access token',
      detail:
        'The app knows this key, but it may not read the account it belongs to — steps that need a right it lacks will fail.',
    },
  ])('tells a spent request limit at GitHub from a right the key lacks: $message', async (c) => {
    const id = await connect('github', { value: 'key-23' });
    answers(403, { message: c.message });
    expect(await test(id)).toEqual({ ok: false, status: 'active', detail: c.detail });
    expect(asked).toEqual([{ url: 'https://api.github.com/user', authorization: 'Bearer key-23' }]);
  });

  it('keeps whose key it is with the connection, and answers it as the account', async () => {
    const id = await connect('github', { value: 'key-24' });
    const account = async (how = ''): Promise<unknown> =>
      (await http().get(`/api/connections/${id}/account${how}`).expect(200)).body;
    expect(await account()).toEqual({
      account: null,
      detail: "github hasn't said yet which account this is — test the connection to ask it.",
    });
    expect(asked).toEqual([]);

    const nina = { subject: 'user', id: '1', handle: 'nina', email: null, name: null };
    answers(200, { id: 1, login: 'nina' });
    await test(id);
    expect(await account()).toMatchObject({ account: nina });
    expect(asked).toHaveLength(1);

    answers(200, { id: 1, login: 'nina-renamed' });
    expect(await account('?refresh=1')).toMatchObject({ account: { ...nina, handle: 'nina-renamed' } });
    expect(asked).toHaveLength(2);
  });

  it('leaves a refused key marked when a later check learns nothing', async () => {
    const id = await connect('stripe', { value: 'key-5' });
    answers(401);
    await test(id);
    const before = await listed(id);
    answers(500);
    expect(await test(id)).toEqual({ ok: false, status: 'failed', detail: UNCHECKED });
    expect(await listed(id)).toEqual(before);
  });

  it.each([
    { was: 'failed', says: 200, leaves: { status: 'active', status_reason: null } },
    { was: 'active', says: 401, leaves: { status: 'failed', status_reason: REFUSED } },
    { was: 'active', says: 503, leaves: { status: 'active', status_reason: UNCHECKED } },
  ])(
    'takes the $says of a check though the last is dated ahead of the clock',
    async ({ was, says, leaves }) => {
      const id = await connect('notion', { value: 'key-17' });
      await app
        .get(DataSource)
        .query(
          `UPDATE connections SET status = $2, last_checked_at = now() + interval '1 day' WHERE id = $1`,
          [id, was],
        );
      answers(says);
      await test(id);
      expect(await listed(id)).toMatchObject(leaves);
    },
  );

  it.each([
    { provider: 'openai', credential: { value: 'key-6' }, why: 'its app has no read for it' },
    { provider: 'jira', credential: { username: 'a', password: 'b' }, why: 'its address is on the step' },
    { provider: 'hubspot', credential: { note: 'no key' }, why: 'no key is in it' },
    { provider: 'an-app-without-steps', credential: { value: 'key-7' }, why: 'we have no steps for it' },
  ])('never says a key works, nor that it was checked, where $why', async ({ provider, credential }) => {
    const id = await connect(provider, credential);
    expect(await test(id)).toEqual({ unchecked: true, ok: false, status: 'active', detail: NOT_ASKED });
    expect(asked).toEqual([]);
    expect(await listed(id)).toMatchObject({ status: 'active', status_reason: null, last_checked_at: null });
  });

  it('takes the mark off a key nobody can ask about once it can be read again', async () => {
    const id = await connect('openai', { value: 'key-20' });
    await app
      .get(DataSource)
      .query(`UPDATE connections SET status = 'failed', status_reason = 'unreadable' WHERE id = $1`, [id]);
    expect(await test(id)).toMatchObject({ unchecked: true, status: 'active' });
    expect(await listed(id)).toMatchObject({ status: 'active', status_reason: null });
  });

  it.each([
    { provider: 'hubspot', checkable: true, why: 'its app has a read for it' },
    { provider: 'github', checkable: true, why: 'it has a read of our own for it' },
    { provider: 'openai', checkable: false, why: 'its app has no read for it' },
    { provider: 'an-app-without-steps', checkable: false, why: 'we have no steps for it' },
  ])('lists a key for $provider as checkable: $checkable, as $why', async ({ provider, checkable }) => {
    const { body } = await http()
      .post('/api/connections')
      .send({ provider, credential: { value: 'key-21' } })
      .expect(201);
    expect(body).toMatchObject({ checkable, never_checked: checkable });
    expect(await listed(body.id)).toMatchObject({ checkable, never_checked: checkable });
  });

  it('lists a key as checkable where a step of ours asks whose account it is', async () => {
    const id = await connect('github', { value: 'key-22' });
    await app.get(DataSource).query(`UPDATE connections SET provider = 'gmail' WHERE id = $1`, [id]);
    expect(await listed(id)).toMatchObject({ checkable: true, never_checked: true });

    await app
      .get(DataSource)
      .query(`UPDATE connections SET account = $2 WHERE id = $1`, [
        id,
        { subject: 'user', email: 'nina@example.com' },
      ]);
    expect(await listed(id)).toMatchObject({ last_checked_at: null, never_checked: false });
  });

  /** Puts `credential` in the place of the one kept for `id`, as an earlier release wrote it. */
  const keptAs = async (id: string, credential: string): Promise<void> => {
    const { EncryptionService } = await import('../src/common/crypto/encryption.service');
    await app
      .get(DataSource)
      .query(`UPDATE connections SET credential = $2 WHERE id = $1`, [
        id,
        app.get(EncryptionService).encryptToken(credential),
      ]);
  };

  it('asks for a new key instead of one with half a character in it, which no request can carry', async () => {
    const id = await connect('hubspot', { value: 'key-\ud83d' });
    // Were it sent, it would meet the suite's block on other hosts, which reads as not checked.
    sentFor = guardedFetch;
    expect(await test(id)).toEqual({ ok: false, status: 'failed', detail: REFUSED });
    expect(await listed(id)).toMatchObject({ status: 'failed', status_reason: REFUSED });
  });

  it('says the key is not checked for one an earlier release kept with half a character, instead of failing', async () => {
    const id = await connect('hubspot', { value: 'key-15' });
    await keptAs(id, JSON.stringify({ value: 'key-\ud83d' }));
    answers(200);
    const warned = jest.spyOn(Logger.prototype, 'warn').mockClear();
    expect(await test(id)).toEqual({ ok: false, status: 'active', detail: UNCHECKED });
    expect(warned.mock.calls.map(([line]: unknown[]) => line)).toEqual([
      `Connection ${id} (hubspot): the check of its key broke off with URIError`,
    ]);
    expect(asked).toEqual([]);
    expect(await listed(id)).toMatchObject({ status: 'active', status_reason: UNCHECKED });
  });

  it('reads a key stored as bare text, as older releases may have', async () => {
    const id = await connect('hubspot', { value: 'key-8' });
    await keptAs(id, 'bare-key');
    answers(200);
    expect(await test(id)).toMatchObject({ ok: true, status: 'active' });
    expect(asked[0]?.authorization).toBe('Bearer bare-key');
  });

  describe('two checks at once', () => {
    /** Starts a check and hands back how its app answers, once it was asked. */
    const started = async <T>(run: () => Promise<T>) => {
      const asks = asked.length;
      let says: (status: number) => void = () => undefined;
      const said = new Promise<Response>((resolve) => {
        says = (status) => resolve(Response.json({}, { status }));
      });
      answer = () => said;
      const result = run();
      await eventually(() => asked.length > asks);
      return { result, says };
    };

    it.each([
      { first: 200, later: 401, stands: { ok: false, status: 'failed', detail: REFUSED }, reason: REFUSED },
      { first: 503, later: 401, stands: { ok: false, status: 'failed', detail: UNCHECKED }, reason: REFUSED },
      {
        first: 401,
        later: 200,
        stands: { ok: true, status: 'active', detail: 'A check made since found it working.' },
        reason: null,
      },
      { first: 503, later: 200, stands: { ok: false, status: 'active', detail: UNCHECKED }, reason: null },
    ])(
      'keep the word of the one asked last: $later, though the $first of the first comes after it',
      async ({ first, later, stands, reason }) => {
        const id = await connect('notion', { value: 'key-9' });
        const slow = await started(() => test(id));
        const quick = await started(() => test(id));
        quick.says(later);
        await quick.result;
        const after = await listed(id);
        expect(after?.status_reason).toBe(reason);

        slow.says(first);
        expect(await slow.result).toEqual(stands);
        expect(await listed(id)).toEqual(after);
      },
    );

    it('keep the word of the one asked last though the first wrote after it asked', async () => {
      const id = await connect('notion', { value: 'key-16' });
      const first = await started(() => test(id));
      const later = await started(() => test(id));
      first.says(200);
      await first.result;
      later.says(401);
      expect(await later.result).toEqual({ ok: false, status: 'failed', detail: REFUSED });
      expect(await listed(id)).toMatchObject({ status: 'failed', status_reason: REFUSED });
    });

    it('take the word of the first where the later one learnt nothing', async () => {
      const id = await connect('notion', { value: 'key-10' });
      const slow = await started(() => test(id));
      const quick = await started(() => test(id));
      quick.says(503);
      await quick.result;
      slow.says(401);
      expect(await slow.result).toEqual({ ok: false, status: 'failed', detail: REFUSED });
      expect(await listed(id)).toMatchObject({ status: 'failed', status_reason: REFUSED });
    });

    it('keep it when both write at the same moment', async () => {
      const id = await connect('notion', { value: 'key-11' });
      const slow = await started(() => test(id));
      const quick = await started(() => test(id));
      const db = app.get(DataSource);
      const waiting = async (): Promise<number> =>
        (
          await db.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'UPDATE connections%'`,
          )
        )[0].n;
      await db.transaction(async (held) => {
        await held.query(`SELECT 1 FROM connections WHERE id = $1 FOR UPDATE`, [id]);
        quick.says(401);
        await eventually(async () => (await waiting()) === 1);
        slow.says(200);
        await eventually(async () => (await waiting()) === 2);
      });
      await Promise.all([quick.result, slow.result]);
      expect(await listed(id)).toMatchObject({ status: 'failed', status_reason: REFUSED });
    });

    it.each([200, 503])(
      'find nothing where the connection was deleted before the app said %d',
      async (status) => {
        const id = await connect('notion', { value: 'key-12' });
        const check = await started(async () => {
          await http().post(`/api/connections/${id}/test`).expect(404);
        });
        await http().delete(`/api/connections/${id}`).expect(200);
        check.says(status);
        await check.result;
      },
    );
  });

  it.each([
    {
      what: 'an odd list of errors from Intercom',
      provider: 'intercom',
      key: 'key-14',
      errors: [null],
      broke: 'TypeError',
    },
    {
      what: 'an odd list of errors from Linear',
      provider: 'linear',
      key: 'key-15',
      errors: [null],
      broke: 'TypeError',
    },
  ])(
    'says the key is not checked for $what, instead of failing',
    async ({ provider, key, errors, broke }) => {
      const id = await connect(provider, { value: key });
      answers(200, { errors });
      const warned = jest.spyOn(Logger.prototype, 'warn').mockClear();
      expect(await test(id)).toEqual({ ok: false, status: 'active', detail: UNCHECKED });
      expect(warned.mock.calls.map(([line]: unknown[]) => line)).toEqual([
        `Connection ${id} (${provider}): the check of its key broke off with ${broke}`,
      ]);
      expect(await listed(id)).toMatchObject({ status: 'active', status_reason: UNCHECKED });
    },
  );
});

async function eventually(holds: () => boolean | Promise<boolean>): Promise<void> {
  const until = Date.now() + 5_000;
  while (!(await holds())) {
    if (Date.now() > until) throw new Error('it never came to that');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
