import { ShutdownDeadline } from '../common/shutdown-deadline';
import { JobRegistry, type JobSender } from '../jobs/jobs.module';
import type { ActivationHealth } from './activation-health';
import { TriggerSignalsService } from './trigger-signals.service';

const activation = (environment: string): ActivationHealth =>
  ({ environment, environment_id: `env-${environment}` }) as ActivationHealth;

describe('TriggerSignalsService.settle', () => {
  const send = jest.fn().mockResolvedValue(true);
  const reader = jest.fn((ids: string[]) =>
    Promise.resolve(new Map(ids.map((id) => [id, [activation('production'), activation('staging')]]))),
  );
  let signals: TriggerSignalsService;
  let deadline: ShutdownDeadline;
  let registry: JobRegistry;

  beforeEach(() => {
    jest.clearAllMocks();
    deadline = new ShutdownDeadline();
    registry = new JobRegistry(null, deadline);
    signals = new TriggerSignalsService({ send } as unknown as JobSender, registry, deadline);
    signals.registerHealth(reader);
  });
  afterEach(() => jest.useRealTimers());

  it('answers for the environment that moved, once its triggers are set up', async () => {
    let done = false;
    signals.registerInline(async () => {
      await Promise.resolve();
      done = true;
    });
    reader.mockImplementationOnce((ids) => {
      expect(done).toBe(true);
      return Promise.resolve(
        new Map(ids.map((id) => [id, [activation('production'), activation('staging')]])),
      );
    });
    expect(await signals.settle('wf', 'env-staging')).toEqual([activation('staging')]);
    expect(send).not.toHaveBeenCalled();
  });

  it('answers with none for a workflow without a trigger to set up', async () => {
    signals.registerInline(() => Promise.resolve());
    reader.mockResolvedValueOnce(new Map());
    expect(await signals.settle('wf', 'env-production')).toEqual([]);
  });

  it('answers that it is not known when the set-up takes longer than ten seconds', async () => {
    jest.useFakeTimers();
    signals.registerInline(() => new Promise(() => undefined));
    const settled = signals.settle('wf', 'env-production');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(await settled).toBeNull();
    expect(reader).not.toHaveBeenCalled();
  });

  it('answers at once, that it is not known, as the service begins to stop', async () => {
    signals.registerInline(() => new Promise(() => undefined));
    const settled = signals.settle('wf', 'env-production');
    deadline.remainingMs();
    expect(await settled).toBeNull();
    expect(reader).not.toHaveBeenCalled();
  });

  it.each([
    { way: 'a publish', start: () => signals.settle('wf', 'env-production') },
    { way: 'a create or a delete', start: () => signals.reconcileNow('wf') },
    { way: 'the queue, with pg-boss off', start: () => signals.enqueue('wf') },
  ])('has a stop wait for a set-up under way: $way', async ({ start }) => {
    send.mockResolvedValueOnce(false);
    let finish = (): void => undefined;
    signals.registerInline(() => new Promise((resolve) => (finish = resolve)));
    void start();
    await new Promise((resolve) => setImmediate(resolve));
    let waited = false;
    const stop = registry.beforeApplicationShutdown().then(() => (waited = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(waited).toBe(false);
    finish();
    await stop;
  });

  it('starts no set-up once the service stops: it is queued, or with pg-boss off left to the next boot', async () => {
    const inline = jest.fn(() => Promise.resolve());
    signals.registerInline(inline);
    deadline.remainingMs();
    expect(await signals.settle('wf', 'env-production')).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    send.mockResolvedValueOnce(false);
    expect(await signals.settle('wf', 'env-production')).toBeNull();
    expect(inline).not.toHaveBeenCalled();
  });

  it('knows the environment by its id, so by any name it is given meanwhile', async () => {
    signals.registerInline(() => Promise.resolve());
    const renamed = { ...activation('staging'), environment: 'qa' };
    reader.mockResolvedValueOnce(new Map([['wf', [activation('production'), renamed]]]));
    expect(await signals.settle('wf', 'env-staging')).toEqual([renamed]);
  });

  it('queues a set-up that fails outright, and one nothing here can do, without claiming how it stands', async () => {
    expect(await signals.settle('early', 'env-production')).toBeNull();
    signals.registerInline(() => Promise.reject(new Error('the database is away')));
    expect(await signals.settle('wf', 'env-production')).toBeNull();
    expect(send.mock.calls.map(([, job]) => job as unknown)).toEqual([
      { workflowId: 'early' },
      { workflowId: 'wf' },
    ]);
  });

  it('queues what comes while five are waited for, and waits again once one of them is done', async () => {
    const finish: Array<() => void> = [];
    signals.registerInline(() => new Promise((resolve) => finish.push(resolve)));
    const waited = Array.from({ length: 5 }, (_, i) => signals.settle(`wf${i}`, 'env-production'));
    expect(await signals.settle('sixth', 'env-production')).toBeNull();
    expect(send.mock.calls.map(([, job]) => job as unknown)).toEqual([{ workflowId: 'sixth' }]);

    finish[0]!();
    expect(await waited[0]).toEqual([activation('production')]);
    const seventh = signals.settle('seventh', 'env-production');
    finish.slice(1).forEach((done) => done());
    expect(await Promise.all([...waited, seventh])).toEqual(Array(6).fill([activation('production')]));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sets several up a few at a time, and says which were done', async () => {
    let under = 0;
    let most = 0;
    signals.registerInline(async (workflowId) => {
      under += 1;
      most = Math.max(most, under);
      await new Promise((resolve) => setImmediate(resolve));
      under -= 1;
      if (workflowId === 'wf2') throw new Error('the database is away');
    });
    const all = ['wf0', 'wf1', 'wf2', 'wf3', 'wf4', 'wf5'];
    expect([...(await signals.settleEach(all))].sort()).toEqual(['wf0', 'wf1', 'wf3', 'wf4', 'wf5']);
    expect(most).toBe(3);
    expect(send.mock.calls.map(([, job]) => job as unknown)).toEqual([{ workflowId: 'wf2' }]);
  });

  it('waits ten seconds for several together, and queues those it never came to', async () => {
    jest.useFakeTimers();
    const started: string[] = [];
    signals.registerInline((workflowId) => {
      started.push(workflowId);
      return workflowId === 'wf0' ? Promise.resolve() : new Promise(() => undefined);
    });
    const settled = signals.settleEach(['wf0', 'wf1', 'wf2', 'wf3', 'wf4']);
    await jest.advanceTimersByTimeAsync(10_000);
    expect([...(await settled)]).toEqual(['wf0']);
    expect(started).toEqual(['wf0', 'wf1', 'wf2', 'wf3']);
    expect(send.mock.calls.map(([, job]) => job as unknown)).toEqual([{ workflowId: 'wf4' }]);
  });

  it('never fails the move over a health that cannot be read', async () => {
    signals.registerInline(() => Promise.resolve());
    reader.mockRejectedValueOnce(new Error('the database is away'));
    expect(await signals.settle('wf', 'env-production')).toBeNull();
  });
});
