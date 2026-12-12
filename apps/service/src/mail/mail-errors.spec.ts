import { cleanProviderText } from './mail-errors';
import { parseRecipient } from './recipient';

describe('provider text', () => {
  it.each([..."!#$%&'*+/=?^_`{|}~-."])(
    'takes out a whole address the recipient parser accepts with %j in its local part',
    (special) => {
      const address = `pat${special}lee@acme.example`;
      expect(parseRecipient(address)).toBe(address);
      expect(cleanProviderText(`550 5.1.1 <${address}>: unknown`)).toBe('550 5.1.1 <[address]>: unknown');
    },
  );

  it('names no address and no secret, and stops at 200 characters', () => {
    const text = cleanProviderText(
      `550 5.1.1 <pat.lee+ops@acme.example>: Recipient rejected for "Lee" <lee@x.example> sent with Bearer re_${'a'.repeat(32)} ${'x'.repeat(300)}`,
    );
    expect(text).not.toMatch(/acme\.example|x\.example|re_a/);
    expect(text).toContain('550 5.1.1 <[address]>');
    expect(text.length).toBeLessThanOrEqual(200);
  });
});
