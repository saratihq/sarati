import { DomainError } from '../common/domain-error';
import { withoutStepLog } from './run-failure';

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
