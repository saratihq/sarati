import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DisposableDomains, disposableListText, parseDisposableList } from './disposable-domains';

const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const recount = (body: string): string =>
  `sarati-disposable-domains/1 ${body.split('\n').length - (body.endsWith('\n') ? 1 : 0)} ${sha(body)}\n${body}`;

describe('the throwaway-domain list', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'disposable-domains-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const listAt = (name: string, text: string): string => {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  };

  it('keeps each domain mail can be delivered at, in ASCII, once, in order, the same text in any order', () => {
    const text = disposableListText(
      'Mailinator.com\nbücher-wegwerf.de\r\n\n  \nnot a domain\nlocalhost\nmailinator.com\n',
    );
    expect(text.split('\n').slice(1)).toEqual(['mailinator.com', 'xn--bcher-wegwerf-wob.de', '']);
    expect(disposableListText('xn--bcher-wegwerf-wob.de\nmailinator.com\n')).toBe(text);
  });

  it.each([
    ['no header', 'mailinator.com\n'],
    ['no domains', disposableListText('localhost\n')],
    ['a count that is wrong', disposableListText('mailinator.com\n').replace(' 1 ', ' 2 ')],
    ['a checksum that is wrong', `${disposableListText('mailinator.com\n')}yopmail.com\n`],
    ['a line out of order', recount('yopmail.com\nmailinator.com\n')],
    ['a line in capitals', recount('Mailinator.com\n')],
    ['a line repeated', recount('mailinator.com\nmailinator.com\n')],
    ['a last line cut short', recount('mailinator.com\nyopmail.com')],
  ])('refuses a list with %s', (_, text) => {
    expect(() => parseDisposableList(text)).toThrow();
  });

  it('stops an instance open to sign-up when the bundled list is missing or damaged, naming the file', () => {
    expect(() => DisposableDomains.load(null)).toThrow(/disposable-email-domains\.txt\) is missing/);
    const damaged = listAt(
      'damaged.txt',
      disposableListText('mailinator.com\nyopmail.com\n').replace('yopmail', 'yopmai1'),
    );
    expect(() => DisposableDomains.load(damaged)).toThrow(
      /damaged\.txt can't be used \(its checksum does not match/,
    );
  });

  it('finds a listed domain and every domain below it, never a top-level domain alone or a look-alike', () => {
    const list = DisposableDomains.load(
      listAt('good.txt', disposableListText('mailinator.com\nco.uk.example\n')),
    );
    expect(list.includes('mailinator.com')).toBe(true);
    expect(list.includes('inbox.eu.mailinator.com')).toBe(true);
    expect(list.includes('notmailinator.com')).toBe(false);
    expect(list.includes('com')).toBe(false);
    expect(DisposableDomains.none().includes('mailinator.com')).toBe(false);
  });

  it('bundles the list this build checks, mailinator.com among it', () => {
    const bundled = DisposableDomains.load();
    expect(bundled.size).toBeGreaterThan(10_000);
    expect(bundled.includes('mailinator.com')).toBe(true);
    expect(bundled.includes('gmail.com')).toBe(false);
  });
});
