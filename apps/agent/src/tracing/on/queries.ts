import {
  context,
  diag,
  type Span as TracedSpan,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
} from '@opentelemetry/api';
import { type SpanProcessor, type Span } from '@opentelemetry/sdk-trace';
import { Client, Pool } from 'pg';

/** A request or step sends its slowest queries from SLOW_MS and its first failed ones, and counts all: what is sent follows the requests, not how many queries each makes. */
const SLOW_MS = 5;
const SLOWEST = 2;
const FAILED = 3;
/** The slow or failed queries sent of those that end after the request or step they belong to. */
const AFTERWARDS = 3;

/** One query that is over; its times are `performance.now()`'s, its values are never looked at. */
interface Query {
  began: number;
  ended: number;
  text: unknown;
  failure?: string;
}

class Sum {
  count = 0;
  ms = 0;
  failed = 0;
  afterwards = 0;
  slowest: Query[] = [];
  firstFailed: Query[] = [];
}

const sums = new WeakMap<object, Sum>();

/** Tracing fails nothing it watches. */
function guarded<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch (err) {
    diag.error('a query could not be followed', err);
    return undefined;
  }
}

/** Makes the entry of a query that is over, with the times it had. */
function send(above: TracedSpan, { began, ended, text, failure }: Query): void {
  const span = trace.getTracer('sarati').startSpan(
    'query',
    {
      kind: SpanKind.CLIENT,
      startTime: began,
      attributes: {
        'db.system.name': 'postgresql',
        ...(typeof text === 'string' && { 'db.query.text': text }),
        ...(failure && { 'db.response.status_code': failure, 'error.type': failure }),
      },
    },
    trace.setSpan(context.active(), above),
  );
  if (failure) span.setStatus({ code: SpanStatusCode.ERROR });
  span.end(ended);
}

function over(above: TracedSpan, query: Query): void {
  const sum = sums.get(above) ?? new Sum();
  sums.set(above, sum);
  const ms = query.ended - query.began;
  const worthAnEntry = query.failure !== undefined || ms >= SLOW_MS;
  if (!above.isRecording()) {
    if (worthAnEntry && sum.afterwards++ < AFTERWARDS) send(above, query);
    return;
  }
  sum.count += 1;
  sum.ms += ms;
  if (query.failure !== undefined) {
    sum.failed += 1;
    if (sum.firstFailed.length < FAILED) sum.firstFailed.push(query);
  } else if (worthAnEntry) {
    sum.slowest = [...sum.slowest, query]
      .sort((a, b) => b.ended - b.began - (a.ended - a.began))
      .slice(0, SLOWEST);
  }
}

/** Follows the query `asked` when it belongs to a request or step that is traced: what to call once it is over, with its error if it failed. */
function followed(asked: unknown): ((error?: unknown) => void) | undefined {
  const above = trace.getActiveSpan();
  if (!above || (above.spanContext().traceFlags & TraceFlags.SAMPLED) === 0) return undefined;
  const { text = asked } = (asked ?? {}) as { text?: unknown };
  const began = performance.now();
  return (error) => {
    const ended = performance.now();
    const { code } = (error ?? {}) as { code?: unknown };
    const failure = typeof code === 'string' ? code : error ? 'error' : undefined;
    guarded(() => over(above, { began, ended, text, failure }));
  };
}

type Method = (this: unknown, ...args: unknown[]) => unknown;

/** Follows every query of the database package, which TypeORM, DBOS and our own pool share, each for the request or step that made it. */
export function watchQueries(): void {
  const client = Client.prototype as unknown as { query: Method };
  const { query } = client;
  client.query = function (...args) {
    const done = guarded(() => followed(args[0]));
    if (!done) return query.apply(this, args);
    const callback = args.at(-1);
    if (typeof callback === 'function') {
      const heard: Method = function (...answer) {
        done(answer[0]);
        return (callback as Method).apply(this, answer);
      };
      return query.apply(this, [...args.slice(0, -1), context.bind(context.active(), heard)]);
    }
    const result = query.apply(this, args);
    // A cursor or a stream, which is over when its reader is.
    if (!(result instanceof Promise)) return result;
    // Handed on in place of the package's own promise: a second one beside it would hide an error nobody handles.
    return result.then(
      (value: unknown) => {
        done();
        return value;
      },
      (error: unknown) => {
        done(error);
        throw error;
      },
    );
  };

  // While all connections are in use the package calls a waiting query from the request that gives one back.
  const pool = Pool.prototype as unknown as { connect: Method };
  const { connect } = pool;
  pool.connect = function (callback, ...rest) {
    return typeof callback === 'function'
      ? connect.call(this, context.bind(context.active(), callback), ...rest)
      : connect.call(this, callback, ...rest);
  };
}

/** Gives a request or step that ends the sum of its queries, and sends the ones worth an entry. */
export class QuerySums implements SpanProcessor {
  onStart(): void {}

  onEnding(span: Span): void {
    const sum = sums.get(span);
    if (!sum?.count) return;
    guarded(() => {
      span.setAttributes({
        'sarati.queries.count': sum.count,
        'sarati.queries.ms': sum.ms,
        ...(sum.failed > 0 && { 'sarati.queries.failed': sum.failed }),
      });
      for (const query of [...sum.slowest, ...sum.firstFailed]) send(span, query);
    });
  }

  onEnd(): void {}

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
