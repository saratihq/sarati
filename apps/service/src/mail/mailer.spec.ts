import { Logger } from '@nestjs/common';

import { MailLimitReached, MailUnavailable } from './mail-errors';
import { MailPaused } from './mail-pause';
import { Mailer, type MailTransport } from './mailer';

describe('Mailer', () => {
  const envelope = {
    purpose: 'invite' as const,
    ref: 'ref-1',
    to: 'pat@acme.example',
    idempotencyKey: 'k',
  };

  afterEach(() => jest.restoreAllMocks());

  it('composes a message only when there is a transport to send it', async () => {
    const compose = (): never => {
      throw new TypeError('Invalid URL');
    };
    await expect(new Mailer(null).send(envelope, compose)).resolves.toEqual({ sent: false });
  });

  it('logs a sent message by its purpose, its id and how the provider knows it, never its address', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const transport: MailTransport = {
      description: 'through a test transport',
      deliver: () => Promise.resolve('Resend id 4ef9a1c0'),
    };
    const content = { subject: 's', text: 't', html: 'h' };
    await expect(new Mailer(transport).send(envelope, () => content)).resolves.toEqual({
      sent: true,
      trace: 'Resend id 4ef9a1c0',
    });
    expect(log.mock.calls.map(([line]) => line)).toEqual(['Emailed invite ref-1: Resend id 4ef9a1c0']);
  });

  describe('pausing', () => {
    const content = { subject: 's', text: 't', html: 'h' };
    const HOUR = 3_600_000;
    let deliver: jest.Mock;
    let mailer: Mailer;
    let warn: jest.SpyInstance;

    beforeEach(() => {
      jest.useFakeTimers({ now: new Date('2026-12-20T19:00:00.000Z') });
      deliver = jest.fn();
      mailer = new Mailer({ description: 'through a test transport', deliver });
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => jest.useRealTimers());

    it('sends nothing more until the time a spent sending limit names, saying so once a message, never the address', async () => {
      const until = new Date('2026-12-21T00:00:00.000Z');
      deliver.mockRejectedValueOnce(new MailLimitReached("Resend's daily limit is reached", 'daily', until));
      await expect(mailer.send(envelope, () => content)).rejects.toBeInstanceOf(MailLimitReached);
      expect(mailer.pause).toEqual({ reason: 'daily_limit', until });

      const skipped = mailer.send({ ...envelope, ref: 'ref-2' }, () => content);
      await expect(skipped).rejects.toBeInstanceOf(MailPaused);
      await expect(skipped).rejects.toMatchObject({
        status: 503,
        details: { code: 'mail_daily_limit_reached', retry_after_s: 5 * 3600 },
      });
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls.map(([line]) => line)).toEqual([
        "Could not email invite ref-1: MailLimitReached: Email could not be sent: Resend's daily limit is reached",
        "Could not email invite ref-2: MailPaused: This instance sends no email until 2026-12-21T00:00:00.000Z: its email provider's daily sending limit is reached.",
      ]);
      expect(warn.mock.calls.flat().join(' ')).not.toContain(envelope.to);

      jest.setSystemTime(until);
      expect(mailer.pause).toBeNull();
      deliver.mockResolvedValueOnce('Resend id 1');
      await expect(mailer.send(envelope, () => content)).resolves.toEqual({
        sent: true,
        trace: 'Resend id 1',
      });
    });

    it('pauses until it asks again for a spent monthly limit, its refusal naming no time, as Resend names none', async () => {
      const until = new Date('2026-12-21T00:00:00.000Z');
      deliver.mockRejectedValueOnce(
        new MailLimitReached("Resend's monthly limit is reached", 'monthly', until),
      );
      await expect(mailer.send(envelope, () => content)).rejects.toBeInstanceOf(MailLimitReached);
      expect(mailer.pause).toEqual({ reason: 'monthly_limit', until });

      const skipped = mailer.send({ ...envelope, ref: 'ref-2' }, () => content);
      await expect(skipped).rejects.toMatchObject({
        status: 503,
        message:
          "This instance sends no email for now: its email provider's monthly sending limit is reached.",
        details: { code: 'mail_monthly_limit_reached', retry_after_s: 5 * 3600 },
      });
      expect(deliver).toHaveBeenCalledTimes(1);
    });

    it('keeps the longer of two pauses, and is not paused by a provider that only failed', async () => {
      deliver.mockRejectedValueOnce(new MailUnavailable('Resend answered 500'));
      await expect(mailer.send(envelope, () => content)).rejects.toBeInstanceOf(MailUnavailable);
      expect(mailer.pause).toBeNull();

      const later = new Date(Date.now() + 5 * HOUR);
      mailer.pauseFor({ reason: 'daily_limit', until: later });
      mailer.pauseFor({ reason: 'unavailable', until: new Date(Date.now() + 60_000) });
      expect(mailer.pause).toEqual({ reason: 'daily_limit', until: later });

      const fresh = new Mailer({ description: 'through a test transport', deliver });
      fresh.pauseFor({ reason: 'unavailable', until: new Date(Date.now() + 60_000) });
      fresh.pauseFor({ reason: 'daily_limit', until: later });
      expect(fresh.pause).toEqual({ reason: 'daily_limit', until: later });
    });

    it('answers a paused send as the unavailable provider it waits out, in seconds left', async () => {
      mailer.pauseFor({ reason: 'unavailable', until: new Date(Date.now() + 59_500) });
      await expect(mailer.send(envelope, () => content)).rejects.toMatchObject({
        status: 503,
        message:
          "This instance sends no email until 2026-12-20T19:00:59.500Z: its email provider can't be reached or is refusing its email.",
        details: { code: 'mail_unavailable', retry_after_s: 60 },
      });
      expect(deliver).not.toHaveBeenCalled();
    });
  });
});
