import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import type { EnvConfig } from '../config/env.config';
import { HeldData } from '../runtime/held-data';
import { UncleanEnds } from '../runtime/unclean-ends';
import { LaunchGuard, START_LASTED_MS } from './launch-guard';

jest.mock('@dbos-inc/dbos-sdk', () => ({
  DBOSClient: { create: () => Promise.resolve({ destroy: () => Promise.resolve() }) },
}));
jest.mock('pg', () => ({
  Pool: class {
    on = jest.fn();
    query = () => Promise.resolve({ rows: [] });
  },
}));

const env = {
  databaseUrl: 'postgresql://orchestr:orchestr@localhost:5432/orchestr_svc',
  dbosSystemDatabaseUrl: '',
  dbosAppVersion: '',
  dbosExecutorId: '',
  stepOutputMaxBytes: 4_194_304,
} as EnvConfig;
const config = { get: () => env } as unknown as ConfigService<{ env: EnvConfig }, true>;

// The one row, as the statements of a start and a stop leave it.
function instance(): { starts: number; toldToStop: number | null; dataSource: DataSource } {
  const row = { starts: 0, toldToStop: null as number | null, dataSource: {} as DataSource };
  const query = (sql: string): Promise<unknown> => {
    if (sql.includes('RETURNING starts')) return Promise.resolve([{ starts: '7', failed: row.starts++ }]);
    if (sql.includes('strikes')) return Promise.resolve([]);
    if (sql.includes('told_to_stop')) row.toldToStop = 7;
    else if (sql.includes('unsettled_starts = 0')) row.starts = 0;
    return Promise.resolve([[], 1]);
  };
  const transaction = (work: (em: { query: typeof query }) => Promise<unknown>) => work({ query });
  row.dataSource = { query, manager: { query }, transaction } as unknown as DataSource;
  return row;
}

const guardOn = (dataSource: DataSource): LaunchGuard =>
  new LaunchGuard(dataSource, new HeldData(0), new UncleanEnds(dataSource), config);

describe('LaunchGuard, on whether a start lasted', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('counts a start as failed until the service has been up for a minute, not merely until it answers', async () => {
    const row = instance();
    const guard = guardOn(row.dataSource);
    await guard.beforeLaunch();
    guard.launched();

    await jest.advanceTimersByTimeAsync(START_LASTED_MS - 1);
    expect(row.starts).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(row.starts).toBe(0);
  });

  it('counts starts that end before that in a row, and none once one is stopped', async () => {
    const row = instance();
    for (let i = 0; i < 3; i++) await guardOn(row.dataSource).beforeLaunch();
    expect(row.starts).toBe(3);

    const stopped = guardOn(row.dataSource);
    await stopped.beforeLaunch();
    stopped.launched();
    expect(row.toldToStop).toBeNull();
    await stopped.toldToStop();
    expect(row).toMatchObject({ starts: 0, toldToStop: 7 });
  });

  it('counts a start that failed for a reason of its own as none and as told to stop, but not one that loading a run can have failed', async () => {
    const failing = async (err: unknown): Promise<number> => {
      const row = instance();
      const guard = guardOn(row.dataSource);
      await guard.beforeLaunch();
      await guard.failed(err);
      expect(row.toldToStop).toBe(row.starts === 0 ? 7 : null);
      return row.starts;
    };
    const coded = (err: Error, code: string): Error => Object.assign(err, { code });

    expect(await failing(coded(new Error('listen EADDRINUSE'), 'EADDRINUSE'))).toBe(0);
    expect(
      await failing(coded(new RangeError('options.port should be < 65536'), 'ERR_SOCKET_BAD_PORT')),
    ).toBe(0);
    expect(await failing('a reason that is no error')).toBe(0);
    expect(await failing(new RangeError('Invalid string length'))).toBe(1);
    expect(await failing(coded(new Error('Cannot create a string'), 'ERR_STRING_TOO_LONG'))).toBe(1);
    expect(
      await failing(
        new Error('the launch failed', { cause: new RangeError('Maximum call stack size exceeded') }),
      ),
    ).toBe(1);
  });

  it('lets a start that failed end though the database never answers', async () => {
    const row = instance();
    const guard = guardOn(row.dataSource);
    await guard.beforeLaunch();
    row.dataSource.query = () => new Promise(() => undefined);
    let ended = false;
    void guard.failed(new Error('listen EADDRINUSE')).then(() => (ended = true));
    await jest.advanceTimersByTimeAsync(4_999);
    expect(ended).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(ended).toBe(true);
  });

  it('leaves the row alone at a stop that comes before it marked its start', async () => {
    const row = instance();
    row.starts = 2;
    await guardOn(row.dataSource).toldToStop();
    expect(row).toMatchObject({ starts: 2, toldToStop: null });
  });
});
