import type { EntityManager } from 'typeorm';

import { rawQuery } from '../database/raw-query';

/** An org's invites are emailed while fewer than this many were emailed for it in the last 24 hours. */
export const INVITES_MAILED_PER_ORG_PER_DAY = 50;

/** An account's invites are emailed while fewer than this many were emailed, in every org, for its admission root and every account that root's invites signed up, in the last 24 hours. */
export const INVITES_MAILED_PER_ROOT_PER_DAY = 50;

/** The record of an invite the instance emails, written when the email is granted: org-less and address-free, so no revoke, org delete or account deletion takes it back. */
export const INVITE_EMAILED_EVENT = 'org.invite_emailed';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The account whose daily invite emails `accountId` shares: the root of the invite chain that signed it up, or itself when it was admitted on its own. */
export async function admissionRootOf(em: EntityManager, accountId: string): Promise<string> {
  const [row] = await rawQuery<{ root: string | null }>(
    em,
    `SELECT payload ->> 'admission_root' AS root FROM domain_events
      WHERE type = 'user.provisioned' AND subject_id = $1`,
    [accountId],
  );
  return row?.root ?? accountId;
}

/** The admission root an account signed up by `invite` shares: the one recorded when it was made, else its maker's, or null when no maker is known. */
export async function rootOfInvite(
  em: EntityManager,
  invite: { id: string; orgId: string; createdBy: string | null },
): Promise<string | null> {
  const [row] = await rawQuery<{ root: string | null; maker: string | null }>(
    em,
    `SELECT payload ->> 'admission_root' AS root, actor_user_id AS maker FROM domain_events
      WHERE org_id = $1 AND type = 'org.member_invited' AND subject_id = $2`,
    [invite.orgId, invite.id],
  );
  if (row?.root) return row.root;
  const maker = row?.maker ?? invite.createdBy;
  return maker ? admissionRootOf(em, maker) : null;
}

/** A daily invite-email budget that is spent: why, and the seconds until it has room again. */
export interface MailCap {
  reason: string;
  retryAfterS: number;
}

/** The budget refusing an email for an invite in `orgId` by an account of `root` (none when its root is unknown), or null while both have room; ask holding the org's and the root's invite locks. */
export async function mailCapReached(
  em: EntityManager,
  orgId: string,
  root: string | null,
): Promise<MailCap | null> {
  const since = new Date(Date.now() - DAY_MS);
  const [row] = await rawQuery<{
    by_org: number;
    by_root: number;
    org_frees: Date | null;
    root_frees: Date | null;
  }>(
    em,
    `SELECT count(*) FILTER (WHERE payload ->> 'org_id' = $1)::int AS by_org,
            count(*) FILTER (WHERE payload ->> 'admission_root' = $2)::int AS by_root,
            (array_agg(created_at ORDER BY created_at DESC) FILTER (WHERE payload ->> 'org_id' = $1))[$5] AS org_frees,
            (array_agg(created_at ORDER BY created_at DESC) FILTER (WHERE payload ->> 'admission_root' = $2))[$6] AS root_frees
       FROM domain_events
      WHERE type = $3 AND created_at > $4 AND (payload ->> 'org_id' = $1 OR payload ->> 'admission_root' = $2)`,
    [
      orgId,
      root,
      INVITE_EMAILED_EVENT,
      since,
      INVITES_MAILED_PER_ORG_PER_DAY,
      INVITES_MAILED_PER_ROOT_PER_DAY,
    ],
  );
  const waitFrom = (frees: Date | null): number =>
    Math.max(1, Math.ceil(((frees?.getTime() ?? 0) - since.getTime()) / 1000));
  const spent: MailCap[] = [];
  if ((row?.by_org ?? 0) >= INVITES_MAILED_PER_ORG_PER_DAY) {
    spent.push({
      reason: `organization ${orgId} has had ${INVITES_MAILED_PER_ORG_PER_DAY} invites emailed in the last 24 hours`,
      retryAfterS: waitFrom(row!.org_frees),
    });
  }
  if ((row?.by_root ?? 0) >= INVITES_MAILED_PER_ROOT_PER_DAY) {
    spent.push({
      reason: `account ${root} and the accounts its invites signed up have had ${INVITES_MAILED_PER_ROOT_PER_DAY} invites emailed in the last 24 hours`,
      retryAfterS: waitFrom(row!.root_frees),
    });
  }
  const [first] = spent;
  return first
    ? { reason: first.reason, retryAfterS: Math.max(...spent.map((cap) => cap.retryAfterS)) }
    : null;
}
