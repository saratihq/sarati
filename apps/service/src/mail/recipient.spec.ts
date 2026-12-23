import {
  acceptedAddress,
  asciiDomain,
  deliverableAddress,
  heldAddress,
  heldMailboxOf,
  mailboxOf,
  mailDomain,
  mailDomainOf,
  parseRecipient,
  spellingsOf,
  takesMail,
} from './recipient';

describe('parseRecipient', () => {
  it.each([
    ['pat@acme.example', 'pat@acme.example'],
    ['  Pat.Lee+ops@ACME.Example ', 'Pat.Lee+ops@acme.example'],
    ["o'brien@mail.acme.example", "o'brien@mail.acme.example"],
    ['pat@bücher.example', 'pat@xn--bcher-kva.example'],
    ['pat@ΟΔΟΣ-1.test', 'pat@xn---1-k9b7bby.test'],
  ])('takes %j as %j', (raw, address) => {
    expect(parseRecipient(raw)).toBe(address);
  });

  it('maps every domain to ASCII as UTS-46 does, whatever code point it holds', () => {
    const differs: string[] = [];
    for (let cp = 0x80; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      for (const domain of [`a${String.fromCodePoint(cp)}-1.test`, `a${String.fromCodePoint(cp)}.test`]) {
        const mailbox = parseRecipient(`x@${domain}`);
        if (mailbox !== null && mailbox !== `x@${new URL(`http://${domain}`).host}`) differs.push(domain);
      }
    }
    expect(differs).toEqual([]);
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

describe('deliverableAddress', () => {
  it.each([
    ['  Pat@Acme.Example ', 'pat@acme.example'],
    ['pat@bücher.example', 'pat@bücher.example'],
    ['pat@BÜCHER.example', 'pat@bücher.example'],
    ['pat@xn--bcher-kva.example', 'pat@bücher.example'],
    ['pat@XN--BCHER-KVA.example', 'pat@bücher.example'],
    ['pat@straße.example', 'pat@straße.example'],
    ['pat@ΟΔΟΣ-1.test', 'pat@οδοσ-1.test'],
    ['pat@οδοσ-1.test', 'pat@οδοσ-1.test'],
    ['pat@οδος-1.test', 'pat@οδος-1.test'],
    ['pat@xn--f9dt7l.test', 'pat@xn--f9dt7l.test'],
    ['pat@XN--F9DT7L.test', 'pat@xn--f9dt7l.test'],
    ['pat@ᏣᎳᎩ.test', 'pat@xn--f9dt7l.test'],
    ['pat@ꮳꮃꭹ.test', 'pat@xn--f9dt7l.test'],
  ])('holds %j as %j', (raw, address) => {
    expect(deliverableAddress(raw)).toBe(address);
  });

  it.each([
    ['a soft hyphen', 'pat@sp\u00adell.example'],
    ['a zero-width space', 'pat@sp\u200bell.example'],
    ['a variation selector', 'pat@spell\ufe0f.example'],
    ['a combining grapheme joiner', 'pat@sp\u034fell.example'],
    ['a decomposed letter', 'pat@bu\u0308cher.example'],
    ['a mathematical letter', 'pat@\u{1d42c}pell.example'],
    ['a full-width letter', 'pat@\uff53pell.example'],
    ['a ligature', 'pat@\ufb00.example'],
    ['an ideographic full stop', 'pat@spell\u3002example'],
    ['a domain half in ASCII and half in Unicode', 'pat@xn--bcher-kva.bücher.example'],
    ['a trailing dot', 'pat@bücher.example.'],
    ['a quoted local part', '"pat"@bücher.example'],
    ['a UTF-8 local part', 'josé@acme.example'],
    ['no top-level domain of two letters', 'kim@acme.e'],
    ['a bare host', 'lee@host'],
    [
      'an address over 254',
      `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.example`,
    ],
  ])('refuses %s as email_invalid', (_case, raw) => {
    expect(acceptedAddress(raw)).toBeNull();
    expect(() => deliverableAddress(raw)).toThrow(
      expect.objectContaining({ status: 400, details: { code: 'email_invalid' } }),
    );
  });

  it('holds each address it takes in one spelling lowercasing leaves alone, which it takes again and which names the mailbox it was given, whatever code point its domain holds, in Unicode or in ASCII', () => {
    const astray: string[] = [];
    for (let cp = 0x80; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const typed = [`x@a${String.fromCodePoint(cp)}-1.test`, `X@A${String.fromCodePoint(cp)}.TEST`];
      for (const raw of [...typed, ...typed.map(mailboxOf).filter((mailbox) => mailbox !== null)]) {
        const held = acceptedAddress(raw);
        const kept = heldAddress(raw);
        if (kept !== kept.toLowerCase()) astray.push(raw);
        if (
          held !== null &&
          (held !== kept || mailboxOf(held) !== mailboxOf(raw) || acceptedAddress(held) !== held)
        )
          astray.push(raw);
      }
    }
    expect(astray).toEqual([]);
  });
});

describe('heldAddress', () => {
  it('spells every name of a mailbox one way, and an address mail cannot reach as it was given, lowercased', () => {
    for (const raw of [
      'Pat@bücher.example',
      'pat@xn--bcher-kva.example',
      'pat@BÜCHER.example',
      'pat@bü\u00adcher.example',
      'pat@\uff42ücher.example',
    ]) {
      expect([raw, heldAddress(raw)]).toEqual([raw, 'pat@bücher.example']);
    }
    expect(heldAddress(' "Pat"@Example.com ')).toBe('"pat"@example.com');
  });

  it('spells a domain UTS-46 leaves in capitals in ASCII, so lowercasing it changes nothing', () => {
    for (const raw of ['Pat@ᏣᎳᎩ.test', 'pat@ꮳꮃꭹ.test', 'pat@XN--F9DT7L.test']) {
      expect([raw, heldAddress(raw)]).toEqual([raw, 'pat@xn--f9dt7l.test']);
    }
    expect(heldAddress('pat@ᏣᎳᎩ.bücher.example')).toBe('pat@xn--f9dt7l.xn--bcher-kva.example');
  });
});

describe('mailboxOf', () => {
  it('names the mailbox in lower case with its domain in ASCII, or none for an address mail cannot reach', () => {
    expect(mailboxOf('Pat@Bücher.example')).toBe('pat@xn--bcher-kva.example');
    expect(mailboxOf('pat@ΟΔΟΣ-1.test')).toBe('pat@xn---1-k9b7bby.test');
    expect(mailboxOf('lee@host')).toBeNull();
  });
});

describe('mailDomainOf and mailDomain', () => {
  it('name the domain mail is delivered at in ASCII, whichever form and case it is written in, or none where mail cannot reach', () => {
    expect(mailDomainOf('Pat@BÜCHER.example')).toBe('xn--bcher-kva.example');
    expect(mailDomainOf('pat@xn--bcher-kva.example')).toBe('xn--bcher-kva.example');
    expect(mailDomainOf('pat@ａｃｍｅ.com')).toBe('acme.com');
    expect(mailDomainOf('lee@host')).toBeNull();
    expect(mailDomain(' Bücher.example ')).toBe('xn--bcher-kva.example');
    expect(mailDomain('127.0.0.1')).toBeNull();
    expect(asciiDomain('exa mple.com')).toBe('');
  });
});

describe('takesMail', () => {
  it('is false for the placeholder Clerk sign-in stored, however it is written, and for an address no mail can be sent to', () => {
    for (const none of ['user_2AbC@users.clerk.local', 'user_2abc@USERS.Clerk.local', 'lee@host', '']) {
      expect(takesMail(none)).toBe(false);
    }
    for (const some of [
      'pat@acme.com',
      'pat@clerk.local',
      'users.clerk.local@acme.com',
      'pat@bücher.example',
    ]) {
      expect(takesMail(some)).toBe(true);
    }
  });
});

describe('heldMailboxOf', () => {
  it('names one mailbox for every spelling a sign-in finds one account under, a letter that lowercases into ASCII included', () => {
    for (const raw of [
      'kim@bücher.example',
      'KIM@XN--BCHER-KVA.example',
      'Kim@BÜCHER.example',
      '\u212Aim@bücher.example',
      '\u212Aim@BÜCHER.example',
    ]) {
      expect([raw, heldMailboxOf(raw)]).toEqual([raw, 'kim@xn--bcher-kva.example']);
    }
    expect(heldMailboxOf('pat@ꮳꮃꭹ.test')).toBe('pat@xn--f9dt7l.test');
    expect(heldMailboxOf(' "Pat"@Example.com ')).toBe('"pat"@example.com');
  });

  it('names the mailbox of the spelling a sign-in looks up, whatever code point the local part typed holds', () => {
    const astray: string[] = [];
    for (let cp = 0x80; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const raw = `k${String.fromCodePoint(cp)}@Bücher.example`;
      const looked = heldAddress(raw);
      if (acceptedAddress(looked) === looked && heldMailboxOf(raw) !== mailboxOf(looked)) astray.push(raw);
    }
    expect(astray).toEqual([]);
  });
});

describe('spellingsOf', () => {
  it('names an address as given, as an account holds it, and with its domain in ASCII and in Unicode', () => {
    expect(spellingsOf('pat@xn--bcher-kva.example').sort()).toEqual([
      'pat@bücher.example',
      'pat@xn--bcher-kva.example',
    ]);
    expect(new Set(spellingsOf('Pat@Bü\u00adcher.example'))).toEqual(
      new Set(['pat@bü\u00adcher.example', 'pat@bücher.example', 'pat@xn--bcher-kva.example']),
    );
    expect(spellingsOf('pat@xn--f9dt7l.test').sort()).toEqual(['pat@xn--f9dt7l.test', 'pat@ꮳꮃꭹ.test']);
    expect(spellingsOf('pat@acme.example')).toEqual(['pat@acme.example']);
    expect(spellingsOf('not an address')).toEqual(['not an address']);
  });
});
