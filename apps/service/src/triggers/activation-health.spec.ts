import type { ActivationFault, FaultCause, FaultMoment } from './activation-fault';
import { type ActivationHealth, type TroubleKind, troubleOf } from './activation-health';

type Entry = Omit<ActivationHealth, 'trouble'>;

const NOW = new Date().toISOString();
const START = Date.now();
const hoursAgo = (hours: number): string => new Date(START - hours * 3_600_000).toISOString();
const TWO_HOURS_AGO = hoursAgo(2);

const entry = (over: Partial<Entry> = {}): Entry => ({
  environment: 'production',
  environment_id: 'env',
  trigger_type: 'rss.new_item',
  kind: 'polling',
  active: true,
  held_back_by_slot: false,
  listening: true,
  status: 'ok',
  last_polled_at: NOW,
  last_error: null,
  last_refused_at: null,
  more_waiting: false,
  left_out: null,
  waiting_events: null,
  turned_away: null,
  thrown_away: null,
  updated_at: null,
  ...over,
});
const failed = { status: 'error', last_error: 'why' } as const;
const heldBack = { ...failed, held_back_by_slot: true, listening: false } as const;
const lastingFault = (during: FaultMoment, cause: FaultCause, hours = 2): ActivationFault => ({
  reason: 'why',
  during,
  cause,
  since: hoursAgo(hours),
  tried_at: NOW,
  failing_ms: hours * 3_600_000,
  refused_ms: cause === 'passing' ? 0 : hours * 3_600_000,
});

describe('what is wrong with a trigger', () => {
  it.each([
    ['works', entry(), null, null],
    ['was never called', entry({ kind: 'webhook', status: 'idle', last_polled_at: null }), null, null],
    [
      'is paused, whatever its row says',
      entry({ ...heldBack, active: false, status: 'paused' }),
      ['slot', 'account'],
      null,
    ],
    [
      'waits for its first account',
      entry(heldBack),
      ['slot', 'unassigned'],
      ['not_listening', 'account', false],
    ],
    ['lost its account', entry(heldBack), ['slot', 'account'], ['not_listening', 'account', true]],
    [
      'is held, and still fires',
      entry({ ...heldBack, kind: 'registered_webhook', listening: true }),
      ['slot', 'account'],
      ['held', 'account', false],
    ],
    [
      "couldn't be set up",
      entry({ ...failed, listening: false }),
      ['set_up', 'refused'],
      ['not_listening', 'trigger', true],
    ],
    [
      "couldn't be set up for a while",
      entry({ ...failed, listening: false }),
      ['set_up', 'passing'],
      ['not_listening', 'trigger', false],
    ],
    ['is still being set up', entry({ listening: false }), null, ['not_listening', null, false]],
    ['is told no at each check', entry(failed), ['check', 'refused'], ['failing', 'trigger', true]],
    ['fails its checks for a while', entry(failed), ['check', 'passing'], ['failing', 'trigger', false]],
    ["has a version its checks can't run", entry(failed), ['check', 'version'], ['failing', 'version', true]],
    ['failed before this was recorded', entry(failed), null, ['failing', null, false]],
    [
      'waits for room',
      entry({ ...failed, status: 'at_run_limit' }),
      ['check', 'no_room'],
      ['waiting', null, false],
    ],
    [
      'refuses its calls',
      entry({ ...failed, kind: 'webhook', last_refused_at: NOW }),
      ['call', 'version'],
      ['refusing', 'version', true],
    ],
    [
      "had an event that couldn't start a run",
      entry({ ...failed, kind: 'composio_subscription' }),
      ['event', 'refused'],
      null,
    ],
    [
      "has a version its app's events can't run",
      entry({ ...failed, kind: 'composio_subscription' }),
      ['event', 'version'],
      ['failing', 'version', true],
    ],
    [
      'its app no longer sends events for',
      entry({ ...failed, kind: 'composio_subscription' }),
      ['pause', 'refused'],
      ['failing', 'trigger', true],
    ],
    [
      'is held, and known to get no events',
      entry({ ...heldBack, kind: 'composio_subscription', listening: true }),
      ['pause', 'account'],
      ['not_listening', 'account', true],
    ],
    [
      'is still at its app after a failed delete',
      entry({ ...failed, kind: 'registered_webhook' }),
      ['delete', 'refused'],
      null,
    ],
  ] as Array<
    [string, Entry, [FaultMoment, FaultCause] | null, [TroubleKind, string | null, boolean] | null]
  >)('one that %s', (_, health, fault, expected) => {
    const trouble = troubleOf(health, fault && lastingFault(...fault));
    expect(trouble && [trouble.kind, trouble.fix, trouble.lasting]).toEqual(expected);
    expect(trouble?.since ?? null).toBe(expected && fault ? TWO_HOURS_AGO : null);
  });

  it.each([
    ['whose account is not active, sent nothing since', 2, hoursAgo(3), ['not_listening', true]],
    ['whose account is not active, never sent anything', 2, null, ['not_listening', true]],
    ['whose account has not been active for less than an hour', 0.9, hoursAgo(3), ['held', false]],
    ['whose account is not active, but which was sent something since', 2, hoursAgo(1), ['held', false]],
  ] as Array<[string, number, string | null, [TroubleKind, boolean]]>)(
    'a Composio trigger %s, is taken for what it is',
    (_, hours, last_polled_at, expected) => {
      const held = { ...failed, held_back_by_slot: true, last_polled_at } as const;
      const of = (kind: Entry['kind']) =>
        troubleOf(entry({ ...held, kind }), lastingFault('slot', 'account', hours))!;
      const trouble = of('composio_subscription');
      expect([trouble.kind, trouble.lasting]).toEqual(expected);
      expect(of('registered_webhook').kind).toBe('held');
    },
  );

  it.each([
    ['refused', 0, ['failing', false]],
    ['refused', 1, ['failing', true]],
    ['passing', 23, null],
    ['passing', 24, ['failing', true]],
  ] as Array<[FaultCause, number, [TroubleKind, boolean] | null]>)(
    'a Composio trigger whose renewal is %s for %s hours is failing once that is no passing trouble',
    (cause, hours, expected) => {
      const live = entry({ ...failed, kind: 'composio_subscription' });
      const trouble = troubleOf(live, lastingFault('set_up', cause, hours));
      expect(trouble && [trouble.kind, trouble.lasting]).toEqual(expected);
    },
  );

  describe('while events its app sent wait', () => {
    const FIRST_CAME = hoursAgo(5);
    const waits = { waiting_events: { count: 2, since: FIRST_CAME } };
    const push = { ...failed, ...waits, kind: 'composio_subscription' } as const;

    it.each([
      ['for room, since its last found none', push, ['event', 'no_room'], ['waiting', null, TWO_HOURS_AGO]],
      [
        'behind others, its last failing for another reason',
        push,
        ['event', 'refused'],
        ['waiting', null, FIRST_CAME],
      ],
      [
        'with nothing recorded',
        { ...push, status: 'idle', last_error: null },
        null,
        ['waiting', null, FIRST_CAME],
      ],
      ['while its renewal fails for now', push, ['set_up', 'passing'], ['waiting', null, FIRST_CAME]],
      ['under a version that can’t run', push, ['event', 'version'], ['failing', 'version', TWO_HOURS_AGO]],
      ['while its renewal is refused', push, ['set_up', 'refused'], ['failing', 'trigger', TWO_HOURS_AGO]],
      [
        'while it is not set up',
        { ...push, listening: false },
        ['set_up', 'refused'],
        ['not_listening', 'trigger', TWO_HOURS_AGO],
      ],
      [
        'while its account holds it',
        { ...push, kind: 'registered_webhook', held_back_by_slot: true },
        ['slot', 'account'],
        ['held', 'account', TWO_HOURS_AGO],
      ],
    ] as Array<
      [string, Partial<Entry>, [FaultMoment, FaultCause] | null, [TroubleKind, string | null, string]]
    >)('%s, the more serious comes first and the time is of what is told', (_, over, fault, expected) => {
      const trouble = troubleOf(entry(over), fault && lastingFault(...fault))!;
      expect([trouble.kind, trouble.fix, trouble.since]).toEqual(expected);
      if (trouble.kind === 'waiting')
        expect(trouble).toMatchObject({ since_at_least: false, lasting: false });
    });

    it('nothing is wrong with one somebody stopped', () => {
      expect(troubleOf(entry({ ...push, active: false }), null)).toBeNull();
    });
  });

  it('is what the card worked out by itself before, but for a version none of an app’s events can run', () => {
    const polled = (e: Entry): boolean => e.kind === 'polling' || e.kind === 'schedule';
    const asBefore = (e: Entry): TroubleKind | null => {
      if (!e.active) return null;
      if (!e.listening) return 'not_listening';
      if (e.held_back_by_slot) return 'held';
      if (!e.last_error) return null;
      if (e.last_refused_at) return 'refusing';
      if (!polled(e)) return null;
      return e.status === 'at_run_limit' ? 'waiting' : 'failing';
    };
    const flags = [true, false];
    const changed = new Set<string>();
    for (const kind of [
      'polling',
      'schedule',
      'webhook',
      'chat',
      'registered_webhook',
      'composio_subscription',
    ] as const)
      for (const active of flags)
        for (const listening of flags)
          for (const held_back_by_slot of flags)
            for (const status of ['error', 'at_run_limit', 'ok'] as const)
              for (const last_refused_at of [null, NOW])
                for (const cause of [
                  null,
                  'unassigned',
                  'account',
                  'version',
                  'refused',
                  'passing',
                  'no_room',
                ] as const) {
                  const last_error = status === 'ok' ? null : 'why';
                  const e = entry({
                    kind,
                    active,
                    listening,
                    held_back_by_slot,
                    status,
                    last_refused_at,
                    last_error,
                  });
                  const now =
                    troubleOf(e, cause && last_error ? lastingFault('event', cause) : null)?.kind ?? null;
                  if (now !== asBefore(e))
                    changed.add(`${polled(e) ? 'polled' : 'called'} ${cause}: ${asBefore(e)} → ${now}`);
                }
    expect([...changed]).toEqual(['called version: null → failing']);
  });
});
