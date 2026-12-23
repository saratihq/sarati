import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import type { FetchLike } from '@sarati/actions-sdk';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { KEY_CHECK_FETCH } from '../src/connections/connections.service';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const REFUSED = 'The app refuses this key — connect again with a new one.';
const UNCHECKED = "This key couldn't be checked, because the app gave no clear answer — test it again later.";
const STORED = 'The API key is stored and readable; it is verified with the provider when a step runs.';

type Listed = { id: string; status: string; status_reason: string | null; last_checked_at: string | null };

/** A pasted key is asked about at its app: only a clear refusal marks the connection, and the key is always saved. */
describe('the check of a pasted key (e2e, apps faked at their one request)', () => {
  let app: INestApplication;
  let asked: { url: string; authorization: string | null }[] = [];
  let answer: () => Promise<Response> = () => Promise.reject(new Error('no answer set'));

  const answers = (status: number, data: unknown = {}): void => {
    answer = () => Promise.resolve(Response.json(data, { status }));
  };
  const appAsked: FetchLike = (url, init) => {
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
  });

  it('saves the key without asking, and asks its app once at a check', async () => {
    answers(200, { results: [] });
    const id = await connect('hubspot', { value: 'key-1' });
    expect(asked).toEqual([]);
    expect(await listed(id)).toMatchObject({ status: 'active', status_reason: null, last_checked_at: null });

    expect(await test(id)).toEqual({ ok: true, status: 'active', detail: 'The app accepts this key.' });
    expect(asked).toEqual([
      { url: 'https://api.hubapi.com/crm/v3/owners?limit=1', authorization: 'Bearer key-1' },
    ]);
    expect(await listed(id)).toMatchObject({
      status: 'active',
      status_reason: null,
      last_checked_at: expect.any(String),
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
    { provider: 'github', credential: { value: 'key-6' }, why: 'its app has no read for it' },
    { provider: 'jira', credential: { username: 'a', password: 'b' }, why: 'its address is on the step' },
    { provider: 'hubspot', credential: { note: 'no key' }, why: 'no key is in it' },
    { provider: 'an-app-without-steps', credential: { value: 'key-7' }, why: 'we have no steps for it' },
  ])('only says it is stored where $why', async ({ provider, credential }) => {
    const id = await connect(provider, credential);
    expect(await test(id)).toEqual({ ok: true, status: 'active', detail: STORED });
    expect(asked).toEqual([]);
  });

  it('reads a key stored as bare text, as older releases may have', async () => {
    const id = await connect('hubspot', { value: 'key-8' });
    const { EncryptionService } = await import('../src/common/crypto/encryption.service');
    await app
      .get(DataSource)
      .query(`UPDATE connections SET credential = $2 WHERE id = $1`, [
        id,
        app.get(EncryptionService).encryptToken('bare-key'),
      ]);
    answers(200);
    expect(await test(id)).toMatchObject({ ok: true, status: 'active' });
    expect(asked[0]?.authorization).toBe('Bearer bare-key');
  });
});
