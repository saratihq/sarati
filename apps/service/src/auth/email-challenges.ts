import { createHmac, hkdfSync, randomInt, timingSafeEqual } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { forgetRefusedAddress } from '../accounts/refused-address';
import { DomainError } from '../common/domain-error';
import type { EnvConfig } from '../config/env.config';
import { ADDRESS_CODE_LOCK_SPACE } from '../database/advisory-lock-spaces';
import { isIdShape, newId } from '../database/ids';
import { rawMutate, rawMutateReturning, rawQuery } from '../database/raw-query';
import { sqlOver, type Sql } from '../database/sql-port';
import { MailPaused } from '../mail/mail-pause';
import { Mailer } from '../mail/mailer';
import { mailboxOf } from '../mail/recipient';
import {
  CHALLENGE_KEPT_MS,
  CHALLENGE_TTL_MS,
  CODE_TTL_MS,
  GUESSES_PER_ADDRESS_PER_DAY,
  GUESSES_PER_CHALLENGE,
  GUESSES_PER_NETWORK_PER_DAY,
  RESEND_AFTER_MS,
  SENDS_PER_ADDRESS_PER_DAY,
  SENDS_PER_ADDRESS_PER_HOUR,
  SENDS_PER_CHALLENGE,
  SENDS_PER_NETWORK_PER_DAY,
  SENDS_PER_NETWORK_PER_HOUR,
} from './limits';

/** What an emailed code proves (persisted in `email_challenges.purpose`). */
export type ChallengePurpose = 'sign_up' | 'password_reset' | 'email_change';

/** A send a challenge owes once the transaction that started or renewed it commits. */
export interface ChallengeSend {
  id: string;
  email: string;
  /** The account a reset is for, or null for a sign-up and for an address with no account. */
  userId: string | null;
  /** Which send of its challenge this is, from 1; with the id it keys the send, so a retry never sends a code that no longer matches. */
  sendNumber: number;
  /** The code to email, or null for a challenge that only tells its address something, or nothing at all. */
  code: string | null;
  /** The invite the sign-up carries, or null. */
  inviteToken: string | null;
  /** How many more sends the challenge takes. */
  sendsLeft: number;
  /** Seconds the code just sent works for: 10 minutes, or what is left of the challenge's 30. */
  expiresInS: number;
}

/** A challenge not yet spent, as `waiting` finds it. */
export interface WaitingChallenge {
  /** Its id as stored, whatever case it was asked for in. */
  id: string;
  purpose: ChallengePurpose;
  email: string;
  /** The mailbox its codes go to, as `canonical_email` reads it, which its sends and guesses are counted against. */
  mailbox: string;
  /** The network that began it, as {@link networkKeyOf} keys it, which its sends and guesses are also counted against; null for one begun before networks were recorded. */
  requester: Buffer | null;
  /** The account a reset is for, or null. */
  userId: string | null;
  /** The invite the sign-up carries, or null. */
  inviteToken: string | null;
}

/** What a spent challenge carried, cleared from its row as it is spent. */
export interface SpentChallenge {
  email: string;
  /** The account a reset is for, or null. */
  userId: string | null;
  name: string | null;
  hashedPassword: string | null;
  inviteToken: string | null;
}

/** A code on its way, as the answer to the request that sent it says — the same whether or not its address has an account. */
export interface PendingCode {
  /** The challenge its code answers. */
  challenge_id: string;
  /** Seconds until it may be sent again. */
  resend_after: number;
  /** Seconds the code just sent works for. */
  expires_in: number;
  /** How many more times it may be sent. */
  resends_left: number;
}

/** The answer for `send`. */
export function pendingOf(send: ChallengeSend): PendingCode {
  return {
    challenge_id: send.id,
    resend_after: RESEND_AFTER_MS / 1000,
    expires_in: send.expiresInS,
    resends_left: send.sendsLeft,
  };
}

declare const matched: unique symbol;

/** A guess that matched its challenge's live code: only `judge` makes one, and only `consume` takes it. */
export type MatchedCode = {
  readonly id: string;
  readonly purpose: ChallengePurpose;
  readonly codeHash: string;
  readonly [matched]: true;
};

const DAY_SECONDS = 24 * 60 * 60;
const HOUR_SECONDS = 60 * 60;
const seconds = (ms: number): number => ms / 1000;

const guessesToday = (sameNetwork: boolean): string =>
  `SELECT count(*) FROM email_challenges d, unnest(d.guessed_at) AS g(at)
    WHERE d.mailbox = c.mailbox ${sameNetwork ? 'AND d.requester = c.requester' : ''}
      AND g.at > now() - make_interval(secs => ${DAY_SECONDS})`;
const GUESSES_TODAY = guessesToday(false);
const NETWORK_GUESSES_TODAY = guessesToday(true);

const waitFor = (waitSeconds: number | null) => (waitSeconds === null ? {} : { retry_after_s: waitSeconds });

/** The refusal for a challenge that is unknown, spent, out of guesses or past its time — one answer for every address — with, for one it knows, the seconds until its mailbox may be sent a code again. */
export function codeExpired(waitSeconds: number | null = null): DomainError {
  return new DomainError('This code can no longer be used. Ask for a new one.', 400, {
    code: 'code_expired',
    ...waitFor(waitSeconds),
  });
}

function codeInvalid(attemptsLeft: number, waitSeconds: number | null): DomainError {
  return new DomainError("That code isn't right.", 400, {
    code: 'code_invalid',
    attempts_left: attemptsLeft,
    ...waitFor(waitSeconds),
  });
}

function resendTooSoon(waitSeconds: number): DomainError {
  return new DomainError('A new code was just sent. Wait a moment before asking again.', 429, {
    code: 'resend_too_soon',
    retry_after_s: waitSeconds,
  });
}

/** The refusal for a send past a challenge's sends or past a budget, with the seconds until its mailbox has room, if it has none now. */
export function tooManyCodes(waitSeconds: number | null): DomainError {
  return new DomainError('No more codes can be sent for now. Try again later.', 429, {
    code: 'too_many_codes',
    ...waitFor(waitSeconds),
  });
}

function newCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

function sameHash(presented: string, held: string | null): boolean {
  if (held === null) return false;
  const a = Buffer.from(presented, 'hex');
  const b = Buffer.from(held, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

// A mailbox's sends and guesses take turns on one key, so each counts every one before it.
async function lockMailbox(em: EntityManager, mailbox: string): Promise<void> {
  await em.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [ADDRESS_CODE_LOCK_SPACE, mailbox]);
}

// `canonical_email` of the address as mail is delivered to it, so every +tag and Gmail spelling of a mailbox shares its lock and budgets.
async function mailboxFor(em: EntityManager, email: string): Promise<string> {
  const delivered = mailboxOf(email);
  if (!delivered) throw new Error('A code is emailed only to an address mail can be delivered to');
  const [row] = await rawQuery<{ mailbox: string }>(em, 'SELECT canonical_email($1) AS mailbox', [delivered]);
  return row!.mailbox;
}

/** The key a challenge's sends and guesses count against for the network that began it (`rateLimitKey`: an IPv4 address or an IPv6 /64), as an HMAC keyed from `SECRET_KEY`, so no address is stored. */
export function networkKeyOf(secretKey: string, network: string): Buffer {
  const key = Buffer.from(hkdfSync('sha256', secretKey, '', 'sarati:code-network', 32));
  return createHmac('sha256', key).update(network).digest();
}

/** End every code for one of `purposes` that `userId` has waiting, in the caller's transaction; spent rather than deleted, so its mailbox's budgets still count them. */
export async function endWaitingCodes(
  sql: Sql,
  userId: string,
  purposes: readonly ChallengePurpose[],
): Promise<void> {
  await sql(
    `WITH ended AS (
       UPDATE email_challenges SET consumed_at = now(), code_hash = NULL
        WHERE purpose = ANY($2::text[]) AND user_id = $1 AND consumed_at IS NULL RETURNING 1)
     SELECT count(*) FROM ended`,
    [userId, purposes],
  );
}

/** End every reset code `userId` has waiting, so a password set any way leaves none working. */
export function endPasswordResets(sql: Sql, userId: string): Promise<void> {
  return endWaitingCodes(sql, userId, ['password_reset']);
}

/** Delete every challenge a day past its last possible send or guess; how many it deleted. */
export function sweepChallenges(em: EntityManager): Promise<number> {
  return rawMutate(em, `DELETE FROM email_challenges WHERE created_at < now() - make_interval(secs => $1)`, [
    seconds(CHALLENGE_KEPT_MS),
  ]);
}

/** The one email-code primitive (constitution row 31): a code is an HMAC at rest, works 10 minutes from its send and once, and each guess is counted before it is judged, the same for every address, every budget counted per mailbox as `canonical_email` reads it: from the network that began its challenge, and from every network together; none begins or is sent again while mail is paused. */
@Injectable()
export class EmailChallenges {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly mailer: Mailer,
  ) {}

  /** Start a challenge for `email` in the caller's transaction, begun from `network`, while mail is not paused and after its mailbox's budget from that network and from every network allows a send: with `withCode`, a code to email; without, none, so the challenge only tells its address something, or nothing. */
  async issue(
    em: EntityManager,
    request: {
      purpose: ChallengePurpose;
      email: string;
      network: string;
      userId: string | null;
      withCode: boolean;
      inviteToken: string | null;
      signUp: { name: string; hashedPassword: string } | null;
    },
  ): Promise<ChallengeSend> {
    this.assertMailSends();
    const mailbox = await mailboxFor(em, request.email);
    const requester = networkKeyOf(this.secretKey, request.network);
    await lockMailbox(em, mailbox);
    await this.assertBudget(em, mailbox, requester);
    const id = newId();
    const code = request.withCode ? newCode() : null;
    const draft = request.withCode ? request.signUp : null;
    await rawQuery(
      em,
      `INSERT INTO email_challenges
         (id, purpose, email, mailbox, user_id, name, hashed_password, invite_token, code_hash, expires_at, requester)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(secs => $10), $11)`,
      [
        id,
        request.purpose,
        request.email,
        mailbox,
        request.userId,
        draft?.name ?? null,
        draft?.hashedPassword ?? null,
        request.inviteToken,
        code === null ? null : this.hashOf(id, request.purpose, code),
        seconds(CODE_TTL_MS),
        requester,
      ],
    );
    return {
      id,
      email: request.email,
      userId: request.userId,
      sendNumber: 1,
      code,
      inviteToken: request.inviteToken,
      sendsLeft: SENDS_PER_CHALLENGE - 1,
      expiresInS: seconds(CODE_TTL_MS),
    };
  }

  /** Challenge `id`, in any case, while it is not spent, or `code_expired`. */
  async waiting(id: string, purpose: ChallengePurpose): Promise<WaitingChallenge> {
    const [row] = isIdShape(id)
      ? await rawQuery<{
          id: string;
          email: string;
          mailbox: string;
          requester: Buffer | null;
          user_id: string | null;
          invite_token: string | null;
        }>(
          this.dataSource.manager,
          `SELECT id::text AS id, email, mailbox, requester, user_id, invite_token FROM email_challenges
            WHERE id = $1 AND purpose = $2 AND consumed_at IS NULL`,
          [id, purpose],
        )
      : [];
    if (!row) throw codeExpired();
    return {
      id: row.id,
      purpose,
      email: row.email,
      mailbox: row.mailbox,
      requester: row.requester,
      userId: row.user_id,
      inviteToken: row.invite_token,
    };
  }

  /** The newest `purpose` challenge naming account `userId`, begun from `network`, whose code still works and takes guesses, as the answer that sent it said, or null; one begun from another network is never handed out, so its guesses stay its own network's. */
  async liveCode(userId: string, purpose: ChallengePurpose, network: string): Promise<PendingCode | null> {
    const [row] = await rawQuery<{ id: string; sends: number; expires_in_s: number; wait_s: number }>(
      this.dataSource.manager,
      `SELECT id, sends, floor(extract(epoch FROM expires_at - now()))::int AS expires_in_s,
              greatest(0, ceil(extract(epoch FROM last_sent_at + make_interval(secs => $3) - now())))::int AS wait_s
         FROM email_challenges
        WHERE user_id = $1 AND purpose = $2 AND requester = $6 AND consumed_at IS NULL AND code_hash IS NOT NULL
          AND expires_at > now() AND attempts < $4 AND created_at > now() - make_interval(secs => $5)
        ORDER BY created_at DESC LIMIT 1`,
      [
        userId,
        purpose,
        seconds(RESEND_AFTER_MS),
        GUESSES_PER_CHALLENGE,
        seconds(CHALLENGE_TTL_MS),
        networkKeyOf(this.secretKey, network),
      ],
    );
    return row
      ? {
          challenge_id: row.id,
          resend_after: row.wait_s,
          expires_in: row.expires_in_s,
          resends_left: SENDS_PER_CHALLENGE - row.sends,
        }
      : null;
  }

  /** Spend one guess at `code` in a transaction of its own, so nothing after it refunds it, then judge it: the match, or `code_invalid` with the guesses left, or `code_expired`; once a challenge can take no more guesses, either says when its mailbox may be sent a code again, if not now. */
  async judge(challengeId: string, purpose: ChallengePurpose, code: string): Promise<MatchedCode> {
    const { id, mailbox, requester } = await this.waiting(challengeId, purpose);
    const presented = this.hashOf(id, purpose, code);
    // Returned, not thrown, so the guess commits before it is refused.
    const verdict = await this.dataSource.transaction(async (em): Promise<MatchedCode | DomainError> => {
      await lockMailbox(em, mailbox);
      const [spent] = await rawMutateReturning<{ code_hash: string | null; left: number }>(
        em,
        `UPDATE email_challenges c SET guessed_at = c.guessed_at || now()
          WHERE c.id = $1 AND c.purpose = $2 AND c.consumed_at IS NULL AND c.expires_at > now()
            AND c.created_at > now() - make_interval(secs => $3) AND c.attempts < $4
            AND (${NETWORK_GUESSES_TODAY}) < $5 AND (${GUESSES_TODAY}) < $6
         RETURNING c.code_hash,
                   least($4 - c.attempts, $5 - 1 - (${NETWORK_GUESSES_TODAY}), $6 - 1 - (${GUESSES_TODAY}))::int AS left`,
        [
          id,
          purpose,
          seconds(CHALLENGE_TTL_MS),
          GUESSES_PER_CHALLENGE,
          GUESSES_PER_NETWORK_PER_DAY,
          GUESSES_PER_ADDRESS_PER_DAY,
        ],
      );
      if (!spent) return codeExpired(await this.budgetWait(em, mailbox, requester));
      if (sameHash(presented, spent.code_hash)) return { id, purpose, codeHash: presented } as MatchedCode;
      const left = Math.max(0, spent.left);
      return codeInvalid(left, left === 0 ? await this.budgetWait(em, mailbox, requester) : null);
    });
    if (verdict instanceof DomainError) throw verdict;
    return verdict;
  }

  /** Spend the challenge a matched code proves, in the caller's transaction; `code_expired` once another verify spent it or a resend replaced that code. */
  async consume(em: EntityManager, proof: MatchedCode): Promise<SpentChallenge> {
    const [row] = await rawMutateReturning<{
      email: string;
      user_id: string | null;
      name: string | null;
      hashed_password: string | null;
      invite_token: string | null;
    }>(
      em,
      `UPDATE email_challenges c
          SET consumed_at = now(), code_hash = NULL, hashed_password = NULL, name = NULL, invite_token = NULL
         FROM (SELECT id, name, hashed_password, invite_token FROM email_challenges
                WHERE id = $1 AND purpose = $2 AND consumed_at IS NULL AND code_hash = $3
                FOR UPDATE) proven
        WHERE c.id = proven.id
       RETURNING c.email, c.user_id, proven.name, proven.hashed_password, proven.invite_token`,
      [proof.id, proof.purpose, proof.codeHash],
    );
    if (!row) throw codeExpired();
    if (row.user_id) await forgetRefusedAddress(sqlOver(em), row.user_id);
    return {
      email: row.email,
      userId: row.user_id,
      name: row.name,
      hashedPassword: row.hashed_password,
      inviteToken: row.invite_token,
    };
  }

  /** Send `challenge` again in the caller's transaction: a new code, the one before it dead and its guesses still counted, working 10 minutes or what is left of the challenge's 30; refused while mail is paused, too soon after the last, past its sends or past its mailbox's budget, and once it can take no more, saying when its mailbox may be sent a code again, if not now. */
  async resend(em: EntityManager, challenge: WaitingChallenge): Promise<ChallengeSend> {
    this.assertMailSends();
    const { id, purpose, email, mailbox, requester, userId } = challenge;
    await lockMailbox(em, mailbox);
    const [row] = await rawQuery<{ sends: number; code_hash: string | null; wait_s: number }>(
      em,
      `SELECT sends, code_hash,
              greatest(0, ceil(extract(epoch FROM last_sent_at + make_interval(secs => $3) - now())))::int AS wait_s
         FROM email_challenges
        WHERE id = $1 AND purpose = $2 AND consumed_at IS NULL AND attempts < $4
          AND created_at > now() - make_interval(secs => $5)
        FOR UPDATE`,
      [id, purpose, seconds(RESEND_AFTER_MS), GUESSES_PER_CHALLENGE, seconds(CHALLENGE_TTL_MS)],
    );
    if (!row) throw codeExpired(await this.budgetWait(em, mailbox, requester));
    if (row.wait_s > 0) throw resendTooSoon(row.wait_s);
    if (row.sends >= SENDS_PER_CHALLENGE) throw tooManyCodes(await this.budgetWait(em, mailbox, requester));
    await this.assertBudget(em, mailbox, requester);
    const code = row.code_hash === null ? null : this.codeOtherThan(id, purpose, row.code_hash);
    const [renewed] = await rawMutateReturning<{ sends: number; expires_in_s: number }>(
      em,
      `UPDATE email_challenges
          SET code_hash = $2, sent_at = sent_at || now(),
              expires_at = least(now() + make_interval(secs => $3), created_at + make_interval(secs => $4))
        WHERE id = $1
       RETURNING sends, floor(extract(epoch FROM expires_at - now()))::int AS expires_in_s`,
      [
        id,
        code === null ? null : this.hashOf(id, purpose, code),
        seconds(CODE_TTL_MS),
        seconds(CHALLENGE_TTL_MS),
      ],
    );
    return {
      id,
      email,
      userId,
      sendNumber: renewed!.sends,
      code,
      inviteToken: challenge.inviteToken,
      sendsLeft: SENDS_PER_CHALLENGE - renewed!.sends,
      expiresInS: renewed!.expires_in_s,
    };
  }

  // Before a mailbox is locked or counted, so every address is refused alike and nothing is charged.
  private assertMailSends(): void {
    const paused = this.mailer.pause;
    if (paused) throw new MailPaused(paused);
  }

  private get secretKey(): string {
    return this.config.get('env', { infer: true }).secretKey;
  }

  private get key(): Buffer {
    return Buffer.from(hkdfSync('sha256', this.secretKey, '', 'sarati:email-code', 32));
  }

  private hashOf(id: string, purpose: ChallengePurpose, code: string): string {
    return createHmac('sha256', this.key).update(`${id}.${purpose}.${code}`).digest('hex');
  }

  // Constitution row 31: each new code ends the one before, so a repeat is drawn again.
  private codeOtherThan(id: string, purpose: ChallengePurpose, replacedHash: string): string {
    let code: string;
    do {
      code = newCode();
    } while (this.hashOf(id, purpose, code) === replacedHash);
    return code;
  }

  // Asked holding the mailbox's lock, so two sends never both find the last one left.
  private async assertBudget(em: EntityManager, mailbox: string, requester: Buffer | null): Promise<void> {
    const wait = await this.budgetWait(em, mailbox, requester);
    if (wait !== null) throw tooManyCodes(wait);
  }

  /** The seconds until `mailbox` may be sent another code from the network `requester` keys, or null while its hour's and day's sends and its day's guesses from that network, and from every network together, have room; a challenge begun before networks were recorded counts only toward every network together. */
  private async budgetWait(
    em: EntityManager,
    mailbox: string,
    requester: Buffer | null,
  ): Promise<number | null> {
    const [spent] = await rawQuery<{ wait_s: number | null }>(
      em,
      `WITH sends AS (SELECT s.at, coalesce(c.requester = $4, false) AS mine
                        FROM email_challenges c, unnest(c.sent_at) AS s(at)
                       WHERE c.mailbox = $1 AND s.at > now() - make_interval(secs => $3)),
            guesses AS (SELECT g.at, coalesce(c.requester = $4, false) AS mine
                          FROM email_challenges c, unnest(c.guessed_at) AS g(at)
                         WHERE c.mailbox = $1 AND g.at > now() - make_interval(secs => $3))
       SELECT ceil(extract(epoch FROM max(frees) - now()))::int AS wait_s
         FROM ((SELECT at + make_interval(secs => $2) AS frees FROM sends
                 WHERE mine AND at > now() - make_interval(secs => $2) ORDER BY at DESC OFFSET $5 - 1 LIMIT 1)
               UNION ALL (SELECT at + make_interval(secs => $3) FROM sends WHERE mine ORDER BY at DESC OFFSET $6 - 1 LIMIT 1)
               UNION ALL (SELECT at + make_interval(secs => $3) FROM guesses WHERE mine ORDER BY at DESC OFFSET $7 - 1 LIMIT 1)
               UNION ALL (SELECT at + make_interval(secs => $2) FROM sends
                           WHERE at > now() - make_interval(secs => $2) ORDER BY at DESC OFFSET $8 - 1 LIMIT 1)
               UNION ALL (SELECT at + make_interval(secs => $3) FROM sends ORDER BY at DESC OFFSET $9 - 1 LIMIT 1)
               UNION ALL (SELECT at + make_interval(secs => $3) FROM guesses ORDER BY at DESC OFFSET $10 - 1 LIMIT 1)) spent`,
      [
        mailbox,
        HOUR_SECONDS,
        DAY_SECONDS,
        requester,
        SENDS_PER_NETWORK_PER_HOUR,
        SENDS_PER_NETWORK_PER_DAY,
        GUESSES_PER_NETWORK_PER_DAY,
        SENDS_PER_ADDRESS_PER_HOUR,
        SENDS_PER_ADDRESS_PER_DAY,
        GUESSES_PER_ADDRESS_PER_DAY,
      ],
    );
    const wait = spent?.wait_s ?? null;
    return wait === null ? null : Math.max(1, wait);
  }
}
