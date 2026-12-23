import { SpanKind } from '@opentelemetry/api';
import { type ReadableSpan, type SpanExporter, TracerProvider } from '@opentelemetry/sdk-trace';

import { Sender } from './sender';

type Done = Parameters<SpanExporter['export']>[1];

/** A receiver the test answers for; `deliveries` holds what it was sent and has not answered. */
function receiver() {
  const got: ReadableSpan[] = [];
  const deliveries: { entries: ReadableSpan[]; answer: Done }[] = [];
  let atOnce = false;
  const exporter: SpanExporter = {
    export: (entries, answer) => {
      got.push(...entries);
      if (atOnce) return answer({ code: 0 });
      deliveries.push({ entries, answer });
    },
    shutdown: () => Promise.resolve(),
  };
  const answer = (code: 0 | 1, error?: Error) => {
    for (const delivery of deliveries.splice(0)) delivery.answer({ code, error });
  };
  const answerAll = () => {
    atOnce = true;
    answer(0);
  };
  return { exporter, got, deliveries, answer, answerAll };
}

describe('the sender', () => {
  let to: ReturnType<typeof receiver>;
  // The package keeps a timer for each delivery nobody answered.
  afterEach(() => to.answerAll());

  const setUp = () => {
    to = receiver();
    const sender = new Sender(to.exporter);
    const tracer = new TracerProvider({ spanProcessors: [sender] }).getTracer('test');
    const make = (count: number) => {
      for (let i = 0; i < count; i++) {
        tracer
          .startSpan('a name nobody listed', { kind: SpanKind.SERVER, attributes: { secret: 'x' } })
          .end();
      }
    };
    return { ...to, sender, make };
  };

  it('sends every entry through the filter, and says nothing when none is lost', async () => {
    const { sender, make, got, answer } = setUp();
    make(600);
    const flushed = sender.forceFlush();
    answer(0);
    await new Promise(setImmediate);
    answer(0);
    await flushed;
    expect(got).toHaveLength(600);
    expect(new Set(got.map((entry) => `${entry.name} ${JSON.stringify(entry.attributes)}`))).toEqual(
      new Set(['entry {}']),
    );
    await sender.shutdown();
    expect(sender.lost()).toBeNull();
  });

  it('counts what finds the queue full, and nothing twice', () => {
    const { sender, make, deliveries } = setUp();
    // The first 512 are under way, 8,192 wait behind them.
    make(512 + 8_192 + 30);
    expect(deliveries).toHaveLength(1);
    expect(sender.lost()).toBe(
      'Tracing entries lost: 30, made in the same time: 8734. Queue full: 30, not delivered: 0.',
    );
    expect(sender.lost()).toBeNull();
    make(2);
    expect(sender.lost()).toBe(
      'Tracing entries lost: 2, made in the same time: 2. Queue full: 2, not delivered: 0.',
    );
  });

  it('counts what a receiver refuses, apart from that', async () => {
    const { sender, make, answer } = setUp();
    make(512 + 8_192 + 1);
    answer(1);
    await new Promise(setImmediate);
    expect(sender.lost()).toBe(
      'Tracing entries lost: 513, made in the same time: 8705. Queue full: 1, not delivered: 512.',
    );
  });

  it.each<[string | number | undefined, string]>([
    [401, ' (last reason: 401)'],
    ['ECONNREFUSED', ' (last reason: ECONNREFUSED)'],
    ['CERT_HAS_EXPIRED', ' (last reason: CERT_HAS_EXPIRED)'],
    ['https://user:key-7@example.com', ''],
    [undefined, ''],
  ])('says of a failure with the code %s only%s, never its message', async (code, said) => {
    const { sender, make, answer } = setUp();
    make(1);
    const flushed = sender.forceFlush().catch(() => undefined);
    answer(1, Object.assign(new Error('key-7'), { code }));
    await flushed;
    expect(sender.lost()).toBe(
      `Tracing entries lost: 1, made in the same time: 1. Queue full: 0, not delivered: 1${said}.`,
    );
    make(1);
    await sender.shutdown(1);
    expect(sender.lost()).toBe(
      'Tracing entries lost: 1, made in the same time: 1. Queue full: 0, not delivered: 1.',
    );
  });

  it.each([
    ['not at all with no time left', 0, 0],
    ['no longer than there is time', 50, 50],
    ['a second at most', 60_000, 1_000],
  ])('waits at a stop %s, and counts what was not delivered by then', async (_, left, waits) => {
    const { sender, make } = setUp();
    make(700);
    const asked = performance.now();
    await sender.shutdown(left);
    const waited = performance.now() - asked;
    expect(waited).toBeGreaterThan(waits - 5);
    expect(waited).toBeLessThan(waits + 450);
    expect(sender.lost()).toBe(
      'Tracing entries lost: 700, made in the same time: 700. Queue full: 0, not delivered: 700.',
    );
  });

  it('makes nothing ready to send at a stop with no time left', async () => {
    const { sender, make, deliveries } = setUp();
    make(10);
    await sender.shutdown(0);
    expect(deliveries).toEqual([]);
  });

  it('goes on when an entry cannot be read, and counts it', () => {
    const { sender, make } = setUp();
    const broken = {
      spanContext: () => ({ traceId: 'a', spanId: 'b', traceFlags: 1 }),
      get attributes(): never {
        throw new Error('unreadable');
      },
    } as unknown as ReadableSpan;
    expect(() => sender.onEnd(broken)).not.toThrow();
    make(1);
    expect(sender.lost()).toBe(
      'Tracing entries lost: 1, made in the same time: 2. Queue full: 0, not delivered: 1.',
    );
  });
});
