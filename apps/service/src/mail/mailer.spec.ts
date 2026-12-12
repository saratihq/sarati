import { Mailer } from './mailer';

describe('Mailer', () => {
  it('composes a message only when there is a transport to send it', async () => {
    const envelope = {
      purpose: 'invite' as const,
      ref: 'ref-1',
      to: 'pat@acme.example',
      idempotencyKey: 'k',
    };
    const compose = (): never => {
      throw new TypeError('Invalid URL');
    };
    await expect(new Mailer(null).send(envelope, compose)).resolves.toEqual({ sent: false });
  });
});
