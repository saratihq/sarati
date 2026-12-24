import { context, diag, type Span, trace, TraceFlags } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  InMemorySpanExporter,
  ParentBasedSampler,
  SimpleSpanProcessor,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { ActionError, type ActionErrorCode } from '@sarati/actions-sdk';

import { DomainError } from '../../common/domain-error';
import { ANSWER_TOO_LARGE } from '../../common/capped-text';
import { RUN_LIMIT_REACHED } from '../../entitlements/run-limits';
import { ComposioCapReached } from '../../platform/composio-usage.service';
import { type DurableStep, PassThroughDurableStep, RunCancelledError } from '../../providers/durable-step';
import * as inputs from '../../runtime/step-input-budget';
import * as outputs from '../../runtime/step-output-cap';
import * as stored from '../../runtime/stored-data';
import { calledLoopTooLarge } from '../../runtime/sub-workflow-runner';
import { APP_FAILURES, filtered, REFUSALS } from './filter';
import { ids } from './ids';
import { causedBy, runBegins, stepIs, tracedSteps, type TracedRun, traceLink } from './runs';

const made = new InMemorySpanExporter();
const provider = new TracerProvider({
  idGenerator: ids,
  sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(0.5) }),
  spanProcessors: [new SimpleSpanProcessor({ exporter: made })],
});
/** A request that is answered, picked for the share or not. */
const inRequest = <T>(work: () => T, traceFlags: TraceFlags = TraceFlags.SAMPLED): T => {
  const caller = { traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331', traceFlags };
  return context.with(trace.setSpanContext(context.active(), caller), work);
};
const nested = (id: string): TracedRun => ({
  id: `person:${id}`,
  facts: () => Promise.resolve({ workflowId: null }),
  isCancellation: (err) => err instanceof RunCancelledError,
});
const durable = (id: string, link?: string): TracedRun => ({ ...nested(id), durable: { link } });
const entries = () =>
  made.getFinishedSpans().map((span) => ({
    name: span.name,
    trace: span.spanContext().traceId,
    id: span.spanContext().spanId,
    parent: span.parentSpanContext?.spanId,
    fields: span.attributes,
    status: span.status.code,
  }));
const ran = (kind: string) => entries().filter(({ name }) => name === kind);

describe('runs and their steps while tracing is on', () => {
  beforeAll(() => {
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  });
  beforeEach(() => made.reset());
  afterAll(() => {
    trace.disable();
    context.disable();
  });

  const LINK = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-0';

  it('keeps of the request that starts a run which one it is and whether it is traced', () => {
    expect(inRequest(traceLink)).toEqual({ traceparent: `${LINK}1` });
    expect(inRequest(traceLink, TraceFlags.NONE)).toEqual({ traceparent: `${LINK}0` });
    expect(traceLink()).toEqual({});
  });

  it('has a run go on in the trace of its request, under the same id in every process', async () => {
    for (let process = 0; process < 2; process++) {
      await runBegins(durable('a', `${LINK}1`), () => Promise.resolve())();
    }
    const [first, second] = ran('run');
    expect(first).toMatchObject({ trace: '0af7651916cd43dd8448eb211c80319c', parent: 'b7ad6b7169203331' });
    expect(second).toEqual(first);
    await runBegins(durable('b', `${LINK}1`), () => Promise.resolve())();
    expect(ran('run')[2]!.id).not.toBe(first!.id);
  });

  it('sends nothing of a run whose request was not picked, nor of its steps', async () => {
    const steps = jest.fn(tracedSteps);
    const inner = new PassThroughDurableStep();
    await runBegins(durable('a', `${LINK}0`), () => steps(inner).run('s', () => Promise.resolve()))();
    expect(entries()).toEqual([]);
    expect(steps.mock.results[0]!.value).toBe(inner);
  });

  it.each([undefined, 'anything', `${LINK}1-more`])(
    'picks a run with the link %j by its id, alike in every process',
    async (link) => {
      const picked = async (): Promise<unknown[]> => {
        made.reset();
        for (let i = 0; i < 100; i++) await runBegins(durable(`run ${i}`, link), () => Promise.resolve())();
        return ran('run');
      };
      const first = await picked();
      expect(first.length).toBeGreaterThan(25);
      expect(first.length).toBeLessThan(75);
      expect(await picked()).toEqual(first);
    },
  );

  it('sends nothing of a run that is never begun', async () => {
    runBegins(durable('a', `${LINK}1`), () => Promise.resolve());
    await new Promise((r) => setImmediate(r));
    expect(entries()).toEqual([]);
  });

  it('gives the steps of a run and of all it calls 500 entries together, and counts every one', async () => {
    const inner = new PassThroughDurableStep();
    const ok = (steps: DurableStep, n: number, body = () => Promise.resolve()) =>
      Promise.all(Array.from({ length: n }, () => steps.run('s', body)));
    const child = (): Promise<unknown> => runBegins(nested('child'), () => ok(tracedSteps(inner), 300))();
    await inRequest(() =>
      runBegins(nested('root'), async () => {
        const steps = tracedSteps(inner);
        await ok(steps, 1, () => child().then(() => undefined));
        await ok(steps, 399);
        await ok(steps, 1, () => child().then(() => undefined));
      })(),
    );
    // The first child's own entry and the root's are among them.
    expect(entries()).toHaveLength(500);
    const [first, root, ...others] = ran('run').map(({ fields }) => fields);
    expect(others).toEqual([]);
    expect(first).toMatchObject({ 'sarati.run.id': 'child', 'sarati.steps.count': 300 });
    // The second child came when nothing was left: its steps count on the run that has an entry.
    expect(root).toMatchObject({ 'sarati.run.id': 'root', 'sarati.steps.count': 701 });
  });

  it('makes no entry of a step taken from the record of its run, and counts it, failed or not', async () => {
    class Recorded extends PassThroughDurableStep {
      override run<T>(name: string): Promise<T> {
        return name === 'fails' ? Promise.reject(new Error('recorded')) : Promise.resolve('recorded' as T);
      }
    }
    await inRequest(() =>
      runBegins(nested('a'), async () => {
        const steps = tracedSteps(new Recorded());
        await steps.run('s', () => Promise.reject(new Error('its body ran again')));
        await expect(steps.run('fails', () => Promise.resolve())).rejects.toThrow('recorded');
      })(),
    );
    expect(entries()).toHaveLength(1);
    expect(ran('run')[0]!.fields).toMatchObject({ 'sarati.steps.count': 2, 'sarati.steps.failed': 1 });
  });

  it('tells a cancelled run and step from failed ones', async () => {
    const inner = new PassThroughDurableStep();
    const run = inRequest(() =>
      runBegins(nested('a'), () =>
        tracedSteps(inner).run('s', () => {
          inner.cancel();
          return Promise.reject(new RunCancelledError());
        }),
      )(),
    );
    await expect(run).rejects.toThrow(RunCancelledError);
    for (const { fields, status } of entries()) {
      expect([fields['sarati.cancelled'], fields['error.type'], status]).toEqual([true, undefined, 0]);
    }
    expect(ran('run')[0]!.fields['sarati.steps.failed']).toBeUndefined();
  });

  const app = (code: ActionErrorCode, status: number, detail?: unknown) =>
    new ActionError({ message: 'key-7', code, status, detail });
  const ours = new ComposioCapReached(50, '2027-01-01');
  it.each([
    ['401', causedBy(new DomainError('key-7', 422), app('http_error', 401))],
    ['503', app('http_error', 503)],
    ['provider_error', app('provider_error', 200)],
    ['provider_error', app('provider_error', 0)],
    ['transport_timeout', causedBy(new DomainError('key-7', 422), app('transport_timeout', 0))],
    ['auth_missing', app('auth_missing', 401)],
    ['ECONNREFUSED', Object.assign(new Error('key-7'), { code: 'ECONNREFUSED' })],
    ['composio_monthly_limit', ours],
    ['composio_monthly_limit', causedBy(new DomainError('key-7', 429, ours.details), ours)],
    ['composio_monthly_limit', app('provider_error', 429, ours.details)],
    ['run_limit_reached', new DomainError('key-7', 422, { code: RUN_LIMIT_REACHED })],
    ['error', new DomainError('key-7', 429)],
    ['error', new DomainError('key-7', 422, { code: 'key-7' })],
    ['error', new Error('key-7')],
    ['error', 'key-7'],
    ['error', undefined],
    ['error', null],
  ])('says %s of what a step failed with, never its text', async (said, failure) => {
    const step = inRequest(() =>
      tracedSteps(new PassThroughDurableStep()).run<void>('key-7', () => {
        stepIs('action', 'http.send_request');
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a step can fail with anything
        return Promise.reject(failure);
      }),
    );
    await step.catch(() => undefined);
    const [entry] = made.getFinishedSpans();
    expect(filtered(entry!).attributes).toEqual({
      'sarati.kind': 'action',
      'sarati.action': 'http.send_request',
      'error.type': said,
    });
  });

  it('knows every word the actions SDK has for a failure', () => {
    const words: Record<Exclude<ActionErrorCode, 'unknown'>, true> = {
      invalid_input: true,
      ssrf_blocked: true,
      unresolvable_host: true,
      credential_scope: true,
      auth_missing: true,
      auth_unsupported: true,
      transport_unreachable: true,
      transport_interrupted: true,
      transport_timeout: true,
      http_error: true,
      provider_error: true,
      unsupported_body: true,
      pagination_limit: true,
    };
    expect([...APP_FAILURES].sort()).toEqual(Object.keys(words).sort());
  });

  it('knows the codes of our own refusals under the names they have', () => {
    expect([...REFUSALS]).toEqual([
      RUN_LIMIT_REACHED,
      ours.details?.code,
      ANSWER_TOO_LARGE,
      inputs.STEP_INPUT_TOO_LARGE,
      outputs.STEP_OUTPUT_TOO_LARGE,
      stored.DATA_TOO_DEEP,
      stored.DATA_TOO_MANY_PIECES,
      stored.RUN_DATA_TOO_LARGE,
      stored.RUN_DATA_TOO_MANY_PIECES,
      stored.CALLED_RUNS_DATA_TOO_LARGE,
      calledLoopTooLarge().details?.code,
    ]);
  });

  it('says nothing of a request that asks an app outside of any step', () => {
    const request = inRequest(() => trace.getTracer('any').startSpan('request'));
    context.with(trace.setSpan(context.active(), request), () => stepIs('action', 'gmail.send_email'));
    request.end();
    expect(entries()).toMatchObject([{ name: 'request', fields: {} }]);
  });

  it('hands on the very promise of a step, so that what comes next in the run goes on when it did before', () => {
    const recorded = Promise.resolve();
    class Recorded extends PassThroughDurableStep {
      override run<T>(): Promise<T> {
        return recorded as Promise<T>;
      }
    }
    expect(inRequest(() => tracedSteps(new Recorded())).run('s', () => Promise.resolve())).toBe(recorded);
  });

  it('gives a run and its steps their results when an entry can not be ended', async () => {
    const complaint = jest.fn();
    diag.setLogger({
      error: complaint,
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
      verbose: jest.fn(),
    });
    const broken = jest.spyOn(SimpleSpanProcessor.prototype, 'onEnd').mockImplementation(() => {
      throw new Error('broken');
    });
    try {
      const run = inRequest(() =>
        runBegins(nested('a'), () =>
          tracedSteps(new PassThroughDurableStep()).run('s', () => Promise.resolve(7)),
        )(),
      );
      expect(await run).toBe(7);
      expect(complaint).toHaveBeenCalledTimes(2);
    } finally {
      broken.mockRestore();
      diag.disable();
    }
  });

  it('runs a plan and its steps as ever when no entry can be made', async () => {
    const complaint = jest.fn();
    diag.setLogger({
      error: complaint,
      warn: jest.fn(),
      info: jest.fn(),
      debug: jest.fn(),
      verbose: jest.fn(),
    });
    const broken = jest.spyOn(trace, 'getTracer').mockImplementation(() => {
      throw new Error('broken');
    });
    try {
      const sampled = {
        spanContext: () => ({ traceId: '1'.repeat(32), spanId: '1'.repeat(16), traceFlags: 1 }),
        isRecording: () => false,
      } as Span;
      const steps = context.with(trace.setSpan(context.active(), sampled), () =>
        tracedSteps(new PassThroughDurableStep()),
      );
      expect(await runBegins(nested('a'), () => steps.run('s', () => Promise.resolve(7)))()).toBe(7);
      expect(complaint).toHaveBeenCalledTimes(2);
    } finally {
      broken.mockRestore();
      diag.disable();
    }
  });
});
