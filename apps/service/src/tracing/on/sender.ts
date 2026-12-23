import { TraceFlags } from '@opentelemetry/api';
import {
  BatchSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';

import { settlesWithin } from '../../common/shutdown-deadline';
import { filtered } from './filter';

/** How many entries wait at most to be sent; 40 requests at once and a receiver that takes a second need about 2,000. */
const QUEUE = 8_192;

/** How long a stop waits for the last entries at most, within the time it has left. */
const LAST_SEND_MS = 1_000;

const NONE = { made: 0, queueFull: 0, undelivered: 0, reason: '' };

/** Why a delivery failed, as its HTTP status or the system's name for it; the message can hold the receiver's answer or its address. */
function codeOf(error: unknown): string {
  const { code } = (error ?? {}) as { code?: unknown };
  return /^(?:[1-5]\d\d|[A-Z][A-Z\d_]{2,40})$/.test(String(code)) ? String(code) : '';
}

/** Takes every finished entry through the filter and sends it in the background; knows of each what became of it, which the package does not say. */
export class Sender implements SpanProcessor {
  private readonly batch: BatchSpanProcessor;
  private waiting = 0;
  private underWay = 0;
  private counts = { ...NONE };

  constructor(exporter: SpanExporter) {
    this.batch = new BatchSpanProcessor({
      exporter: {
        export: (entries, done) => {
          this.waiting -= entries.length;
          this.underWay += entries.length;
          exporter.export(entries, (result) => {
            this.underWay -= entries.length;
            if (Number(result.code) !== 0) {
              this.counts.undelivered += entries.length;
              this.counts.reason = codeOf(result.error);
            }
            done(result);
          });
        },
        shutdown: () => exporter.shutdown(),
      },
      maxQueueSize: QUEUE,
      exportTimeoutMillis: 10_000,
    });
  }

  onStart(): void {}

  onEnd(span: ReadableSpan): void {
    if ((span.spanContext().traceFlags & TraceFlags.SAMPLED) === 0) return;
    this.counts.made += 1;
    if (this.waiting >= QUEUE) {
      this.counts.queueFull += 1;
      return;
    }
    try {
      this.batch.onEnd(filtered(span));
      this.waiting += 1;
    } catch {
      // Whatever ends an entry goes on without it: tracing fails nothing it watches.
      this.counts.undelivered += 1;
    }
  }

  forceFlush(): Promise<void> {
    return this.batch.forceFlush();
  }

  /** Sends what still waits, within the `leftMs` a stop has left; what is not delivered by then counts as lost. */
  async shutdown(leftMs = LAST_SEND_MS): Promise<void> {
    // Without any, not even begun: making a full queue ready to send takes time of its own.
    if (leftMs > 0) await settlesWithin(this.batch.shutdown(), Math.min(leftMs, LAST_SEND_MS));
    this.counts.undelivered += this.waiting + this.underWay;
    this.waiting = this.underWay = 0;
  }

  /** What was lost since the last time this was asked, as a sentence; null when nothing was. */
  lost(): string | null {
    const { made, queueFull, undelivered, reason } = this.counts;
    this.counts = { ...NONE };
    if (queueFull + undelivered === 0) return null;
    return (
      `Tracing entries lost: ${queueFull + undelivered}, made in the same time: ${made}. ` +
      `Queue full: ${queueFull}, not delivered: ${undelivered}${reason && ` (last reason: ${reason})`}.`
    );
  }
}
