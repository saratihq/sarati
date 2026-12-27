import type { Night } from './nights';
import { ago, nightAsked, told } from './restore';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const night = (install: string, day: number, over: Partial<Night> = {}): Night => ({
  folder: `${install}/202701${String(day).padStart(2, '0')}T030000Z`,
  install,
  startedAt: new Date(Date.UTC(2027, 0, day, 3)),
  bytes: 50e6,
  versions: [],
  complete: true,
  small: false,
  ...over,
});

describe('the night SARATI_RESTORE names', () => {
  const nights = [night(A, 9, { complete: false }), night(A, 8), night(A, 7), night(A, 6, { small: true })];

  it('is the newest complete one for `latest`', () => {
    expect(nightAsked(nights, 'latest').folder).toBe(`${A}/20270108T030000Z`);
  });

  it('is the one named, by its folder or its time alone, a small one too', () => {
    expect(nightAsked(nights, `${A}/20270107T030000Z`).startedAt.getUTCDate()).toBe(7);
    expect(nightAsked(nights, '20270106T030000Z').startedAt.getUTCDate()).toBe(6);
  });

  it.each(['20270109T030000Z', '20270101T030000Z', '030000Z', '', 'Latest'])(
    'is none for %j, and the ones there are come with their time and size',
    (asked) => {
      expect(() => nightAsked(nights, asked)).toThrow(
        `SARATI_RESTORE names no complete copy. There are:\n  ${A}/20270108T030000Z  Friday 8 January, 03:00 UTC, 50 MB\n`,
      );
    },
  );

  it('is not guessed when there are two installs, or the newest is small', () => {
    const both = [night(B, 8), ...nights];
    expect(() => nightAsked(both, 'latest')).toThrow('more than one Sarati, so name one.');
    expect(() => nightAsked(both, '20270108T030000Z')).toThrow('names no complete copy');
    expect(nightAsked(both, `${B}/20270108T030000Z`).install).toBe(B);
    const small = [night(A, 9, { small: true }), night(A, 8)];
    expect(() => nightAsked(small, 'latest')).toThrow('much smaller than those before it');
    expect(nightAsked(small, '20270109T030000Z').small).toBe(true);
  });

  it('is none in a bucket without a complete copy', () => {
    expect(() => nightAsked([night(A, 9, { complete: false })], 'latest')).toThrow('holds no complete copy');
  });
});

describe('what the log says of the step "from now"', () => {
  it.each([
    [-5, 'less than an hour ago'],
    [0.9, 'less than an hour ago'],
    [1, '1 hour ago'],
    [47.9, '47 hours ago'],
    [48, '2 days ago'],
    [191, '7 days ago'],
  ])('says of a copy made %s hours before that it was made %s', (hours, said) => {
    const now = new Date('2027-01-08T12:00:00Z');
    expect(ago(new Date(now.getTime() - hours * 60 * 60_000), now)).toBe(said);
  });

  it('counts what ended, and names the runs whose decision is lost', () => {
    const since = new Date('2027-01-08T01:02:00Z');
    const lines = told({
      sessions: 2,
      agents: 1,
      keys: 3,
      invites: 0,
      runs: 1,
      triggers: 1,
      waitingEvents: 2,
      approvals: [{ runId: 'r1', workflowId: null, since }],
    });
    expect(lines).toEqual([
      'everybody signs in again: 2 sessions ended, 3 API keys revoked, 1 assistant disconnected, 0 open invites deleted.',
      '1 trigger will be set up again from now. 2 events that waited to start a run were deleted; the old Sarati may have run some of them.',
      '1 run that was going when the copy was made ended.',
      'nobody can decide these any more:',
      '  run r1 of workflow unknown, waiting since Friday 8 January, 01:02 UTC',
    ]);
  });
});
