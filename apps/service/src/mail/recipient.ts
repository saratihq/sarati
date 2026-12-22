import { isIP } from 'node:net';
import { domainToASCII, domainToUnicode } from 'node:url';

import { isEmail } from 'class-validator';

import { DomainError } from '../common/domain-error';

const MAX_ADDRESS_LENGTH = 254;
const MAX_LOCAL_LENGTH = 64;
const LOCAL_PART = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The domain of the address Clerk sign-in stored when it could not read a person's own; no mail reaches it. */
export const CLERK_PLACEHOLDER_DOMAIN = 'users.clerk.local';

interface Parsed {
  local: string;
  /** The domain as it was given. */
  domain: string;
  /** The domain as UTS-46 maps it to ASCII. */
  ascii: string;
}

// The domain goes to UTS-46 as given: lowercasing it first in JavaScript turns a final Σ into ς, where UTS-46 makes σ.
function parse(raw: string): Parsed | null {
  const value = raw.trim();
  const at = value.lastIndexOf('@');
  if (at <= 0 || value.length > MAX_ADDRESS_LENGTH) return null;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  const ascii = domainToASCII(domain);
  if (local.length > MAX_LOCAL_LENGTH || !LOCAL_PART.test(local)) return null;
  if (!DOMAIN.test(ascii) || isIP(ascii) !== 0) return null;
  return `${local}@${ascii}`.length <= MAX_ADDRESS_LENGTH ? { local, domain, ascii } : null;
}

const lowerEach = (text: string): string => Array.from(text, (ch) => ch.toLowerCase()).join('');

/** One bare address mail can be sent to, its domain in ASCII as UTS-46 maps it, or null: no display name, comment, quote, group or IP address, at most 254 characters. */
export function parseRecipient(raw: string): string | null {
  const parsed = parse(raw);
  return parsed && `${parsed.local}@${parsed.ascii}`;
}

/** The mailbox `address` names, as its codes are counted: its local part in lower case and its domain in ASCII, or null when mail cannot be delivered to it. */
export function mailboxOf(address: string): string | null {
  const parsed = parse(address);
  return parsed && `${parsed.local.toLowerCase()}@${parsed.ascii}`;
}

/** The domain mail to `address` is delivered at, in ASCII as UTS-46 maps it, or null when mail cannot be delivered to it. */
export function mailDomainOf(address: string): string | null {
  return parse(address)?.ascii ?? null;
}

/** Whether the address an account holds can get mail: one mail can be delivered to, and not a Clerk placeholder. */
export function takesMail(address: string): boolean {
  const domain = mailDomainOf(address);
  return domain !== null && domain !== CLERK_PLACEHOLDER_DOMAIN;
}

/** `raw` as a domain in ASCII as UTS-46 maps it, whichever of its forms and letter cases it is written in; empty when UTS-46 refuses it. */
export function asciiDomain(raw: string): string {
  return domainToASCII(raw.trim());
}

/** {@link asciiDomain} of `raw` when mail can be delivered at it, else null. */
export function mailDomain(raw: string): string | null {
  const ascii = asciiDomain(raw);
  return DOMAIN.test(ascii) && isIP(ascii) === 0 ? ascii : null;
}

// UTS-46 leaves Cherokee in capitals, which lowercasing changes, so such a domain is held in ASCII.
function held({ local, ascii }: Parsed): string {
  const unicode = domainToUnicode(ascii);
  return `${local.toLowerCase()}@${unicode === unicode.toLowerCase() ? unicode : ascii}`;
}

/** The one spelling an account or invite holds the mailbox `raw` names under, whichever spelling of its domain `raw` is in, unchanged by lowercasing: its local part in lower case and its domain in Unicode as UTS-46 maps it, or in ASCII where lowercasing would change that; `raw` trimmed and lowercased when mail cannot be delivered to it. */
export function heldAddress(raw: string): string {
  const parsed = parse(raw);
  return parsed ? held(parsed) : raw.trim().toLowerCase();
}

/** The mailbox of the address an account holds `raw` under, as a sign-in finds it by {@link heldAddress}, so every spelling that finds one account names one mailbox: {@link mailboxOf} that held spelling, or the spelling itself when mail cannot be delivered to it. */
export function heldMailboxOf(raw: string): string {
  const address = heldAddress(raw);
  return mailboxOf(address) ?? address;
}

/** {@link heldAddress} of `raw` once mail can be delivered to it and its domain is written as its mailbox's ASCII or Unicode form, letter case apart, so no hidden or look-alike character names the mailbox; else null. */
export function acceptedAddress(raw: string): string | null {
  const parsed = parse(raw);
  if (!parsed) return null;
  const typed = lowerEach(parsed.domain);
  const address = held(parsed);
  const spelled = typed === parsed.ascii || typed === lowerEach(domainToUnicode(parsed.ascii));
  return spelled && isEmail(address) ? address : null;
}

/** {@link acceptedAddress} of `raw`, which an account or invite holds, or `email_invalid`. */
export function deliverableAddress(raw: string): string {
  const address = acceptedAddress(raw);
  if (address === null) {
    throw new DomainError('Enter an email address mail can be delivered to, like name@example.com.', 400, {
      code: 'email_invalid',
    });
  }
  return address;
}

/** Every lowercased spelling `address` may have been recorded under: as given, as an account holds it, and with its domain in ASCII and in Unicode. */
export function spellingsOf(address: string): string[] {
  const parsed = parse(address);
  const spellings = [address.trim().toLowerCase(), heldAddress(address)];
  if (parsed) {
    const local = parsed.local.toLowerCase();
    spellings.push(`${local}@${parsed.ascii}`, `${local}@${domainToUnicode(parsed.ascii).toLowerCase()}`);
  }
  return [...new Set(spellings)];
}
