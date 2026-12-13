import { Logger } from '@nestjs/common';

import { ShutdownDeadline } from '../common/shutdown-deadline';
import { MAIL_RETRY_DELAYS_MS, MailDispatcher } from './mail-dispatcher';
import { MailRecipientRefused, MailThrottled, MailUnavailable } from './mail-errors';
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
  let deadline: ShutdownDeadline;
  let dispatcher: MailDispatcher;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    send = jest.fn();
    deadline = new ShutdownDeadline();
    dispatcher = new MailDispatcher({ send } as unknown as Mailer, deadline);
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
