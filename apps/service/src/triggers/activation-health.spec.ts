import type { ActivationFault, FaultCause, FaultMoment } from './activation-fault';
import { type ActivationHealth, type TroubleKind, troubleOf } from './activation-health';

type Entry = Omit<ActivationHealth, 'trouble'>;

const NOW = new Date().toISOString();
const TWO_HOURS_AGO = new Date(Date.now() - 2 * 3_600_000).toISOString();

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
  updated_at: null,
  ...over,
});
const failed = { status: 'error', last_error: 'why' } as const;
const heldBack = { ...failed, held_back_by_slot: true, listening: false } as const;
const lastingFault = (during: FaultMoment, cause: FaultCause): ActivationFault => ({
  reason: 'why',
  during,
  cause,
  since: TWO_HOURS_AGO,
  tried_at: NOW,
  failing_ms: 2 * 3_600_000,
  refused_ms: cause === 'passing' ? 0 : 2 * 3_600_000,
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
