import { cleanProviderText, MailThrottled } from './mail-errors';

describe('provider text', () => {
  it('names no address and no secret, and stops at 200 characters', () => {
    const text = cleanProviderText(
      `550 5.1.1 <pat.lee+ops@acme.example>: Recipient rejected for "Lee" <lee@x.example> sent with Bearer re_${'a'.repeat(32)} ${'x'.repeat(300)}`,
    );
    expect(text).not.toMatch(/acme\.example|x\.example|re_a/);
    expect(text).toContain('550 5.1.1 <[address]>');
    expect(text.length).toBeLessThanOrEqual(200);
  });

  it('carries a throttle’s wait as retry_after_s only when the provider gave one', () => {
    expect(new MailThrottled('Resend answered 429', 7).details).toEqual({
      code: 'mail_throttled',
      retry_after_s: 7,
    });
    expect(new MailThrottled('the mail server answered 421', null).details).toEqual({
      code: 'mail_throttled',
    });
  });
});
