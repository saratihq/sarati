import { createHash } from 'node:crypto';

import {
  type Attributes,
  context,
  type Context,
  createContextKey,
  diag,
  ROOT_CONTEXT,
  type Span,
  SpanStatusCode,
  trace,
  TraceFlags,
} from '@opentelemetry/api';

import { refusalDetails } from '../../common/refusal-details';
import { type DurableStep, ForwardingDurableStep } from '../../providers/durable-step';
import { REFUSALS, type StepKind } from './filter';
import { type EntryIds, withIds } from './ids';

/** The steps of a run that get an entry each, those of the runs it calls included; all are counted on the run's own. */
const ENTRIES = 500;
const LEFT = createContextKey('the entries a run may still make');

/** What a run's row says of it. */
export interface RunFacts {
  startedAt?: Date;
  workflowId: string | null;
}

export interface TracedRun {
  /** The id of its row, which begins with its person's. */
  id: string;
  /** Set for a run another process may take over, whose entry has the same ids there; `link` is what {@link traceLink} kept of the request that started it. */
  durable?: { link: string | undefined };
  /** Never rejects. */
  facts: () => Promise<RunFacts | null>;
  isCancellation: (err: unknown) => boolean;
}

/** Tracing fails nothing it watches. */
function guarded<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch (err) {
    diag.error('a run could not be followed', err);
    return undefined;
  }
}

const isSampled = (span: Span | undefined): span is Span =>
  span !== undefined && (span.spanContext().traceFlags & TraceFlags.SAMPLED) !== 0;

/** The request that is being answered, for a run to keep with what it was started with; also one that is not traced, so that its run is not either. */
export function traceLink(): { traceparent?: string } {
  const at = trace.getSpanContext(context.active());
  return at ? { traceparent: `00-${at.traceId}-${at.spanId}-0${at.traceFlags & TraceFlags.SAMPLED}` } : {};
}

function linkedTo(link: string | undefined): Context {
  const [, traceId, spanId, flag] = /^00-([\da-f]{32})-([\da-f]{16})-0([01])$/.exec(link ?? '') ?? [];
  if (!traceId || !spanId) return ROOT_CONTEXT;
  return trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId, traceFlags: Number(flag), isRemote: true });
}

/** The ids a run's entry has in every process that takes the run on; a run no request started is picked for its share by them too, so each process picks alike. */
function idsOf(run: string): EntryIds {
  const hash = createHash('sha256').update(`sarati run ${run}`).digest('hex');
  return { traceId: hash.slice(0, 32), spanId: hash.slice(32, 48) };
}

const failures = new WeakMap<object, unknown>();

/** Has the failure `reported` of a step say of its kind what the app's own, `cause`, did. */
export function causedBy<T extends object>(reported: T, cause: unknown): T {
  failures.set(reported, cause);
  return reported;
}

/** The kind of a step's failure: our refusal's code, an HTTP status, or the code of a library of ours. Nothing of its text. */
function kindOf(reported: unknown): string {
  const err = failures.get(reported as object) ?? reported;
  // First, since one that ended a call to an app comes as the actions SDK's error, with the status we answer.
  const refusal = REFUSALS.find((code) => refusalDetails(err, code));
  if (refusal) return refusal;
  const { status, code } = (err ?? {}) as Record<string, unknown>;
  // With these words of the actions SDK it is what an app answered; the status in an error of ours is what we answer.
  if (/^(?:http|provider)_error$/.test(String(code)) && Number(status) >= 400) return String(status);
  return typeof code === 'string' ? code : 'error';
}

/** Runs `work` in the entry `make` begins, which ends with it. */
async function inEntry<T>(
  above: Context,
  make: () => Span,
  failed: (span: Span, err: unknown) => void,
  work: () => Promise<T>,
): Promise<T> {
  const span = guarded(make);
  if (!span) return context.with(above, work);
  try {
    return await context.with(trace.setSpan(above, span), work);
  } catch (err) {
    guarded(() => failed(span, err));
    throw err;
  } finally {
    guarded(() => span.end());
  }
}

const cancelled = (span: Span): void => void span.setAttribute('sarati.cancelled', true);
const begin = (name: string, above: Context, attributes: Attributes, startTime?: Date): Span =>
  trace.getTracer('sarati').startSpan(name, { attributes, startTime }, above);

/** A run and those it calls share what they may still make. */
const withEntries = (at: Context): Context =>
  at.getValue(LEFT) ? at : at.setValue(LEFT, { entries: ENTRIES });
function takeEntry(at: Context): boolean {
  const left = at.getValue(LEFT) as { entries: number };
  return left.entries > 0 && left.entries-- > 0;
}

/** Follows `run`, which is about to begin or to be taken on: `execute`, to be called in its place, in an entry of the run's own. */
export function runBegins<A extends unknown[], T>(
  run: TracedRun,
  execute: (...args: A) => Promise<T>,
): (...args: A) => Promise<T> {
  const above = withEntries(run.durable ? linkedTo(run.durable.link) : context.active());
  // Read while whoever calls this looks at the run's row themself, so that no run waits for it.
  const facts = context.with(ROOT_CONTEXT, run.facts);
  return async (...args) => {
    const { startedAt, workflowId } = (await facts) ?? {};
    if (!run.durable && !takeEntry(above)) return execute(...args);
    const attributes: Attributes = {
      'sarati.kind': 'run',
      'sarati.run.id': run.id.split(':').at(-1),
      ...(workflowId && { 'sarati.workflow': workflowId }),
    };
    return inEntry(
      above,
      () => withIds(run.durable && idsOf(run.id), () => begin('run', above, attributes, startedAt)),
      (span, err) =>
        run.isCancellation(err) ? cancelled(span) : void span.setStatus({ code: SpanStatusCode.ERROR }),
      () => execute(...args),
    );
  };
}

const steps = new WeakMap<object, { count: number; failed: number }>();

/** Makes an entry of every step whose body runs in this process, so a step taken from the run's record gets none; counts them all. */
class TracedSteps extends ForwardingDurableStep {
  private readonly sum: { count: number; failed: number };

  constructor(
    inner: DurableStep,
    private readonly owner: Span,
    private readonly at: Context,
  ) {
    super(inner);
    this.sum = steps.get(owner) ?? { count: 0, failed: 0 };
    steps.set(owner, this.sum);
  }

  override run<T>(name: string, fn: () => Promise<T>): Promise<T> {
    this.count('count');
    const step = this.inner.run(name, () => (takeEntry(this.at) ? this.step(fn) : context.with(this.at, fn)));
    // Beside it, not in place of it: what comes next in the run goes on at the very moment it does without tracing.
    step.catch((err: unknown) => {
      if (!this.inner.isFatal(err)) this.count('failed');
    });
    return step;
  }

  private step<T>(fn: () => Promise<T>): Promise<T> {
    return inEntry(
      this.at,
      () => {
        const span = begin('step', this.at, { 'sarati.kind': 'step' });
        entries.add(span);
        return span;
      },
      (span, err) => {
        if (this.inner.isCancellation(err)) return cancelled(span);
        span.setAttribute('error.type', kindOf(err)).setStatus({ code: SpanStatusCode.ERROR });
      },
      fn,
    );
  }

  private count(what: 'count' | 'failed'): void {
    this.sum[what] += 1;
    if (this.owner.isRecording()) this.owner.setAttribute(`sarati.steps.${what}`, this.sum[what]);
  }
}

const entries = new WeakSet<object>();

/** `steps` with every step followed, for the run or the request this is called in; `steps` itself when that is not traced. */
export function tracedSteps(inner: DurableStep): DurableStep {
  const owner = trace.getActiveSpan();
  return isSampled(owner) ? new TracedSteps(inner, owner, withEntries(context.active())) : inner;
}

/** Says what the step whose body this is called in does; `action` only as the catalog names it. */
export function stepIs(kind: StepKind, action?: string): void {
  const span = trace.getActiveSpan();
  if (!span || !entries.has(span)) return;
  span.setAttributes({ 'sarati.kind': kind, ...(action && { 'sarati.action': action }) });
}
