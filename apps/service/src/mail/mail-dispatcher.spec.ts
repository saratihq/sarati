import { Logger } from '@nestjs/common';

import { ShutdownDeadline } from '../common/shutdown-deadline';
import { MAIL_RETRY_DELAYS_MS, MAIL_RETRY_JITTER, MailDispatcher } from './mail-dispatcher';
import { MailLimitReached, MailRecipientRefused, MailThrottled, MailUnavailable } from './mail-errors';
import { MailPaused, UNAVAILABLE_PAUSE_MS } from './mail-pause';
import type { Mailer, MailEnvelope } from './mailer';
import type { MailContent } from './templates/letter';

const ENVELOPE: MailEnvelope = {
  purpose: 'sign_up_code',
  ref: 'challenge-1',
  to: 'pat@acme.example',
  idempotencyKey: 'challenge-1:1',
};
const CONTENT: MailContent = { subject: 'Your Sarati code', text: '123456', html: '<p>123456</p>' };

describe('MailDispatcher', () => {
  let send: jest.Mock;
  let pauseFor: jest.Mock;
  let deadline: ShutdownDeadline;
  let dispatcher: MailDispatcher;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  let jitter: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    jitter = jest.spyOn(Math, 'random').mockReturnValue(0);
    send = jest.fn();
    pauseFor = jest.fn();
    deadline = new ShutdownDeadline();
    dispatcher = new MailDispatcher({ send, pauseFor } as unknown as Mailer, deadline);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const settle = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  it('sends what it composes once, under the envelope it was given', async () => {
    send.mockResolvedValue({ sent: true, trace: 'id-1' });
    dispatcher.dispatch(ENVELOPE, () => Promise.resolve(CONTENT));
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe(ENVELOPE);
    expect((send.mock.calls[0][1] as () => MailContent)()).toBe(CONTENT);
  });

  it('tries again after 5 and 30 seconds while the provider is unavailable or throttles it, then gives up and says so', async () => {
    send
      .mockRejectedValueOnce(new MailUnavailable('503'))
      .mockRejectedValueOnce(new MailThrottled('451'))
      .mockRejectedValueOnce(new MailUnavailable('503'));
    dispatcher.dispatch(ENVELOPE, () => Promise.resolve(CONTENT));
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(MAIL_RETRY_DELAYS_MS[0]! - 1);
    expect(send).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(MAIL_RETRY_DELAYS_MS[1]!);
    expect(send).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledWith('Gave up emailing sign_up_code challenge-1 after 3 tries');
    expect(MAIL_RETRY_DELAYS_MS).toEqual([5_000, 30_000]);
  });

  it('stretches each wait by up to a fifth at random, never shortening it, so sends refused together spread out', async () => {
    jitter.mockReturnValue(1 - Number.EPSILON);
    send.mockRejectedValue(new MailThrottled('Resend answered 429 rate_limit_exceeded'));
    dispatcher.dispatch(ENVELOPE, () => Promise.resolve(CONTENT));
    await settle();
    const [first, second] = MAIL_RETRY_DELAYS_MS as [number, number];
    await jest.advanceTimersByTimeAsync(first);
    expect(send).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(first * MAIL_RETRY_JITTER);
    expect(send).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(second * (1 + MAIL_RETRY_JITTER) - 1);
    expect(send).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(3);
    expect(jitter).toHaveBeenCalledTimes(2);
    expect(MAIL_RETRY_JITTER).toBe(0.2);
  });

  it('pauses mail for a minute once it gives up, and never before', async () => {
    send.mockRejectedValue(new MailUnavailable('503'));
    dispatcher.dispatch(ENVELOPE, () => Promise.resolve(CONTENT));
    await jest.advanceTimersByTimeAsync(MAIL_RETRY_DELAYS_MS[0]!);
    expect(pauseFor).not.toHaveBeenCalled();
    const before = Date.now();
    await jest.advanceTimersByTimeAsync(MAIL_RETRY_DELAYS_MS[1]!);
    expect(pauseFor).toHaveBeenCalledTimes(1);
    const [pause] = pauseFor.mock.calls[0] as [{ reason: string; until: Date }];
    expect(pause.reason).toBe('unavailable');
    expect(pause.until.getTime()).toBe(before + MAIL_RETRY_DELAYS_MS[1]! + UNAVAILABLE_PAUSE_MS);
    expect(UNAVAILABLE_PAUSE_MS).toBe(60_000);
  });

  it.each([
    ['throttling', [new MailUnavailable('503'), new MailThrottled('429 rate_limit_exceeded')]],
    ['a refused recipient', [new MailUnavailable('503'), new MailRecipientRefused('422 validation_error')]],
  ])(
    'pauses nothing once its last try ends in %s, which is about this message alone',
    async (_, refusals) => {
      for (const refusal of refusals) send.mockRejectedValueOnce(refusal);
      send.mockRejectedValue(refusals.at(-1));
      dispatcher.dispatch(ENVELOPE, () => Promise.resolve(CONTENT));
      await jest.advanceTimersByTimeAsync(60_000);
      expect(pauseFor).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'a spent daily limit',
      new MailLimitReached('429 daily_quota_exceeded', 'daily', new Date(Date.now() + 3_600_000)),
    ],
    [
      'a spent monthly limit',
      new MailLimitReached('429 monthly_quota_exceeded', 'monthly', new Date(Date.now() + 3_600_000)),
    ],
    ['paused mail', new MailPaused({ reason: 'daily_limit', until: new Date(Date.now() + 3_600_000) })],
  ])('never tries again after %s, and pauses nothing itself', async (_, refusal) => {
    send.mockRejectedValue(refusal);
    dispatcher.dispatch(ENVELOPE, () => Promise.resolve(CONTENT));
    await jest.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(pauseFor).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('sends a refused recipient nothing more, leaving the mailer’s own log to name it', async () => {
    send.mockRejectedValue(new MailRecipientRefused('550 5.1.1'));
    dispatcher.dispatch(ENVELOPE, () => Promise.resolve(CONTENT));
    await jest.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('names a failure that is no mail error by purpose and id, its addresses taken out', async () => {
    dispatcher.dispatch(ENVELOPE, () => Promise.reject(new Error('lookup failed for pat@acme.example')));
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      'Could not email sign_up_code challenge-1: lookup failed for [address]',
    );
  });

  it('drops a try still waiting once the service stops, and its stop waits for nothing more', async () => {
    send.mockRejectedValueOnce(new MailUnavailable('503'));
    dispatcher.dispatch(ENVELOPE, () => Promise.resolve(CONTENT));
    await settle();
    await dispatcher.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('The service is stopping, so sign_up_code challenge-1 was not emailed');
  });
});
