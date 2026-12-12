import { parseRecipient } from './recipient';

describe('parseRecipient', () => {
  it.each([
    ['pat@acme.example', 'pat@acme.example'],
    ['  Pat.Lee+ops@ACME.Example ', 'Pat.Lee+ops@acme.example'],
    ["o'brien@mail.acme.example", "o'brien@mail.acme.example"],
    ['pat@bücher.example', 'pat@xn--bcher-kva.example'],
  ])('takes %j as %j', (raw, address) => {
    expect(parseRecipient(raw)).toBe(address);
  });

  it.each([
    ['a display name', 'Pat <pat@acme.example>'],
    ['two addresses', 'pat@acme.example, lee@acme.example'],
    ['a quoted local part', '"pat lee"@acme.example'],
    ['a comment', 'pat(work)@acme.example'],
    ['a group', 'team: pat@acme.example;'],
    ['an IP address', 'pat@203.0.113.7'],
    ['an address literal', 'pat@[203.0.113.7]'],
    ['a line break', 'pat@acme.example\r\nBcc: x@evil.example'],
    ['no domain', 'pat@'],
    ['no local part', '@acme.example'],
    ['a bare host', 'pat@localhost'],
    ['a dot at the start', '.pat@acme.example'],
    ['two dots', 'pat..lee@acme.example'],
    ['a local part over 64', `${'a'.repeat(65)}@acme.example`],
    [
      'an address over 254',
      `pat@${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(60)}.example`,
    ],
  ])('refuses %s', (_case, raw) => {
    expect(parseRecipient(raw)).toBeNull();
  });
});
