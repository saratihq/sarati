import { DomainError } from '../common/domain-error';
import { CANCELLED_STEP_ERROR } from '../runtime/run-recorder.service';
import {
  failedNodeIdOf,
  NOT_RESUMED_STEP_ERROR,
  toldFailure,
  toldRunError,
  withoutStepLog,
} from './run-failure';

describe('failedNodeIdOf', () => {
  const step = (node_id: string, error: string, continued = false) => ({
    node_id,
    status: 'error',
    error,
    continued,
  });
  const stopped = [
    step('ask', CANCELLED_STEP_ERROR),
    step('call', NOT_RESUMED_STEP_ERROR),
    step('price', 'The shop is closed', true),
  ];

  it('names the step that failed for good, and none its run’s end stopped or the run went on from', () => {
    expect(failedNodeIdOf([...stopped, step('book', 'The hall is taken')])).toBe('book');
    expect(failedNodeIdOf(stopped)).toBeNull();
  });
});

describe('withoutStepLog', () => {
  it('keeps a failed run’s message, status, handle and limit, and drops everything else it carries', () => {
    const failed = new DomainError('Run limit reached: too many steps', 422, {
      run_id: 'r1',
      failed_node_id: 'charge',
      steps: [{ node_id: 'charge' }],
      code: 'run_limit_reached',
      limit: 'run.steps',
      max: 5,
      anything_a_step_added: 'secret',
    });
    const told = withoutStepLog(failed) as DomainError;
    expect(told).toBeInstanceOf(DomainError);
    expect({ message: told.message, status: told.status, details: told.details }).toEqual({
      message: 'Run limit reached: too many steps',
      status: 422,
      details: { run_id: 'r1', code: 'run_limit_reached', limit: 'run.steps', max: 5 },
    });
  });

  it('leaves an error of no run, and one that is no refusal, as they were', () => {
    const full = new DomainError('This workspace is full', 429, {
      code: 'workspace_run_limit',
      retry_after_s: 30,
    });
    const fault = new Error('connection lost');
    expect(withoutStepLog(full)).toBe(full);
    expect(withoutStepLog(fault)).toBe(fault);
  });
});

const APP_TEXT = 'invoice 4711 of ada@example.com was refused';
const LIMIT =
  'Run limit reached: this run took 5 steps, the most one run may take in this workspace. An operator can raise RUN_MAX_STEPS.';

describe('toldRunError', () => {
  it.each([
    ['no error', null, { failed: null }, null],
    [
      'the step that failed',
      APP_TEXT,
      { failed: { id: 'n1', name: 'Send invoice' } },
      'Step "Send invoice" failed',
    ],
    ['a run limit, whichever step it ended', LIMIT, { failed: { id: 'n1', name: 'Send invoice' } }, LIMIT],
    ['a refusal before any step', "Workflow can't run: a loop", undefined, "Workflow can't run: a loop"],
  ])('says %s', (_what, error, took, told) => {
    expect(toldRunError(error, took)).toBe(told);
  });

  it.each([
    ['no step failed', APP_TEXT, { failed: null }],
    ['no step was taken', APP_TEXT, undefined],
    [
      'a step was taken and its words start like a refusal',
      `Workflow can't run: ${APP_TEXT}`,
      { failed: null },
    ],
    ['its words start like a limit and name none', `Run limit reached: ${APP_TEXT}`, { failed: null }],
  ])('says only that it did not finish when %s', (_what, error, took) => {
    expect(toldRunError(error, took)).toBe('The run did not finish. Someone signed in can see why.');
  });
});

describe('toldFailure', () => {
  const nameOf = (id: string): string => (id === 'n1' ? 'Send invoice' : id);
  const ended = (details: Record<string, unknown>, message = APP_TEXT): DomainError =>
    toldFailure(new DomainError(message, 422, { run_id: 'r1', ...details }), nameOf) as DomainError;

  it('names the step that failed and drops the rest, its own code too', () => {
    const told = ended({ failed_node_id: 'n1', steps: [{ error: APP_TEXT }], code: 'vendor_code' });
    expect([told.message, told.status, told.details]).toEqual([
      'Step "Send invoice" failed',
      422,
      { code: 'run_failed', run_id: 'r1', failed_node_id: 'n1' },
    ]);
  });

  it('names no step where none ended it', () => {
    expect(ended({}).details).toEqual({ code: 'run_failed', run_id: 'r1', failed_node_id: null });
    expect(ended({}).message).not.toContain(APP_TEXT);
  });

  it.each(['run_limit_reached', 'run_cancelled', 'run_exists', 'compile_failed', 'variables_not_set'])(
    'keeps the words of %s, without the steps',
    (code) => {
      const told = ended({ code, steps: [{ error: APP_TEXT }] }, 'Ours');
      expect([told.message, told.details]).toEqual(['Ours', { run_id: 'r1', code }]);
    },
  );

  it('leaves an error of no run, and one that is no refusal, as they were', () => {
    for (const other of [new DomainError('Not found', 404), new Error('connection lost')])
      expect(toldFailure(other, nameOf)).toBe(other);
  });
});
