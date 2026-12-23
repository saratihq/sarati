import { once } from 'node:events';
import { Agent, get } from 'node:http';
import { connect } from 'node:net';

import { Client } from 'pg';

import { Collector } from '../../../service/test/support/collector';
import { ADMIN_URL, createE2eDatabase } from '../../../service/test/support/test-db';
import { SHUTDOWN_WAIT_MS } from '../common/shutdown-deadline';
import { AgentProcess, readToEnd, ServiceStub, type SseEvent } from '../testing/composer-harness';
import { mintLocalSession } from '../testing/local-session';
import { LAST_WORDS_MS } from './composer.service';
import { TURN_SCRIPT } from '../testing/turn-script';

const SECRET = 'shared-secret-off-the-data-volume';
const RESTARTED = 'Sarati was restarted, so the composer stopped here. Send another message to go on.';
/** What the service's own stop may take over the deadline too; Docker kills at 10 s. */
const GONE_BY_MS = SHUTDOWN_WAIT_MS + 1_000;
const KILLED_AT_MS = 10_000;

const said = (events: SseEvent[]) =>
  events.flatMap((e) => (e.event === 'assistant_text' ? [e.data.text] : []));

describe('an agent told to stop (e2e, throwaway Postgres database)', () => {
  const stub = new ServiceStub();
  let url: string;
  let agent: AgentProcess | undefined;
  let db: Client;

  const boot = (env: Record<string, string> = {}): Promise<AgentProcess> =>
    AgentProcess.start({ SECRET_KEY: SECRET, WORKFLOW_SERVICE_URL: stub.url, DATABASE_URL: url, ...env });

  /** An answer under way: its first words are out, and it says no more until the stub releases it. */
  async function answering(person: string, reader?: AbortSignal) {
    const token = await mintLocalSession(SECRET, person);
    const parked = stub.parking();
    const turn = agent!.turn(token, { message: TURN_SCRIPT.hold }, reader);
    expect((await turn.next()).value).toMatchObject({ event: 'session' });
    expect((await turn.next()).value).toMatchObject({ event: 'assistant_text', data: { text: 'holding' } });
    await parked;
    return { token, rest: readToEnd(turn) };
  }

  /** The person's stored history: the answer's first words, and the sentence it was ended with. */
  async function expectCutShort(token: string): Promise<void> {
    const attach = await fetch(`${agent!.base}/api/composer/attach`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ scratch: true, last_event_seq: 0 }),
    });
    const history = await attach.text();
    expect(history.match(/^event: .*/gm)).toEqual([
      'event: session',
      'event: user_message',
      'event: assistant_text',
      'event: error',
      'event: done',
      'event: replayed',
    ]);
    expect(history).toContain(RESTARTED);
  }

  /** Resolves once a statement of the agent's waits for a lock. */
  async function waiting(): Promise<void> {
    for (;;) {
      const { rows } = await db.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted',
      );
      if (rows[0]!.n > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  beforeAll(async () => {
    url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    await stub.listen();
  }, 30_000);

  afterAll(async () => {
    await db.end();
    await stub.close();
    const admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${new URL(url).pathname.slice(1)} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(async () => {
    agent = await boot();
  }, 60_000);

  afterEach(async () => {
    stub.release();
    const running = agent;
    agent = undefined;
    await running?.stop();
  });

  it('is gone at once when no answer runs, whoever still holds a connection', async () => {
    const pool = new Agent({ keepAlive: true });
    await new Promise<void>((resolve, reject) => {
      get(`${agent!.base}/api/health`, { agent: pool }, (res) => res.resume().once('end', resolve)).once(
        'error',
        reject,
      );
    });
    expect(await agent!.terminate()).toBeLessThan(2_000);
    agent = undefined;
    pool.destroy();
  }, 30_000);

  it('lets an answer that ends in time end as it would have, takes nothing new meanwhile, then goes', async () => {
    const { rest } = await answering('in-time');
    const stopping = agent!;
    const gone = stopping.terminate();
    agent = undefined;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(await stopping.answering()).toBe(false);
    stub.release();

    const { events, end } = await rest;
    expect(end).toBe('complete');
    expect(said(events).join('')).toContain(TURN_SCRIPT.hold);
    expect(events.map((e) => e.event)).not.toContain('error');
    expect(events.at(-1)!.event).toBe('done');
    expect(await gone).toBeLessThan(3_000);
  }, 30_000);

  it('ends one that would outlast Docker’s patience in a sentence, which the next start still shows', async () => {
    const { token, rest } = await answering('cut-short');
    const gone = agent!.terminate();
    agent = undefined;

    expect(await rest).toEqual({
      events: [
        { event: 'error', data: { message: RESTARTED } },
        { event: 'done', data: { session_id: expect.any(String), duration_ms: expect.any(Number) } },
      ],
      end: 'complete',
    });
    expect(await gone).toBeLessThan(GONE_BY_MS);

    agent = await boot();
    await expectCutShort(token);
  }, 60_000);

  it('waits as long for an answer nobody reads any more, and stores how it ended', async () => {
    const reader = new AbortController();
    const { token, rest } = await answering('left', reader.signal);
    reader.abort();
    expect((await rest).end).toMatch(/^cut off/);
    const gone = await agent!.terminate();
    agent = undefined;
    expect(gone).toBeGreaterThan(SHUTDOWN_WAIT_MS - LAST_WORDS_MS);
    expect(gone).toBeLessThan(GONE_BY_MS);

    agent = await boot();
    await expectCutShort(token);
  }, 60_000);

  it('starts no answer once it is stopping, and says so to a message it had already taken', async () => {
    const token = await mintLocalSession(SECRET, 'too-late');
    await db.query('BEGIN');
    await db.query('LOCK TABLE composer_threads IN ACCESS EXCLUSIVE MODE');
    const events = readToEnd(agent!.turn(token, { message: TURN_SCRIPT.hold }));
    const started = stub.started;
    let gone: Promise<number>;
    try {
      await waiting();
      gone = agent!.terminate();
      agent = undefined;
      await new Promise((resolve) => setTimeout(resolve, 500));
    } finally {
      await db.query('ROLLBACK');
    }
    expect((await events).events).toMatchObject([
      { event: 'session' },
      { event: 'error', data: { message: RESTARTED } },
      { event: 'done' },
    ]);
    expect(stub.started).toBe(started);
    expect(await gone).toBeLessThan(3_000);
  }, 30_000);

  it('is gone in time when a request never finishes arriving', async () => {
    const socket = connect(Number(new URL(agent!.base).port), '127.0.0.1');
    socket.on('error', () => undefined);
    await once(socket, 'connect');
    socket.write(
      'POST /api/composer/stream HTTP/1.1\r\nhost: agent\r\ncontent-type: application/json\r\ncontent-length: 10\r\n\r\nhalf',
    );
    await agent!.answering();
    const gone = await agent!.terminate();
    agent = undefined;
    expect(gone).toBeGreaterThan(SHUTDOWN_WAIT_MS - 500);
    expect(gone).toBeLessThan(GONE_BY_MS);
  }, 30_000);

  it('is gone before Docker kills it when neither its database nor the receiver of its traces answers', async () => {
    const receiver = new Collector();
    await agent!.terminate();
    agent = await boot({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${await receiver.listen()}` });
    const { rest } = await answering('all-stuck');
    await db.query('BEGIN');
    await db.query('LOCK TABLE composer_thread_events IN ACCESS EXCLUSIVE MODE');
    try {
      const gone = agent.terminate();
      agent = undefined;
      expect((await rest).events.at(-1)!.event).toBe('done');
      expect(await gone).toBeLessThan(KILLED_AT_MS);
      expect(receiver.deliveries).toHaveLength(1);
      // The answer it cut off is in there, as one that failed.
      const answer = { 'gen_ai.operation.name': 'invoke_agent', 'error.type': 'error' };
      expect(receiver.entries()).toContainEqual(
        expect.objectContaining({ failed: true, attributes: expect.objectContaining(answer) as unknown }),
      );
    } finally {
      await db.query('ROLLBACK');
      receiver.close();
    }
  }, 60_000);

  it('is gone in time when the database no longer answers', async () => {
    const { rest } = await answering('stuck-database');
    await db.query('BEGIN');
    await db.query('LOCK TABLE composer_thread_events IN ACCESS EXCLUSIVE MODE');
    try {
      const gone = agent!.terminate();
      agent = undefined;
      expect((await rest).events.at(-1)!.event).toBe('done');
      expect(await gone).toBeLessThan(GONE_BY_MS);
    } finally {
      await db.query('ROLLBACK');
    }
  }, 30_000);
});
