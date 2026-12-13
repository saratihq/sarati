import { createHash } from 'node:crypto';

import { Logger } from '@nestjs/common';

import { boundedRequest, where } from '../../common/bounded-request';
import { errorMessage } from '../../common/error-message';

const TIMEOUT_MS = 2_000;
const MAX_ANSWER_BYTES = 256 * 1024;
/** How long the check rests after an answer it could not use, so an outage costs one wait, not one per password. */
export const PWNED_PAUSE_MS = 10 * 60_000;
const WARN_EVERY_MS = 60 * 60_000;
const ENTRY = /^([0-9A-F]{35}):(\d+)$/i;

/** The first five hex digits of `password`'s SHA-1 — all of it that leaves the instance — and the rest, to find in the answer. */
export function rangeOf(password: string): { prefix: string; suffix: string } {
  const digest = createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase();
  return { prefix: digest.slice(0, 5), suffix: digest.slice(5) };
}

/** How many breaches a range answer counts for `suffix` — 0 for one it lists only as padding, or not at all; throws for an answer that is not a range listing. */
export function breachCountIn(answer: string, suffix: string): number {
  let count = 0;
  for (const line of answer.split(/\r?\n/)) {
    if (!line) continue;
    const entry = ENTRY.exec(line);
    if (!entry) throw new Error('its answer is not a list of hash suffixes and counts');
    if (entry[1]!.toUpperCase() === suffix) count = Number(entry[2]);
  }
  return count;
}

/** Have I Been Pwned's range API, by k-anonymity: only a password's SHA-1 prefix is sent, padded answers are asked for, and an answer it cannot use counts as no breach — an unreachable breach list never blocks a sign-in or sign-up — and rests the check for {@link PWNED_PAUSE_MS}, warning at most once an hour. */
export class PwnedPasswords {
  private readonly logger = new Logger(PwnedPasswords.name);
  private restingUntil = 0;
  private warnedAt = Number.NEGATIVE_INFINITY;

  /** `baseUrl` null asks nobody. */
  constructor(private readonly baseUrl: string | null) {}

  /** Whether the range API counts `password` in at least one breach. */
  async includes(password: string): Promise<boolean> {
    if (!this.baseUrl || Date.now() < this.restingUntil) return false;
    const { prefix, suffix } = rangeOf(password);
    const url = `${this.baseUrl}/range/${prefix}`;
    try {
      const answer = await boundedRequest(
        url,
        { method: 'GET', headers: { 'add-padding': 'true', 'user-agent': 'Sarati' } },
        { timeoutMs: TIMEOUT_MS, maxBytes: MAX_ANSWER_BYTES },
      );
      if (answer.status !== 200) throw new Error(`it answered ${answer.status}`);
      return breachCountIn(answer.text, suffix) > 0;
    } catch (err) {
      this.rest(this.baseUrl, errorMessage(err).replaceAll(prefix, '<prefix>'));
      return false;
    }
  }

  private rest(baseUrl: string, reason: string): void {
    const now = Date.now();
    this.restingUntil = now + PWNED_PAUSE_MS;
    if (now - this.warnedAt < WARN_EVERY_MS) return;
    this.warnedAt = now;
    this.logger.warn(
      `The online breached-password check at ${where(baseUrl)} failed (${reason}), so passwords are checked against the bundled list only for the next ${PWNED_PAUSE_MS / 60_000} minutes`,
    );
  }
}
