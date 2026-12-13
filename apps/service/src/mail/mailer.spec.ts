import { Logger } from '@nestjs/common';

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
});
