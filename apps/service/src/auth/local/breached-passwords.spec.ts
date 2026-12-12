import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BreachedPasswords, breachKeyOf, breachListText, parseBreachList } from './breached-passwords';

const SOURCE = readFileSync(join(__dirname, '../../../test/breached-passwords/source.txt'), 'utf8');

describe('the breached-password list', () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'breached-passwords-'));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const listAt = (name: string, text: string): string => {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  };

  it('keeps each password a password here could be, once, as it compares them, in order', () => {
    const text = breachListText(
      'short\nPassword1234\npassword1234\r\nｐａｓｓｗｏｒｄ１２３４\n\n   \nzzzzzzzzzzzz\n',
    );
    expect(text.split('\n').slice(1)).toEqual(['password1234', 'zzzzzzzzzzzz', '']);
    expect([...parseBreachList(text)]).toEqual(['password1234', 'zzzzzzzzzzzz']);
  });

  it('writes the same file for the same passwords in any order', () => {
    const shuffled = SOURCE.split('\n').reverse().join('\n');
    expect(breachListText(shuffled)).toBe(breachListText(SOURCE));
  });

  it('leaves out passwords too long to set and lines no password could be', () => {
    const text = breachListText(
      `${'a'.repeat(201)}\n${'b'.repeat(200)}\nwith\u0000anull12\nreplaced�char1\n`,
    );
    expect([...parseBreachList(text)]).toEqual(['b'.repeat(200)]);
  });

  it('compares a password in any letter case or Unicode form', () => {
    expect(breachKeyOf('PassWord1234')).toBe('password1234');
    expect(breachKeyOf('ｐａｓｓｗｏｒｄ１２３４')).toBe('password1234');
  });

  it.each([
    ['H with a macron below', 'H\u0331ello-world-12'],
    ['T with a diaeresis', 'MAT\u0308THEW-PASSWORD'],
    ['J with a caron', 'J\u030Cournal-password'],
    ['W with a ring above', 'W\u030Aeekend-password'],
    ['Y with a ring above', 'Y\u030Aearly-password'],
    ['a dotted capital I', '\u0130stanbul-password'],
  ])(
    'keeps a password whose lower case composes, %s, as its own key, and lists and finds it',
    (_, password) => {
      const key = breachKeyOf(password);
      expect(breachKeyOf(key)).toBe(key);
      const list = parseBreachList(breachListText(`${password}\n`));
      expect([...list]).toEqual([key]);
      const bundled = BreachedPasswords.load(listAt('composed.txt', breachListText(`${key}\n`)));
      expect(bundled.includes(password)).toBe(true);
      expect(bundled.includes(password.normalize('NFC'))).toBe(true);
    },
  );

  it.each([
    ['no header', 'password1234\n'],
    ['another format', 'other-format/1 1 abc\npassword1234\n'],
    ['no passwords', breachListText('short\n')],
    ['a count that is wrong', breachListText('password1234\n').replace(' 1 ', ' 2 ')],
    ['a checksum that is wrong', `${breachListText('password1234\n')}zzzzzzzzzzzz\n`],
    ['a line out of order', reorder(breachListText('aaaaaaaaaaaa\nbbbbbbbbbbbb\n'))],
    ['a line not as it compares', recount('BBBBBBBBBBBB\n')],
    ['a line too short', recount('short\n')],
    ['a line repeated', recount('aaaaaaaaaaaa\naaaaaaaaaaaa\n')],
    ['a last line cut short', recount('aaaaaaaaaaaa\nbbbbbbbbbbbb')],
  ])('refuses a list with %s', (_, text) => {
    expect(() => parseBreachList(text)).toThrow();
  });

  it('stops the service when the bundled list is missing or damaged, naming the file', () => {
    expect(() => BreachedPasswords.load(null)).toThrow(/breached-passwords\.txt\) is missing/);
    expect(() => BreachedPasswords.load(join(dir, 'absent.txt'))).toThrow(/absent\.txt can't be used/);
    const damaged = listAt('damaged.txt', breachListText(SOURCE).replace(/\n[^\n]+\n$/, '\n'));
    expect(() => BreachedPasswords.load(damaged)).toThrow(
      /damaged\.txt can't be used \(its checksum does not match/,
    );
  });

  it('finds a listed password in any letter case, and no other', () => {
    const list = BreachedPasswords.load(listAt('good.txt', breachListText(SOURCE)));
    expect(list.includes('Password1234')).toBe(true);
    expect(list.includes('correct horse battery staple, but longer')).toBe(false);
  });

  it('bundles a list this build can read', () => {
    expect(BreachedPasswords.load().size).toBeGreaterThan(0);
  });
});

function recount(body: string): string {
  return `sarati-breached-passwords/1 ${body.split('\n').length - (body.endsWith('\n') ? 1 : 0)} ${sha(body)}\n${body}`;
}

function reorder(text: string): string {
  const [header, ...lines] = text.split('\n');
  const body = `${lines.slice(0, -1).reverse().join('\n')}\n`;
  return `${header!.split(' ').slice(0, 2).join(' ')} ${sha(body)}\n${body}`;
}

function sha(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
