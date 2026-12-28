import { ActionError, createDirectAuth, HttpClient } from '@sarati/actions-sdk';

import { DomainError } from '../common/domain-error';
import { ComposioRequestError } from '../connections/composio.provider';
import { unfinishedDataFull } from '../entitlements/run-limits';
import { ConnectionGoneError } from '../providers/sdk-trigger-auth';
import { WebhookAccountGoneError, WebhookCredentialError } from '../providers/sdk-webhook.provider';
import { failureOf, VersionCannotRun } from './activation-failure';
import {
  type ActivationFault,
  failedAt,
  type Failure,
  type FaultCause,
  type FaultMoment,
  faultOf,
  hasLasted,
  pauseEnded,
  WORKED,
} from './activation-fault';

const FULL = unfinishedDataFull('workspace', 1024);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse('2026-12-21T09:12:00.000Z');
const at = (ms: number): Date => new Date(START + ms);

interface Row {
  lastError: string | null;
  fault: ActivationFault | null;
  lastPolledAt: Date | null;
  updatedAt: Date;
}

const fresh = (over: Partial<Row> = {}): Row => ({
  ...WORKED,
  lastPolledAt: null,
  updatedAt: at(0),
  ...over,
});
const REFUSED: Failure = { during: 'check', cause: 'refused', reason: 'HTTP 401' };
const PASSING: Failure = { during: 'check', cause: 'passing', reason: 'HTTP 503' };

/** Fails `row` with `failure` every `everyMs` from `from` up to and with `to`. */
function failing(row: Row, failure: Failure, from: number, to: number, everyMs = MINUTE): Row {
  let last = row;
  for (let ms = from; ms <= to; ms += everyMs)
    last = { ...last, ...failedAt(last, failure, at(ms)), lastPolledAt: at(ms) };
  return last;
}
const lasts = (row: Row, ms: number): boolean => {
  const fault = faultOf(row);
  return fault !== null && hasLasted(fault, at(ms));
};

describe("a trigger's fault", () => {
  it('that the app says no to lasts an hour of checks after the first no, and one that may pass after a day in which none worked', () => {
    const working = fresh({ lastPolledAt: at(0) });
    expect(lasts(failing(working, REFUSED, MINUTE, 60 * MINUTE), 60 * MINUTE)).toBe(false);
    expect(lasts(failing(working, REFUSED, MINUTE, 61 * MINUTE), 61 * MINUTE)).toBe(true);
    expect(lasts(failing(working, PASSING, MINUTE, 24 * HOUR - MINUTE), 24 * HOUR - MINUTE)).toBe(false);
    expect(lasts(failing(working, PASSING, MINUTE, 24 * HOUR), 24 * HOUR)).toBe(true);
  });

  it('starts over with each check that works, however often it fails between', () => {
    let row = fresh({ lastPolledAt: at(0) });
    for (let day = 0; day < 3; day++) {
      row = failing(row, PASSING, day * 24 * HOUR + MINUTE, (day + 1) * 24 * HOUR - MINUTE);
      expect(lasts(row, (day + 1) * 24 * HOUR)).toBe(false);
      row = { ...row, ...WORKED, lastPolledAt: at((day + 1) * 24 * HOUR) };
    }
  });

  it('counts no time in which nobody asked: a service off for two days adds half an hour, and none since its last try', () => {
    const before = failing(fresh({ lastPolledAt: at(0) }), PASSING, MINUTE, HOUR);
    expect(lasts(before, 72 * HOUR)).toBe(false);
    const after = failing(before, PASSING, 49 * HOUR, 49 * HOUR);
    expect(faultOf(after)!.failing_ms).toBe(1.5 * HOUR);
    expect(faultOf(after)!.since).toBe(at(MINUTE).toISOString());

    const refused = failing(fresh({ lastPolledAt: at(0) }), REFUSED, MINUTE, 20 * MINUTE);
    expect(lasts(refused, 48 * HOUR)).toBe(false);
  });

  it('counts the time to its first failed check from the last that worked, and none for a trigger never checked', () => {
    const first = (row: Row): number => faultOf(failing(row, PASSING, 5 * MINUTE, 5 * MINUTE))!.failing_ms;
    expect([first(fresh({ lastPolledAt: at(0) })), first(fresh())]).toEqual([5 * MINUTE, 0]);
  });

  it('keeps when it began through other errors, but an app that says no counts only from there on', () => {
    const passing = failing(fresh({ lastPolledAt: at(0) }), PASSING, MINUTE, 2 * HOUR);
    const both = failing(passing, REFUSED, 2 * HOUR + MINUTE, 2 * HOUR + 30 * MINUTE);
    expect(faultOf(both)).toMatchObject({
      since: at(MINUTE).toISOString(),
      failing_ms: 2.5 * HOUR,
      refused_ms: 29 * MINUTE,
    });
    expect(lasts(both, 2 * HOUR + 30 * MINUTE)).toBe(false);
    expect(lasts(failing(both, REFUSED, 2 * HOUR + 31 * MINUTE, 3 * HOUR + MINUTE), 3 * HOUR + MINUTE)).toBe(
      true,
    );
  });

  it('of an account that is gone, a refused call or a version that can’t run lasts an hour after it began, with no try between', () => {
    for (const failure of [
      { during: 'slot', cause: 'account', reason: 'gone' },
      { during: 'call', cause: 'version', reason: 'loop' },
      { during: 'event', cause: 'version', reason: 'loop' },
      { during: 'pause', cause: 'refused', reason: 'no events' },
      { during: 'pause', cause: 'account', reason: 'gone' },
    ] as Failure[]) {
      const row = { ...fresh(), ...failedAt(fresh(), failure, at(0)) };
      expect([lasts(row, HOUR - 1), lasts(row, HOUR)]).toEqual([false, true]);
    }
  });

  it('never lasts where the trigger still starts runs, waits for its first account or for room, or only its delete failed', () => {
    for (const failure of [
      { during: 'slot', cause: 'unassigned', reason: 'none assigned' },
      { during: 'check', cause: 'no_room', reason: 'full' },
      { during: 'event', cause: 'passing', reason: 'this one' },
      { during: 'event', cause: 'refused', reason: 'this one' },
      { during: 'delete', cause: 'refused', reason: 'HTTP 401' },
    ] as Failure[]) {
      const row = failing(fresh({ lastPolledAt: at(0) }), failure, 0, 26 * HOUR, 10 * MINUTE);
      expect(lasts(row, 26 * HOUR)).toBe(false);
    }
  });

  it('is of its row’s error alone: another one, or none, that an earlier release wrote leaves nothing known', () => {
    const row = failing(fresh({ lastPolledAt: at(0) }), REFUSED, MINUTE, 2 * HOUR);
    expect(faultOf({ ...row, lastError: 'HTTP 500' })).toBeNull();
    expect(faultOf({ ...row, lastError: null })).toBeNull();
  });

  it('of a pause ends with it, but one held for its account goes on being held, since when it was', () => {
    const paused = (cause: FaultCause) =>
      failedAt(fresh(), { during: 'pause', cause, reason: 'gone' }, at(0));
    expect(pauseEnded(paused('refused'))).toEqual(WORKED);
    const held = paused('account');
    expect(pauseEnded(held)).toEqual({ lastError: 'gone', fault: { ...held.fault, during: 'slot' } });
    const refused = failedAt(fresh(), REFUSED, at(0));
    expect(pauseEnded(refused)).toEqual(refused);
  });

  it('there before this was recorded began at the last check, or once the slot was last refused, or before, in whatever words', () => {
    const old = fresh({ lastError: 'Unauthorised', lastPolledAt: at(0), updatedAt: at(-24 * HOUR) });
    const known = failing(old, REFUSED, MINUTE, 2 * MINUTE);
    expect(faultOf(known)).toMatchObject({
      since: at(0).toISOString(),
      first_seen_at: at(MINUTE).toISOString(),
    });
    const from = (during: FaultMoment, lastPolledAt: Date | null) =>
      failedAt({ ...old, lastPolledAt }, { during, cause: 'account', reason: 'gone' }, at(MINUTE)).fault;
    for (const [during, polled, since] of [
      ['slot', null, -24 * HOUR],
      ['slot', at(-48 * HOUR), -24 * HOUR],
      ['slot', at(0), 0],
      ['set_up', at(0), MINUTE],
      ['call', at(0), MINUTE],
    ] as Array<[FaultMoment, Date | null, number]>)
      expect(from(during, polled)).toMatchObject({
        since: at(since).toISOString(),
        first_seen_at: at(MINUTE).toISOString(),
      });
    const full = { ...old, lastError: FULL.message };
    expect(failedAt(full, REFUSED, at(MINUTE)).fault).not.toHaveProperty('first_seen_at');
  });

  it('there before this was recorded has lasted only an hour or a day after it was first seen', () => {
    const old = fresh({ lastError: 'HTTP 401', lastPolledAt: at(-20 * MINUTE), updatedAt: at(-24 * HOUR) });
    const held = {
      ...old,
      ...failedAt(old, { during: 'slot', cause: 'account', reason: 'HTTP 401' }, at(0)),
    };
    expect([lasts(held, HOUR - 1), lasts(held, HOUR)]).toEqual([false, true]);
    const refused = (ms: number): boolean => lasts(failing(old, REFUSED, 0, ms), ms);
    expect([refused(59 * MINUTE), refused(HOUR)]).toEqual([false, true]);
    const passing = (ms: number): boolean => lasts(failing(old, PASSING, 0, ms), ms);
    expect([passing(24 * HOUR - MINUTE), passing(24 * HOUR)]).toEqual([false, true]);
  });
});

describe('what a trigger failed for', () => {
  const answered = (status: number, message = 'the app said so') =>
    new ActionError({ code: 'http_error', status, message });

  it.each([
    ["a version that doesn't compile", new VersionCannotRun(new Error('Duplicate node id')), 'version'],
    ['no room for its runs', FULL, 'no_room'],
    ['a connection that is gone', new ConnectionGoneError(), 'refused'],
    ['a webhook credential the app rejects', new WebhookCredentialError('no'), 'refused'],
    ['a webhook whose account is gone', new WebhookAccountGoneError('gone'), 'refused'],
    ['an app that says no', answered(401), 'refused'],
    ['an app that may answer later', answered(503), 'passing'],
    ['an SDK error of no known kind', new ActionError({ message: 'what?', retryable: false }), 'passing'],
    ['a rate limit an app answers as a 403', answered(403, 'API rate limit exceeded'), 'passing'],
    ['a set-up that can’t work', new DomainError('no Composio API key is set'), 'refused'],
    ['a service of ours that is down', new DomainError('try later', 503), 'passing'],
    ['Composio saying no', new ComposioRequestError('no', 404), 'refused'],
    ['Composio having too much to do', new ComposioRequestError('slow down', 429), 'passing'],
    ['our own database', new Error('Connection terminated unexpectedly'), 'passing'],
  ] as Array<[string, unknown, string]>)('%s is %s', (_, err, cause) => {
    expect(failureOf(err, 'check').cause).toBe(cause);
  });

  it('is passing where Google says inside its error that too much was asked', async () => {
    const said = { error: { code: 403, message: 'User Rate Limit Exceeded' } };
    const fetchImpl = () => Promise.resolve(Response.json(said, { status: 403 }));
    const auth = createDirectAuth({ type: 'none' }, { type: 'none' }, { fetchImpl });
    const refusal: unknown = await new HttpClient()
      .get('https://www.googleapis.com/drive/v3/changes', { auth })
      .catch((err: unknown) => err);
    expect(failureOf(refusal, 'check').cause).toBe('passing');
  });
});
