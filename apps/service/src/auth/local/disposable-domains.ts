import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { errorMessage } from '../../common/error-message';
import { dataFile } from '../../generation/data-dir';
import { mailDomain } from '../../mail/recipient';

/** The bundled list's file, in the service's `data/` folder. */
export const DISPOSABLE_DOMAINS_FILE = 'disposable-email-domains.txt';

const FORMAT = 'sarati-disposable-domains/1';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** The bundled list's text from a list with one domain per line, such as disposable-email-domains' blocklist: each domain mail can be delivered at, in ASCII, once, sorted, under a header holding their count and checksum — the same text for the same domains in any order. */
export function disposableListText(source: string): string {
  const domains = new Set(
    source.split('\n').flatMap((line) => {
      const domain = line.trim() ? mailDomain(line) : null;
      return domain ? [domain] : [];
    }),
  );
  const body = [...domains]
    .sort()
    .map((domain) => `${domain}\n`)
    .join('');
  return `${FORMAT} ${domains.size} ${sha256(body)}\n${body}`;
}

/** The domains a list's text holds; throws, saying what is wrong, for text that is not a whole, non-empty list {@link disposableListText} wrote. */
export function parseDisposableList(text: string): ReadonlySet<string> {
  const newline = text.indexOf('\n');
  const [format, count, checksum, ...rest] = (newline < 0 ? text : text.slice(0, newline)).split(' ');
  if (format !== FORMAT || rest.length > 0 || !/^[1-9]\d*$/.test(count ?? '')) {
    throw new Error(`its first line is not "${FORMAT} <count> <checksum>"`);
  }
  const body = text.slice(newline + 1);
  if (sha256(body) !== checksum) throw new Error('its checksum does not match what it holds');
  const domains = body.endsWith('\n') ? body.slice(0, -1).split('\n') : [];
  if (domains.length !== Number(count)) throw new Error(`it holds ${domains.length} domains, not ${count}`);
  domains.forEach((domain, i) => {
    if (mailDomain(domain) !== domain || (i > 0 && domains[i - 1]! >= domain)) {
      throw new Error(`line ${i + 2} is not a domain this list would hold, in order`);
    }
  });
  return new Set(domains);
}

/** The throwaway mail domains bundled with this build, read once as an instance open to sign-up starts: a list missing or damaged stops it, so no throwaway address is ever admitted unchecked. */
export class DisposableDomains {
  private constructor(private readonly domains: ReadonlySet<string>) {}

  /** The list at `path`, the bundled one by default; throws, naming the file and what is wrong, when there is none or it is damaged. */
  static load(path: string | null = dataFile(__dirname, DISPOSABLE_DOMAINS_FILE)): DisposableDomains {
    if (!path) {
      throw new Error(
        `The throwaway-domain list (${DISPOSABLE_DOMAINS_FILE}) is missing from this build's data folder, so OPEN_SIGNUP can't refuse throwaway addresses — reinstall this release.`,
      );
    }
    try {
      return new DisposableDomains(parseDisposableList(readFileSync(path, 'utf8')));
    } catch (err) {
      throw new Error(
        `The throwaway-domain list ${path} can't be used (${errorMessage(err)}), so OPEN_SIGNUP can't refuse throwaway addresses — reinstall this release.`,
      );
    }
  }

  /** A list that holds no domain, for an instance that admits no stranger. */
  static none(): DisposableDomains {
    return new DisposableDomains(new Set());
  }

  /** How many domains it holds. */
  get size(): number {
    return this.domains.size;
  }

  /** Whether mail to `domain`, in ASCII, is delivered at a listed domain or below one — a top-level domain alone is never listed. */
  includes(domain: string): boolean {
    const labels = domain.split('.');
    for (let i = 0; i < labels.length - 1; i++) {
      if (this.domains.has(labels.slice(i).join('.'))) return true;
    }
    return false;
  }
}
