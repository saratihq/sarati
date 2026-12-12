import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { errorMessage } from '../../common/error-message';
import { dataFile } from '../../generation/data-dir';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './password';

/** The bundled list's file, in the service's `data/` folder. */
export const BREACHED_PASSWORDS_FILE = 'breached-passwords.txt';

const FORMAT = 'sarati-breached-passwords/1';
const UNUSABLE = /[\p{Cc}�]/u;

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** `password` as the list holds it: NFKC, in lower case, so a change of letter case alone is still found; normalised again, since lower case can make a sequence NFKC composes, so a key is its own key. */
export function breachKeyOf(password: string): string {
  return password.normalize('NFKC').toLowerCase().normalize('NFKC');
}

const listable = (key: string): boolean =>
  key.length >= MIN_PASSWORD_LENGTH && key.length <= MAX_PASSWORD_LENGTH && !UNUSABLE.test(key);

/** The bundled list's text from a password list with one password per line, such as SecLists': only the ones a password here could be, each as {@link breachKeyOf} gives it, once, sorted, under a header holding their count and checksum — the same text for the same passwords in any order. */
export function breachListText(source: string): string {
  const keys = new Set(
    source
      .split('\n')
      .map((line) => breachKeyOf(line.replace(/\r$/, '')))
      .filter(listable),
  );
  const body = [...keys]
    .sort()
    .map((key) => `${key}\n`)
    .join('');
  return `${FORMAT} ${keys.size} ${sha256(body)}\n${body}`;
}

/** The passwords a list's text holds; throws, saying what is wrong, for text that is not a whole, non-empty list {@link breachListText} wrote. */
export function parseBreachList(text: string): ReadonlySet<string> {
  const newline = text.indexOf('\n');
  const [format, count, checksum, ...rest] = (newline < 0 ? text : text.slice(0, newline)).split(' ');
  if (format !== FORMAT || rest.length > 0 || !/^[1-9]\d*$/.test(count ?? '')) {
    throw new Error(`its first line is not "${FORMAT} <count> <checksum>"`);
  }
  const body = text.slice(newline + 1);
  if (sha256(body) !== checksum) throw new Error('its checksum does not match what it holds');
  const keys = body.endsWith('\n') ? body.slice(0, -1).split('\n') : [];
  if (keys.length !== Number(count)) throw new Error(`it holds ${keys.length} passwords, not ${count}`);
  keys.forEach((key, i) => {
    if (!listable(key) || breachKeyOf(key) !== key || (i > 0 && keys[i - 1]! >= key)) {
      throw new Error(`line ${i + 2} is not a password this list would hold, in order`);
    }
  });
  return new Set(keys);
}

/** The breached passwords bundled with this build, read once as it starts: a list missing or damaged stops it, so no password is ever set unchecked. */
export class BreachedPasswords {
  private constructor(private readonly keys: ReadonlySet<string>) {}

  /** The list at `path`, the bundled one by default; throws, naming the file and what is wrong, when there is none or it is damaged. */
  static load(path: string | null = dataFile(__dirname, BREACHED_PASSWORDS_FILE)): BreachedPasswords {
    if (!path) {
      throw new Error(
        `The breached-password list (${BREACHED_PASSWORDS_FILE}) is missing from this build's data folder, so no password can be checked — reinstall this release.`,
      );
    }
    try {
      return new BreachedPasswords(parseBreachList(readFileSync(path, 'utf8')));
    } catch (err) {
      throw new Error(
        `The breached-password list ${path} can't be used (${errorMessage(err)}), so no password can be checked — reinstall this release.`,
      );
    }
  }

  /** How many passwords it holds. */
  get size(): number {
    return this.keys.size;
  }

  /** Whether `password`, in any letter case, is on the list. */
  includes(password: string): boolean {
    return this.keys.has(breachKeyOf(password));
  }
}
