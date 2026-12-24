import { supplied, suppliedName } from './letter';

const BREAK = '\u200b';

describe('text a person supplied', () => {
  it('stays one line of at most 80 characters, an emoji never cut in half', () => {
    expect(supplied('  Send\r\n\tinvoices\u2028now ')).toBe('Send invoices now');
    expect(supplied('😀'.repeat(100))).toBe('😀'.repeat(80));
  });

  it('loses what is invisible or turns the text around it, and keeps what scripts and emoji are written with', () => {
    expect(supplied('pay\u202eexe.pdf\u202c \u2066x\u2069\u200b\u00ad\ufeff')).toBe('payexe.pdf x');
    for (const written of ['می\u200cخواهم', 'क्\u200dष', '👩\u200d💻', '❤\ufe0f'])
      expect(supplied(written)).toBe(written);
  });

  it('a name is broken wherever a mail app would make a link of it, and nowhere else; an address meant to be read stays whole', () => {
    expect(suppliedName('evil.com')).toBe(`evil.${BREAK}com`);
    expect(suppliedName('https://evil.com')).toBe(`https:${BREAK}//evil.${BREAK}com`);
    expect(suppliedName('pay@evil.com')).toBe(`pay@${BREAK}evil.${BREAK}com`);
    expect(suppliedName('evil。com')).toBe(`evil。${BREAK}com`);
    expect(suppliedName('Send invoices. Daily: 9 @ noon.')).toBe('Send invoices. Daily: 9 @ noon.');
    expect(supplied('pat@example.com')).toBe('pat@example.com');
  });
});
