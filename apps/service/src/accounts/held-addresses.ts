import { newId, now } from '../database/ids';
import type { Sql } from '../database/sql-port';
import { heldAddress, mailboxOf, spellingsOf } from '../mail/recipient';
import { placeholderEmail } from './deleted-user';

/** Records naming `address` made after `after` (from the start when null) up to `until` are the deleted account's; only the invite `invite` and its events when set. */
export interface HeldWindow {
  address: string;
  after: Date | null;
  until: Date;
  invite: string | null;
}

/** What a deletion takes its addresses out of: its windows, less the invites another account accepted at an address a window names. */
export interface HeldWindows {
  windows: HeldWindow[];
  acceptedElsewhere: string[];
}

/** A marked account as its finish reads it. */
export interface MarkedAccount {
  id: string;
  email: string;
  email_held_at_mark: boolean | null;
  deleted_at: Date;
}

/** The holding a leaving ends: after `from` up to `until`; when `from` is null, after the last leaving of its address before it, and on to the deletion while nobody is known to have held it since. */
export interface HeldSpan {
  from: Date | null;
  until: Date;
}

interface Holding {
  address: string;
  at: Date;
  from: Date | null;
  succeeded: boolean;
}

interface Known {
  address: string;
  at: Date | null;
  live: boolean;
  gone: boolean;
  born: Date | null;
}

const ACCEPTED = `SELECT i.id::text AS invite, i.email, EXISTS (SELECT 1 FROM domain_events joined
           WHERE joined.type = 'org.member_joined' AND joined.actor_user_id = $1
             AND joined.payload ->> 'invite_id' = i.id::text AND joined.payload ->> 'vouched' = 'true') AS vouched
    FROM org_invites i WHERE i.accepted_by = $1
  UNION SELECT invited.subject_id, invited.payload ->> 'email', coalesce(joined.payload ->> 'vouched' = 'true', false)
          FROM domain_events joined
          JOIN domain_events invited
            ON invited.type = 'org.member_invited' AND invited.subject_id = joined.payload ->> 'invite_id'
         WHERE joined.type = 'org.member_joined' AND joined.actor_user_id = $1
           AND invited.payload ->> 'email' IS NOT NULL`;

const KNOWN = `WITH w AS (SELECT * FROM unnest($1::text[], $2::text[]) AS s(address, spelling))
  SELECT w.address, h.held_until AS at, false AS live, u.deleted_at IS NOT NULL AS gone, u.created_at AS born
    FROM w JOIN held_addresses h ON h.email = w.spelling JOIN users u ON u.id = h.user_id
  UNION ALL SELECT w.address, u.deleted_at, false, u.deleted_at IS NOT NULL, u.created_at FROM w
    JOIN users u ON lower(u.email) = w.spelling AND u.deleted_at IS NOT NULL AND u.email_held_at_mark
  UNION ALL SELECT w.address, NULL, true, u.deleted_at IS NOT NULL, u.created_at FROM w
    JOIN users u ON lower(u.email) = w.spelling AND u.deleted_at IS NULL AND (u.email_verified OR u.email_vouched)`;

const SPELLED_APART = `SELECT DISTINCT lower(kv.v #>> '{}') AS value
  FROM domain_events e,
       json_each(CASE WHEN json_typeof(e.payload) = 'object' THEN e.payload ELSE '{}'::json END) AS kv(k, v)
 WHERE e.created_at <= $1 AND json_typeof(kv.v) = 'string' AND strpos(kv.v #>> '{}', '@') > 0
   AND ((kv.v #>> '{}') ~ '[^\\x01-\\x7f]' OR strpos(lower(kv.v #>> '{}'), 'xn--') > 0)`;

const ACCEPTED_ELSEWHERE = `SELECT id::text AS invite FROM org_invites
  WHERE accepted_by IS DISTINCT FROM $1 AND accepted_at IS NOT NULL AND lower(email) = ANY($2::text[])
  UNION SELECT joined.payload ->> 'invite_id' FROM domain_events joined
          JOIN domain_events invited
            ON invited.type = 'org.member_invited' AND invited.subject_id = joined.payload ->> 'invite_id'
         WHERE joined.type = 'org.member_joined' AND joined.actor_user_id IS DISTINCT FROM $1
           AND lower(invited.payload ->> 'email') = ANY($2::text[])`;

/** Keep that the live account `userId` stopped holding `left` at the end of `span` (now, by the app's clock under the admission lock, unless given), if it held it confirmed: a `held_addresses` row and, when `span` has no start, its `former_emails` mirror (constitution row 29). */
export async function recordLeaving(
  sql: Sql,
  userId: string,
  left: { email: string; confirmed: boolean },
  span: HeldSpan = { from: null, until: now() },
): Promise<void> {
  if (!left.confirmed) return;
  await sql(
    `WITH kept AS (INSERT INTO held_addresses (id, user_id, email, held_from, held_until) VALUES ($1, $2, $3, $6, $4)),
          mirror AS (UPDATE users SET former_emails = CASE
                       WHEN $5::text = ANY(coalesce(former_emails, '{}'::text[])) THEN former_emails
                       ELSE array_append(coalesce(former_emails, '{}'::text[]), $5::text) END
                      WHERE id = $2 AND $6::timestamptz IS NULL)
     SELECT 1`,
    [newId(), userId, heldAddress(left.email), span.until, left.email.toLowerCase(), span.from],
  );
}

/** Before the finish deletes the marked account's rows, set `succeeded` on every other account's row of an address that ended before one of its own ends of it — a row of its own, or its deletion when its mark found confirmed the address it still holds — so that holding still ends at its row (constitution row 29). */
export async function keepSuccession(sql: Sql, userId: string): Promise<void> {
  const ends = await sql<{ address: string; at: Date }>(
    `SELECT email AS address, held_until AS at FROM held_addresses WHERE user_id = $1
     UNION ALL SELECT lower(email), deleted_at FROM users WHERE id = $1 AND email_held_at_mark`,
    [userId],
  );
  const later = ends.flatMap((end) => spellingsOf(end.address).map((email) => ({ email, at: end.at })));
  if (later.length === 0) return;
  await sql(
    `WITH kept AS (UPDATE held_addresses h SET succeeded = true
                     FROM unnest($2::text[], $3::timestamptz[]) AS e(email, at)
                    WHERE h.email = e.email AND h.held_until < e.at AND h.user_id <> $1 AND NOT h.succeeded)
     SELECT 1`,
    [userId, later.map((end) => end.email), later.map((end) => end.at)],
  );
}

/** The windows in which a record naming one of the marked account's addresses is its own: each confirmed holding from the end of the one before it, or its recorded start if later, to its own end, to the deletion when it has no recorded start and no holding of the address is known to follow it; an address whose holding was never recorded up to the making of the first other live account known to have held it, and none if one's making is unknown (an account being deleted bounds none); under a mark an earlier version made, or once one finished it, no recorded holding, and every address that version knew as never recorded; an invite it accepted by its id, and one it accepted holding the address only vouched by its id alone (constitution row 29). */
export async function heldWindows(sql: Sql, account: MarkedAccount): Promise<HeldWindows> {
  const own = await ownHoldings(sql, account);
  const accepted = await sql<{ invite: string; email: string; vouched: boolean }>(ACCEPTED, [account.id]);
  const unrecorded = await unrecordedAddresses(sql, account, own, accepted);
  const known = await knownHoldings(sql, [...new Set([...own.map((h) => h.address), ...unrecorded])]);
  const of = (address: string): Known[] => known.filter((k) => k.address === address);
  const windows: HeldWindow[] = [
    ...own.map((h) => ownWindow(h, of(h.address), account.deleted_at)),
    ...unrecorded.flatMap((address) => unrecordedWindow(address, of(address), account.deleted_at)),
    ...accepted.map((row) => ({
      address: heldAddress(row.email),
      after: null,
      until: account.deleted_at,
      invite: row.invite,
    })),
  ];
  if (windows.length === 0) return { windows, acceptedElsewhere: [] };
  const spelled = await everySpelling(sql, windows, account.deleted_at);
  const timed = [...new Set(spelled.filter((w) => w.invite === null).map((w) => w.address))];
  const elsewhere = timed.length
    ? await sql<{ invite: string | null }>(ACCEPTED_ELSEWHERE, [account.id, timed])
    : [];
  return {
    windows: spelled,
    acceptedElsewhere: elsewhere.flatMap((row) => (row.invite === null ? [] : [row.invite])),
  };
}

/** SQL true when the string `value` a record made at `at` with subject `subject` names is held in a window bound by {@link windowParams} at $1–$5. */
export function heldBySql(value: string, at: string, subject: string): string {
  return `EXISTS (SELECT 1 FROM unnest($1::text[], $2::timestamptz[], $3::timestamptz[], $4::text[])
                              AS w(address, after_at, until_at, invite_id)
                   WHERE w.address = lower(${value}) AND ${at} > coalesce(w.after_at, '-infinity') AND ${at} <= w.until_at
                     AND CASE WHEN w.invite_id IS NULL THEN NOT (coalesce(${subject}, '') = ANY($5::text[]))
                              ELSE w.invite_id = ${subject} END)`;
}

/** The parameters $1–$5 {@link heldBySql} reads. */
export function windowParams(held: HeldWindows): unknown[] {
  const { windows } = held;
  return [
    windows.map((w) => w.address),
    windows.map((w) => w.after),
    windows.map((w) => w.until),
    windows.map((w) => w.invite),
    held.acceptedElsewhere,
  ];
}

async function ownHoldings(sql: Sql, account: MarkedAccount): Promise<Holding[]> {
  // Constitution row 29: an earlier version's mark replaced `former_emails`, its finish took out what it takes, and its single sign-on and `--move` record no leaving, so a holding recorded here may span a live account's.
  if (account.email_held_at_mark === null || account.email === placeholderEmail(account.id)) return [];
  const kept = await sql<Holding>(
    `SELECT email AS address, held_until AS at, held_from AS "from", succeeded FROM held_addresses WHERE user_id = $1`,
    [account.id],
  );
  return account.email_held_at_mark
    ? [...kept, { address: heldAddress(account.email), at: account.deleted_at, from: null, succeeded: false }]
    : kept;
}

async function unrecordedAddresses(
  sql: Sql,
  account: MarkedAccount,
  own: Holding[],
  accepted: Array<{ email: string; vouched: boolean }>,
): Promise<string[]> {
  const [row] = await sql<{ former_emails: string[] | null }>(
    `SELECT former_emails FROM users WHERE id = $1`,
    [account.id],
  );
  const current =
    account.email_held_at_mark === null && account.email !== placeholderEmail(account.id)
      ? [account.email]
      : [];
  const owned = new Set(own.map((h) => h.address));
  const confirmedAccepts = accepted.flatMap((a) => (a.vouched ? [] : [a.email]));
  const addresses = [...current, ...(row?.former_emails ?? []), ...confirmedAccepts].map(heldAddress);
  return [...new Set(addresses)].filter((address) => !owned.has(address));
}

async function knownHoldings(sql: Sql, addresses: string[]): Promise<Known[]> {
  const pairs = addresses.flatMap((address) => spellingsOf(address).map((spelling) => [address, spelling]));
  if (pairs.length === 0) return [];
  return sql<Known>(KNOWN, [pairs.map(([address]) => address), pairs.map(([, spelling]) => spelling)]);
}

function ownWindow(holding: Holding, known: Known[], deletedAt: Date): HeldWindow {
  const t = holding.at.getTime();
  const ends = known.flatMap((k) => (k.at === null ? [] : [k.at.getTime()]));
  const before = ends.filter((end) => end < t);
  if (holding.from !== null) before.push(holding.from.getTime());
  const succeeded = holding.succeeded || known.some((k) => k.live) || ends.some((end) => end > t);
  return {
    address: holding.address,
    after: before.length ? new Date(Math.max(...before)) : null,
    until: succeeded || holding.from !== null ? holding.at : deletedAt,
    invite: null,
  };
}

function unrecordedWindow(address: string, known: Known[], deletedAt: Date): HeldWindow[] {
  const others = known.filter((k) => !k.gone);
  const before = others.flatMap((k) => (k.born === null ? [] : [k.born.getTime() - 1]));
  if (before.length < others.length) return [];
  return [{ address, after: null, until: new Date(Math.min(deletedAt.getTime(), ...before)), invite: null }];
}

async function everySpelling(sql: Sql, windows: HeldWindow[], deletedAt: Date): Promise<HeldWindow[]> {
  const recorded = await sql<{ value: string }>(SPELLED_APART, [deletedAt]);
  const apart = recorded.flatMap((row) => {
    const mailbox = mailboxOf(row.value);
    return mailbox === null ? [] : [{ value: row.value, mailbox }];
  });
  return windows.flatMap((w) => {
    const mailbox = mailboxOf(w.address);
    const recordedApart = apart.filter((v) => v.mailbox === mailbox).map((v) => v.value);
    return [...new Set([...spellingsOf(w.address), ...recordedApart])].map((address) => ({ ...w, address }));
  });
}
