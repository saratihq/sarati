import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { context, type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { Client, Pool, type PoolClient, Query } from 'pg';

import { filtered } from '../src/tracing/on/filter';
import { QuerySums, watchQueries } from '../src/tracing/on/queries';
import { ADMIN_URL } from './support/test-db';

const SLOW = 'SELECT pg_sleep(0.03)';
/** Set to have the next entry of a query fail as it is made. */
let breaks = false;
/** Set to stop the clock there: only {@link takes} moves it then, however busy the machine is. */
let clock: number | undefined;
const { now } = performance;

/** Asks `sql`, which takes exactly `ms` by the stopped clock. */
async function takes(ms: number, client: PoolClient, sql: string): Promise<void> {
  const answer = client.query(sql);
  clock! += ms;
  await answer.catch(() => undefined);
}

describe('the queries of a traced request or step (e2e, real Postgres)', () => {
  const sent = new InMemorySpanExporter();
  const unwatched = Client.prototype.query;
  let pool: Pool;

  beforeAll(() => {
    jest.spyOn(performance, 'now').mockImplementation(() => clock ?? now.call(performance));
    trace.setGlobalTracerProvider(
      new TracerProvider({
        spanProcessors: [
          {
            onStart: (span) => {
              if (breaks && span.name === 'query') throw new Error('tracing itself broke');
            },
            onEnd: () => undefined,
            forceFlush: () => Promise.resolve(),
            shutdown: () => Promise.resolve(),
          },
          new QuerySums(),
          new SimpleSpanProcessor({ exporter: sent }),
        ],
      }),
    );
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    watchQueries();
  });
  beforeEach(() => {
    breaks = false;
    clock = undefined;
    sent.reset();
    pool = new Pool({ connectionString: ADMIN_URL, max: 1 });
  });
  afterEach(() => pool.end());

  /** Runs `work` in an entry named `name`, as a request's handler runs in the request's. */
  const traced = <T>(name: string, work: (span: Span) => T | Promise<T>): Promise<T> =>
    trace.getTracer('test').startActiveSpan(name, async (span) => {
      try {
        return await work(span);
      } finally {
        span.end();
      }
    });
  const entryOf = (name: string) => sent.getFinishedSpans().find((span) => span.name === name)!;
  const queriesOf = (name: string) => {
    const above = entryOf(name).spanContext();
    return sent
      .getFinishedSpans()
      .filter((span) => span.parentSpanContext?.spanId === above.spanId)
      .map((span) => ({ text: span.attributes['db.query.text'], error: span.attributes['error.type'] }));
  };
  const count = (name: string) => entryOf(name).attributes['sarati.queries.count'];

  it('are counted and summed on it, and at most the two slowest and the first three failed get an entry', async () => {
    const client = await pool.connect();
    clock = performance.now();
    await traced('request', async () => {
      for (const ms of [0, 0, 4.9]) await takes(ms, client, 'SELECT 0');
      for (const ms of [20, 5, 60, 40]) await takes(ms, client, `SELECT 1 AS s${ms}`);
      for (let i = 1; i <= 4; i += 1) await takes(100, client, `SELECT ${i} / 0`);
    });
    client.release();
    expect(entryOf('request').attributes).toEqual({
      'sarati.queries.count': 11,
      'sarati.queries.ms': expect.closeTo(529.9) as number,
      'sarati.queries.failed': 4,
    });
    expect(queriesOf('request')).toEqual([
      { text: 'SELECT 1 AS s60', error: undefined },
      { text: 'SELECT 1 AS s40', error: undefined },
      { text: 'SELECT 1 / 0', error: '22012' },
      { text: 'SELECT 2 / 0', error: '22012' },
      { text: 'SELECT 3 / 0', error: '22012' },
    ]);
    const failed = sent.getFinishedSpans().filter((span) => span.status.code === SpanStatusCode.ERROR);
    expect(failed).toHaveLength(3);
  });

  it('have an entry with the times the query had, inside those of the request', async () => {
    let request!: Span;
    await traced('request', async (span) => {
      request = span;
      await pool.query(SLOW);
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    const ms = ([s, ns]: [number, number]) => s * 1_000 + ns / 1e6;
    const [whole, query] = [entryOf('request'), entryOf('query')];
    expect(ms(query.duration)).toBeGreaterThanOrEqual(29);
    expect(ms(query.duration)).toBeLessThan(ms(whole.duration) - 50);
    expect(query.parentSpanContext).toEqual(request.spanContext());
    expect(ms(query.startTime)).toBeGreaterThanOrEqual(ms(whole.startTime) - 2);
    expect(ms(query.endTime)).toBeLessThanOrEqual(ms(whole.endTime) + 2);
  });

  it('belong to their request also when that is ended from elsewhere', async () => {
    const request = trace.getTracer('test').startSpan('request');
    await context.with(trace.setSpan(context.active(), request), () => pool.query(SLOW));
    request.end();
    expect(queriesOf('request')).toHaveLength(1);
  });

  it('never carry their values, which nothing reads', async () => {
    await traced('request', async () => {
      await pool.query('SELECT pg_sleep(0.01), $1::text', ['key-7-parameter']);
      await pool.query(`SELECT pg_sleep(0.02), 'key-7-written'`);
      await pool.query('SELECT $1::int', ['key-7-refused']).catch(() => undefined);
    });
    expect(queriesOf('request')).toHaveLength(3);
    const leaves = JSON.stringify(sent.getFinishedSpans().map((span) => filtered(span)));
    expect(leaves).toContain('pg_sleep(?), $1::text');
    expect(leaves).not.toContain('key-7');
  });

  it('count for the request that made them, also when another one gives their connection back', async () => {
    const held: PoolClient = await pool.connect();
    const waiting = traced('waits', async () => {
      await pool.query('SELECT 1');
      await pool.query('SELECT 2');
    });
    await traced('gives back', async () => {
      await held.query('SELECT 3');
      held.release();
      await waiting;
    });
    expect([count('waits'), count('gives back')]).toEqual([2, 1]);
  });

  it('count for the request in each way of asking: a promise, a callback, a client of its own, and in a callback', async () => {
    const own = new Client({ connectionString: ADMIN_URL });
    await own.connect();
    await traced('request', async () => {
      await own.query({ text: 'SELECT $1::int AS n', values: [1] });
      await new Promise<void>((resolve) => {
        own.query('SELECT 2', () => own.query('SELECT $1::int', [3], () => resolve()));
      });
      await own.query({ name: 'kept', text: 'SELECT 4' });
      await own.query({ name: 'kept' } as { name: string; text: string });
      await new Promise((resolve) => own.query(new Query('SELECT 5') as never, resolve));
    });
    await own.end();
    expect(count('request')).toBe(6);
    expect(entryOf('request').attributes).not.toHaveProperty(['sarati.queries.failed']);
  });

  it('are counted for no request when made outside of one, or in one that was not picked', async () => {
    await pool.query(SLOW);
    const unpicked = {
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      traceFlags: 0,
    };
    await context.with(trace.setSpanContext(context.active(), unpicked), () => pool.query(SLOW));
    expect(sent.getFinishedSpans()).toEqual([]);
  });

  it('send at most three entries once the request is over, of slow and failed ones only', async () => {
    const client = await pool.connect();
    clock = performance.now();
    const underWay = await traced('request', () => {
      const slow = client.query('SELECT 0');
      const next = context.bind(context.active(), async () => {
        await takes(4.9, client, 'SELECT 1');
        for (const sql of ['SELECT 1 / 0', 'SELECT 2', 'SELECT 3 / 0']) await takes(5, client, sql);
      });
      return async () => {
        clock! += 5;
        await slow;
        await next();
      };
    });
    await underWay();
    client.release();
    expect(count('request')).toBeUndefined();
    expect(queriesOf('request').map(({ text }) => text)).toEqual(['SELECT 0', 'SELECT 1 / 0', 'SELECT 2']);
  });

  it('answer and fail exactly as without tracing, down to where the error says it comes from', async () => {
    const fails = async function theCaller() {
      await pool.query('SELECT 1');
      const client = await pool.connect();
      try {
        await client.query('SELECT 1 / 0');
      } finally {
        client.release();
      }
    };
    const watched = await traced('request', () => fails().catch((err: unknown) => err as Error));
    expect(count('request')).toBe(2);
    const { query } = Client.prototype;
    Client.prototype.query = unwatched;
    const plain = await fails().catch((err: unknown) => err as Error);
    Client.prototype.query = query;
    expect(plain!.stack).toContain('theCaller');
    expect(watched!.stack).toContain('theCaller');
    expect({ ...watched }).toEqual({ ...plain });

    await traced('request', async () => {
      await expect(pool.query(null as never)).rejects.toThrow('null or undefined query');
      expect((await pool.query('SELECT 7 AS n')).rows).toEqual([{ n: 7 }]);
      const client = await pool.connect();
      expect((await client.query('SELECT 8 AS n')).rows).toEqual([{ n: 8 }]);
      const streamed = client.query(new Query('SELECT 9 AS n'));
      expect(streamed).toBeInstanceOf(Query);
      const [row] = (await once(streamed, 'row')) as [unknown];
      expect(row).toEqual({ n: 9 });
      client.release();
    });
  });

  it('leave an error nobody handles as loud as without tracing: it ends the process', async () => {
    const alone = join(__dirname, 'support/unhandled-query.ts');
    const run = promisify(execFile)(process.execPath, [
      ...['-r', 'ts-node/register/transpile-only', alone],
      ADMIN_URL,
    ]);
    await expect(run).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('division by zero') as string,
    });
  });

  it('go on when tracing itself breaks', async () => {
    breaks = true;
    const rows = await traced('request', async () => {
      await pool.query(SLOW);
      return (await pool.query<{ n: number }>('SELECT 7 AS n')).rows;
    });
    expect(rows).toEqual([{ n: 7 }]);
    let later!: Promise<unknown>;
    await traced('over', () => {
      later = new Promise((resolve) => setTimeout(resolve, 20)).then(() => pool.query(SLOW));
    });
    await expect(later).resolves.toMatchObject({ rowCount: 1 });
  });
});
