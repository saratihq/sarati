import { DomainError } from '../common/domain-error';
import { dueAt, nextDueAt, parseScheduleProps, scheduleHealth } from './schedule';

describe('parseScheduleProps (create-time validation)', () => {
  it('accepts a plain interval; timezone defaults to UTC', () => {
    expect(parseScheduleProps({ interval_minutes: 15 })).toEqual({
      cron: null,
      intervalMinutes: 15,
      timezone: 'UTC',
    });
  });

  it('accepts a cron with an IANA timezone', () => {
    expect(parseScheduleProps({ cron: '0 9 * * 1-5', timezone: 'Europe/London' })).toEqual({
      cron: '0 9 * * 1-5',
      intervalMinutes: null,
      timezone: 'Europe/London',
    });
  });

  it('rejects BOTH cron and interval set, and NEITHER', () => {
    expect(() => parseScheduleProps({ cron: '* * * * *', interval_minutes: 5 })).toThrow(
      'Set exactly one of cron or interval_minutes',
    );
    expect(() => parseScheduleProps({})).toThrow('Set exactly one of cron or interval_minutes');
    expect(() => parseScheduleProps(null)).toThrow(DomainError);
  });

  it('treats an empty-string cron as unset (form-friendly)', () => {
    expect(parseScheduleProps({ cron: '', interval_minutes: 5 }).intervalMinutes).toBe(5);
  });

  it('rejects an interval under 1 minute, not a whole number, or over one year', () => {
    for (const bad of [0, -5, 2.5, '15', Number.NaN, 525_601, 1e15]) {
      expect(() => parseScheduleProps({ interval_minutes: bad })).toThrow(DomainError);
    }
    expect(parseScheduleProps({ interval_minutes: 1 }).intervalMinutes).toBe(1);
    expect(parseScheduleProps({ interval_minutes: 525_600 }).intervalMinutes).toBe(525_600);
  });

  it('rejects a cron the parser cannot parse', () => {
    // Note: cron-parser pads short expressions ("* * * *" is parser-valid), so
    // the reject set is what the PARSER refuses — the pinned validation rule.
    for (const bad of ['not a cron', '99 99 * * *', '* * * * * * *']) {
      expect(() => parseScheduleProps({ cron: bad })).toThrow('Invalid cron expression');
    }
  });

  it('rejects an unknown timezone (both modes) and a non-string cron', () => {
    expect(() => parseScheduleProps({ cron: '* * * * *', timezone: 'Mars/Olympus' })).toThrow(
      'Unknown timezone',
    );
    expect(() => parseScheduleProps({ interval_minutes: 5, timezone: 'nope' })).toThrow('Unknown timezone');
    expect(() => parseScheduleProps({ cron: 42 })).toThrow('cron must be a string');
  });
});

describe('due evaluation (one sweep tick)', () => {
  const at = (iso: string): Date => new Date(iso);

  it('interval: due exactly one interval after the last fire, not before', () => {
    const schedule = parseScheduleProps({ interval_minutes: 15 });
    const lastFire = at('2026-07-10T09:00:00Z');
    expect(nextDueAt(schedule, lastFire).toISOString()).toBe('2026-07-10T09:15:00.000Z');
    expect(dueAt(schedule, lastFire, at('2026-07-10T09:14:59Z'))).toBeNull();
    expect(dueAt(schedule, lastFire, at('2026-07-10T09:15:00Z'))?.toISOString()).toBe(
      '2026-07-10T09:15:00.000Z',
    );
  });

  it('cron: "weekdays at 9am" from a Friday mid-morning is next Monday 09:00', () => {
    const schedule = parseScheduleProps({ cron: '0 9 * * 1-5' });
    // 2026-07-10 is a Friday; 10:00 UTC is past that day's 09:00 fire.
    const next = nextDueAt(schedule, at('2026-07-10T10:00:00Z'));
    expect(next.toISOString()).toBe('2026-07-13T09:00:00.000Z'); // Monday
    expect(dueAt(schedule, at('2026-07-10T10:00:00Z'), at('2026-07-12T09:00:00Z'))).toBeNull(); // Sunday
    expect(dueAt(schedule, at('2026-07-10T10:00:00Z'), at('2026-07-13T09:00:30Z'))?.toISOString()).toBe(
      '2026-07-13T09:00:00.000Z',
    );
  });

  it('cron timezone: daily 09:00 Europe/London keeps wall-clock time across the DST shift', () => {
    const schedule = parseScheduleProps({ cron: '0 9 * * *', timezone: 'Europe/London' });
    // BST starts 2026-03-29 01:00 UTC. 09:00 local is 09:00Z before, 08:00Z after.
    const beforeShift = nextDueAt(schedule, at('2026-03-27T12:00:00Z'));
    expect(beforeShift.toISOString()).toBe('2026-03-28T09:00:00.000Z'); // GMT
    const acrossShift = nextDueAt(schedule, beforeShift);
    expect(acrossShift.toISOString()).toBe('2026-03-29T08:00:00.000Z'); // BST — still 09:00 local
  });

  it('cron DST edge: a spring-forward-nonexistent time fires shifted, not skipped', () => {
    // America/New_York 2026-03-08: 02:00→03:00, so 02:30 local does not exist.
    // cron-parser fires it at 03:30 EDT (07:30Z) instead of dropping the day.
    const schedule = parseScheduleProps({ cron: '30 2 * * *', timezone: 'America/New_York' });
    const onGapDay = nextDueAt(schedule, at('2026-03-07T12:00:00Z'));
    expect(onGapDay.toISOString()).toBe('2026-03-08T07:30:00.000Z');
    // The day after resumes the normal wall-clock time (02:30 EDT = 06:30Z).
    expect(nextDueAt(schedule, onGapDay).toISOString()).toBe('2026-03-09T06:30:00.000Z');
  });

  it('cron DST edge: a time that comes twice when the clocks go back fires once, at the first', () => {
    const schedule = parseScheduleProps({ cron: '30 2 * * *', timezone: 'Europe/Berlin' });
    const first = nextDueAt(schedule, at('2026-10-24T12:00:00Z'));
    expect(first.toISOString()).toBe('2026-10-25T00:30:00.000Z');
    expect(dueAt(schedule, at('2026-10-25T00:30:06Z'), at('2026-10-25T01:30:06Z'))).toBeNull();
    expect(nextDueAt(schedule, at('2026-10-25T00:30:06Z')).toISOString()).toBe('2026-10-26T01:30:00.000Z');
  });

  // The next occurrences of `cron` in `timezone`, each counted from a check six seconds after the last.
  const occurrences = (cron: string, timezone: string, from: string, count: number): string[] => {
    const schedule = parseScheduleProps({ cron, timezone });
    const found: string[] = [];
    let last = at(from);
    while (found.length < count) {
      const next = nextDueAt(schedule, last);
      found.push(next.toISOString().slice(0, 16));
      last = new Date(next.getTime() + 6_000);
    }
    return found;
  };

  it.each([
    ['Africa/Cairo', '0 0 * * *', '2026-04-22T22:00:06Z', ['2026-04-23T22:00', '2026-04-24T21:00']],
    ['America/Santiago', '30 0 * * *', '2026-09-05T04:30:06Z', ['2026-09-06T04:30', '2026-09-07T03:30']],
    ['America/Santiago', '30 0 * * 0', '2026-08-30T04:30:06Z', ['2026-09-06T04:30', '2026-09-13T03:30']],
    ['Antarctica/Troll', '30 1 * * *', '2026-03-28T01:30:06Z', ['2026-03-29T01:30', '2026-03-29T23:30']],
    ['Australia/Lord_Howe', '0 2 * * *', '2026-10-02T15:30:06Z', ['2026-10-03T15:30', '2026-10-04T15:00']],
  ])(
    'cron DST edge: %s skips the time of "%s", which fires as much later as its clocks move',
    (timezone, cron, from, fires) => {
      expect(occurrences(cron, timezone, from, 2)).toEqual(fires);
    },
  );

  it('cron DST edge: a skipped time and one that comes before it by then fire in their order, none lost', () => {
    // Lord Howe's clocks go from 02:00 to 02:30: 02:20 fires at 02:50, after 02:40.
    expect(occurrences('20,40 2 * * *', 'Australia/Lord_Howe', '2026-09-28T00:00:00Z', 14).slice(10)).toEqual(
      ['2026-10-03T15:40', '2026-10-03T15:50', '2026-10-04T15:20', '2026-10-04T15:40'],
    );
  });

  it('cron DST edge: clocks that go back by half an hour make a daily time fire once a day, not at every check', () => {
    const schedule = parseScheduleProps({ cron: '0 9 * * *', timezone: 'Australia/Lord_Howe' });
    let lastFire = at('2026-04-02T22:00:06Z');
    const fired: string[] = [];
    for (let now = lastFire.getTime() + 60_000; fired.length < 3; now += 60_000) {
      if (!dueAt(schedule, lastFire, new Date(now))) continue;
      lastFire = new Date(now);
      fired.push(lastFire.toISOString());
    }
    expect(fired).toEqual([
      '2026-04-03T22:00:06.000Z',
      '2026-04-04T22:30:06.000Z',
      '2026-04-05T22:30:06.000Z',
    ]);
  });

  it('cron DST edge: a cron of every hour goes on through the hour that comes twice', () => {
    expect(occurrences('*/30 * * * *', 'America/New_York', '2026-11-01T04:30:06Z', 5)).toEqual([
      '2026-11-01T05:00',
      '2026-11-01T05:30',
      '2026-11-01T06:00',
      '2026-11-01T06:30',
      '2026-11-01T07:00',
    ]);
  });

  it('tells its props and next run, no next run while it starts none, and nothing of props no check can read', () => {
    const lastFire = at('2026-07-10T09:00:06Z');
    const daily = { cron: '0 9 * * *', timezone: 'Asia/Dubai' };
    const told = { cron: '0 9 * * *', interval_minutes: null, timezone: 'Asia/Dubai' };
    expect(scheduleHealth(daily, lastFire, true)).toEqual({
      ...told,
      next_run_at: '2026-07-11T05:00:00.000Z',
    });
    expect(scheduleHealth(daily, lastFire, false)).toEqual({ ...told, next_run_at: null });
    expect(scheduleHealth({ interval_minutes: 15 }, lastFire, true)).toEqual({
      cron: null,
      interval_minutes: 15,
      timezone: 'UTC',
      next_run_at: '2026-07-10T09:15:00.000Z',
    });
    expect(scheduleHealth({ cron: 'at nine' }, lastFire, true)).toBeNull();
  });

  it('missed windows collapse: N overdue occurrences fire ONCE, stamped with the earliest', () => {
    const schedule = parseScheduleProps({ cron: '0 9 * * *' });
    // Cursor is 3 days stale (service down / trigger disabled): 3 windows missed.
    const staleCursor = at('2026-07-07T10:00:00Z');
    const now = at('2026-07-10T10:00:00Z');
    const fire = dueAt(schedule, staleCursor, now);
    expect(fire?.toISOString()).toBe('2026-07-08T09:00:00.000Z'); // earliest missed occurrence
    // The sweep advances the cursor to NOW on fire — re-evaluating immediately
    // is NOT due (one catch-up fire, no backfill flood)…
    expect(dueAt(schedule, now, now)).toBeNull();
    // …and the cadence resumes at the next real occurrence.
    expect(nextDueAt(schedule, now).toISOString()).toBe('2026-07-11T09:00:00.000Z');
  });

  it('interval missed windows collapse the same way', () => {
    const schedule = parseScheduleProps({ interval_minutes: 60 });
    const staleCursor = at('2026-07-10T00:00:00Z');
    const now = at('2026-07-10T05:30:00Z'); // 5 windows missed
    expect(dueAt(schedule, staleCursor, now)?.toISOString()).toBe('2026-07-10T01:00:00.000Z');
    expect(dueAt(schedule, now, now)).toBeNull(); // cursor advanced → one fire only
  });

  it('interval: counts from the start of the last fire’s minute, so a check earlier in its minute than the last is not too early', () => {
    const schedule = parseScheduleProps({ interval_minutes: 15 });
    const lastFire = at('2026-07-10T09:00:36.250Z');
    expect(dueAt(schedule, lastFire, at('2026-07-10T09:14:59.999Z'))).toBeNull();
    expect(dueAt(schedule, lastFire, at('2026-07-10T09:15:06Z'))?.toISOString()).toBe(
      '2026-07-10T09:15:00.000Z',
    );
  });
});

describe('a schedule over the checks of an hour', () => {
  // The second of its minute each check came at, in 61 minutes in a row of a running service.
  const SECONDS = [
    6, 6, 36, 6, 36, 6, 11, 5, 35, 5, 35, 5, 11, 5, 5, 5, 5, 5, 5, 5, 35, 5, 5, 5, 5, 11, 6, 6, 6, 6, 6, 6, 6,
    6, 6, 6, 6, 36, 6, 6, 6, 36, 36, 36, 6, 6, 7, 7, 7, 7, 7, 37, 7, 37, 7, 9, 3, 3, 3, 33, 3,
  ];
  const start = Date.parse('2026-12-23T00:00:00Z');
  const checks = SECONDS.map((second, minute) => new Date(start + (minute * 60 + second) * 1000));

  /** The minutes a schedule that fired at the first of `times` fires in at the others. */
  function firedIn(props: Record<string, unknown>, times: Date[]): number[] {
    const schedule = parseScheduleProps(props);
    const fired: number[] = [];
    let lastFire = times[0]!;
    for (const now of times.slice(1)) {
      if (!dueAt(schedule, lastFire, now)) continue;
      fired.push(Math.floor((now.getTime() - start) / 60_000));
      lastFire = now;
    }
    return fired;
  }
  const every = (n: number): number[] => Array.from({ length: 60 / n }, (_, i) => (i + 1) * n);

  it.each([1, 5, 15, 20, 60])('an interval of %i fires at each of its times, as its cron does', (n) => {
    const cron = n === 60 ? '0 * * * *' : `*/${n} * * * *`;
    expect(firedIn({ interval_minutes: n }, checks)).toEqual(every(n));
    expect(firedIn({ cron }, checks)).toEqual(every(n));
  });

  it.each([1, 5, 15, 20, 60])(
    'an interval of %i never fires twice when each check comes again 30 seconds later',
    (n) => {
      const again = checks.map((check) => new Date(check.getTime() + 30_000));
      const twice = [...checks, ...again].sort((a, b) => a.getTime() - b.getTime());
      expect(firedIn({ interval_minutes: n }, twice)).toEqual(every(n));
    },
  );

  it.each([1, 5, 15])('an interval of %i fires once after 40 minutes without a check, then goes on', (n) => {
    const fired = firedIn(
      { interval_minutes: n },
      checks.filter((_, minute) => minute === 0 || minute > 40),
    );
    expect(fired).toEqual(Array.from({ length: Math.ceil(20 / n) }, (_, i) => 41 + i * n));
  });
});
