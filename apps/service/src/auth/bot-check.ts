import { createHash, randomUUID } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { BoundedRequestError, boundedRequest } from '../common/bounded-request';
import { DomainError } from '../common/domain-error';
import type { EnvConfig, TurnstileConfig } from '../config/env.config';

/** What a bot check was solved for, as the widget names it: a sign-up, by password or provider, or a reset request. */
export type BotCheckAction = 'sign_up' | 'password_reset';

/** How a token fared: Cloudflare vouched for it here, refused it, or could not be asked. */
export type BotVerdict = 'passed' | 'failed' | 'unavailable';

/** How long a Turnstile token lives once solved; siteverify answers `timeout-or-duplicate` after it. */
export const BOT_TOKEN_LIFETIME_MS = 300_000;

const ATTEMPTS = 2;
const TIMEOUT_MS = 5_000;
const MAX_ANSWER_BYTES = 16 * 1024;
const MAX_TOKEN_LENGTH = 2048;
// Codes that blame the token; every other refusal is the instance's or Cloudflare's, and fails closed as unavailable.
const VISITOR_FAULTS = new Set(['missing-input-response', 'invalid-input-response', 'timeout-or-duplicate']);

interface Siteverify {
  success?: unknown;
  hostname?: unknown;
  action?: unknown;
  'error-codes'?: unknown;
}

const wellFormed = (token: string | undefined): token is string =>
  token !== undefined && token.length > 0 && token.length <= MAX_TOKEN_LENGTH;

/** The answer to `bot_check_failed`: the token was refused, spent or missing. */
export function botCheckFailed(): DomainError {
  return new DomainError("We couldn't confirm you're a person. Complete the check and try again.", 400, {
    code: 'bot_check_failed',
  });
}

/** The answer to `bot_check_unavailable`: Cloudflare could not be asked, so a door that needs the check stays shut. */
export function botCheckUnavailable(): DomainError {
  return new DomainError(
    "The check that you're a person isn't working right now. Try again in a few minutes.",
    503,
    {
      code: 'bot_check_unavailable',
    },
  );
}

/** Cloudflare Turnstile on the public doors, when TURNSTILE_* is set: siteverify vouches for each token once, solved on FRONTEND_URL's host for the action the door names; a token is spent at its first use here, whatever siteverify says. */
@Injectable()
export class BotCheck {
  private readonly logger = new Logger(BotCheck.name);
  private readonly turnstile: TurnstileConfig | null;
  private readonly host: string;
  private readonly spent = new Map<string, number>();

  constructor(config: ConfigService<{ env: EnvConfig }, true>) {
    const env = config.get('env', { infer: true });
    this.turnstile = env.turnstile;
    this.host = new URL(env.frontendUrl).hostname;
  }

  /** The key the sign-in screen renders its widget with, or null when this instance has no bot check. */
  get siteKey(): string | null {
    return this.turnstile?.siteKey ?? null;
  }

  /** Refuse a request whose token does not pass — `bot_check_failed`, or `bot_check_unavailable` when Cloudflare cannot be asked; nothing is checked where there is no bot check. */
  async assertPassed(
    token: string | undefined,
    action: BotCheckAction,
    remoteIp: string | null,
  ): Promise<void> {
    const verdict = await this.verdict(token, action, remoteIp);
    if (verdict === 'failed') throw botCheckFailed();
    if (verdict === 'unavailable') throw botCheckUnavailable();
  }

  /** How `token` fares for `action`, siteverify asked under idempotency `key`; `passed` where there is no bot check. */
  async verdict(
    token: string | undefined,
    action: BotCheckAction,
    remoteIp: string | null,
    key: string = randomUUID(),
  ): Promise<BotVerdict> {
    if (!this.turnstile) return 'passed';
    if (!wellFormed(token) || !this.spend(token)) return 'failed';
    return this.judge(this.turnstile, token, action, remoteIp, key);
  }

  /** How `token` fares asked again under the `key` of the {@link verdict} that spent it here, whose answer never came. */
  async verdictAgain(
    token: string,
    action: BotCheckAction,
    remoteIp: string | null,
    key: string,
  ): Promise<BotVerdict> {
    if (!this.turnstile) return 'passed';
    if (!wellFormed(token)) return 'failed';
    return this.judge(this.turnstile, token, action, remoteIp, key);
  }

  private async judge(
    turnstile: TurnstileConfig,
    token: string,
    action: BotCheckAction,
    remoteIp: string | null,
    key: string,
  ): Promise<BotVerdict> {
    const answer = await this.siteverify(turnstile, token, remoteIp, key);
    if (answer === null) return 'unavailable';
    if (answer.success === true) return this.vouches(answer, action) ? 'passed' : 'failed';
    const reasons = Array.isArray(answer['error-codes']) ? answer['error-codes'].map(String) : [];
    if (reasons.length > 0 && reasons.every((reason) => VISITOR_FAULTS.has(reason))) return 'failed';
    this.logger.error(
      `Turnstile refused the check itself (${reasons.join(', ') || 'no reason given'}) — check TURNSTILE_SECRET_KEY`,
    );
    return 'unavailable';
  }

  // Cloudflare's test secrets answer for example.com and name no action, so only a real key's answer is held to both.
  private vouches(answer: Siteverify, action: BotCheckAction): boolean {
    if (this.turnstile!.testKeys) return true;
    if (answer.hostname === this.host && answer.action === action) return true;
    this.logger.warn(
      `Turnstile passed a token solved on ${JSON.stringify(answer.hostname)} for ${JSON.stringify(answer.action)}, not on ${this.host} for ${action} — FRONTEND_URL must be the address people sign up at`,
    );
    return false;
  }

  // Cloudflare's test site keys hand every visitor the same dummy token, which only a test secret accepts.
  private spend(token: string): boolean {
    if (this.turnstile!.testKeys) return true;
    const now = Date.now();
    for (const [key, at] of this.spent) {
      if (now - at < BOT_TOKEN_LIFETIME_MS) break;
      this.spent.delete(key);
    }
    const key = createHash('sha256').update(token).digest('hex');
    if (this.spent.has(key)) return false;
    this.spent.set(key, now);
    return true;
  }

  // One idempotency key across every retry, so a retried token is answered as before rather than as a duplicate.
  private async siteverify(
    turnstile: TurnstileConfig,
    token: string,
    remoteIp: string | null,
    key: string,
  ): Promise<Siteverify | null> {
    const body = JSON.stringify({
      secret: turnstile.secretKey,
      response: token,
      ...(remoteIp ? { remoteip: remoteIp } : {}),
      idempotency_key: key,
    });
    let fault = '';
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      try {
        const answer = await boundedRequest(
          turnstile.verifyUrl,
          { method: 'POST', headers: { 'content-type': 'application/json' }, body },
          { timeoutMs: TIMEOUT_MS, maxBytes: MAX_ANSWER_BYTES },
        );
        if (answer.status === 200 && answer.json && typeof answer.json === 'object') return answer.json;
        fault = `it answered ${answer.status}`;
        if (answer.status < 500) break;
      } catch (err) {
        if (!(err instanceof BoundedRequestError)) throw err;
        fault = err.message;
      }
    }
    this.logger.warn(
      `Turnstile siteverify could not vouch for a token (${fault}), so the door that asked stays shut`,
    );
    return null;
  }
}
