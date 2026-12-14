import { TOTP_PERIOD_S } from '../limits';
import {
  base32Decode,
  base32Encode,
  hotp,
  matchingTotpStep,
  newTotpSecret,
  otpauthUri,
  TOTP_SECRET_SHAPE,
  totpStepAt,
} from './totp';

const RFC_KEY = Buffer.from('12345678901234567890');
const RFC_SECRET = base32Encode(RFC_KEY).replace(/=+$/, '');

describe('HOTP (RFC 4226, Appendix D)', () => {
  it('gives the published code for counters 0 to 9', () => {
    expect(Array.from({ length: 10 }, (_, counter) => hotp(RFC_KEY, counter))).toEqual([
      '755224',
      '287082',
      '359152',
      '969429',
      '338314',
      '254676',
      '287922',
      '162583',
      '399871',
      '520489',
    ]);
  });
});

describe('TOTP (RFC 6238, Appendix B, SHA-1)', () => {
  const vectors: Array<[number, string]> = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ];

  it.each(vectors)('at T = %d gives %s, and its last six digits as the six-digit code', (seconds, code) => {
    const step = totpStepAt(seconds * 1000);
    expect(hotp(RFC_KEY, step, 8)).toBe(code);
    expect(hotp(RFC_KEY, step)).toBe(code.slice(2));
  });

  it('steps every 30 seconds', () => {
    expect(TOTP_PERIOD_S).toBe(30);
    expect(totpStepAt(29_999)).toBe(0);
    expect(totpStepAt(30_000)).toBe(1);
  });
});

describe('matchingTotpStep', () => {
  const at = 1111111111_000;
  const now = totpStepAt(at);
  const codeAt = (step: number) => hotp(RFC_KEY, step);

  it('takes the code of the step before, now and after, and no other', () => {
    expect(matchingTotpStep(RFC_SECRET, codeAt(now - 1), at, 0)).toBe(now - 1);
    expect(matchingTotpStep(RFC_SECRET, codeAt(now), at, 0)).toBe(now);
    expect(matchingTotpStep(RFC_SECRET, codeAt(now + 1), at, 0)).toBe(now + 1);
    expect(matchingTotpStep(RFC_SECRET, codeAt(now - 2), at, 0)).toBeNull();
    expect(matchingTotpStep(RFC_SECRET, codeAt(now + 2), at, 0)).toBeNull();
  });

  it('refuses a step at or before the last one proven', () => {
    expect(matchingTotpStep(RFC_SECRET, codeAt(now), at, now)).toBeNull();
    expect(matchingTotpStep(RFC_SECRET, codeAt(now), at, now - 1)).toBe(now);
    expect(matchingTotpStep(RFC_SECRET, codeAt(now - 1), at, now - 1)).toBeNull();
  });

  it('refuses a code that is not digits, and a secret that is not base32', () => {
    expect(matchingTotpStep(RFC_SECRET, '', at, 0)).toBeNull();
    expect(matchingTotpStep(RFC_SECRET, `${codeAt(now).slice(1)}x`, at, 0)).toBeNull();
    expect(matchingTotpStep(RFC_SECRET, `0${codeAt(now)}`, at, 0)).toBeNull();
    expect(matchingTotpStep('not base32!', codeAt(now), at, 0)).toBeNull();
  });
});

describe('base32 (RFC 4648, section 10)', () => {
  const vectors: Array<[string, string]> = [
    ['', ''],
    ['f', 'MY======'],
    ['fo', 'MZXQ===='],
    ['foo', 'MZXW6==='],
    ['foob', 'MZXW6YQ='],
    ['fooba', 'MZXW6YTB'],
    ['foobar', 'MZXW6YTBOI======'],
  ];

  it.each(vectors)('encodes %j as %s and decodes it back, padded or not', (text, encoded) => {
    expect(base32Encode(Buffer.from(text))).toBe(encoded);
    expect(base32Decode(encoded)?.toString()).toBe(text);
    expect(base32Decode(encoded.replace(/=+$/, ''))?.toString()).toBe(text);
  });

  it('refuses a character outside the alphabet, a dangling character, and stray bits', () => {
    expect(base32Decode('MY1')).toBeNull();
    expect(base32Decode('my')).toBeNull();
    expect(base32Decode('M')).toBeNull();
    expect(base32Decode('MZX')).toBeNull();
    expect(base32Decode('MZ')).toBeNull();
  });

  it('round-trips random bytes of every length', () => {
    for (let length = 0; length < 40; length++) {
      const bytes = Buffer.from(Array.from({ length }, (_, i) => (i * 97 + length * 31) & 0xff));
      expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
    }
  });
});

describe('newTotpSecret', () => {
  it('is 20 random bytes in unpadded base32, a new one each time', () => {
    const secrets = new Set(Array.from({ length: 50 }, newTotpSecret));
    expect(secrets.size).toBe(50);
    for (const secret of secrets) {
      expect(secret).toMatch(TOTP_SECRET_SHAPE);
      expect(base32Decode(secret)).toHaveLength(20);
    }
  });
});

describe('otpauthUri', () => {
  it('labels the secret with the issuer and the account, escaping each, and names its parameters', () => {
    expect(otpauthUri('JBSWY3DPEHPK3PXP', 'Sarati (sarati.example.com)', 'ada+work@example.com')).toBe(
      'otpauth://totp/Sarati%20(sarati.example.com):ada%2Bwork%40example.com' +
        '?secret=JBSWY3DPEHPK3PXP&issuer=Sarati%20(sarati.example.com)&algorithm=SHA1&digits=6&period=30',
    );
  });

  it('keeps a colon, a question mark or an ampersand in either part from splitting the label or the query', () => {
    const uri = new URL(otpauthUri('JBSWY3DPEHPK3PXP', 'A:B?C&D', 'x:y@z.example'));
    expect(uri.pathname.split(':')).toHaveLength(2);
    expect(uri.searchParams.get('issuer')).toBe('A:B?C&D');
    expect(uri.searchParams.get('secret')).toBe('JBSWY3DPEHPK3PXP');
  });
});
