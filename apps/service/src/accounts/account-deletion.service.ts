import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import type { Principal } from '../auth/principal';
import { CREDENTIAL_EVENTS } from '../auth/credential-events';
import { endCredentialsIn } from '../auth/membership-credentials';
import { assertRecentlyVerified, recentlyVerified } from '../auth/reverification';
import { DomainError } from '../common/domain-error';
import { errorMessage } from '../common/error-message';
import type { EnvConfig } from '../config/env.config';
import { ShutdownDeadline, settlesWithin } from '../common/shutdown-deadline';
import { ConnectionsService, type ConnectionRemoval } from '../connections/connections.service';
import { ENDED_RUN_STATUSES } from '../database/entities/runtime-run.entity';
import { rawMutate, rawQuery } from '../database/raw-query';
import { sqlOver } from '../database/sql-port';
import { EventsService } from '../events/events.service';
import { lockOrgForDelete, lockOrgForWrite } from '../orgs/org-row-lock';
import { isLastOwner, leaveRows } from '../orgs/leave-rules';
import { OrgsService, personalOrgIdSql } from '../orgs/orgs.service';
import { ComposioUsageService } from '../platform/composio-usage.service';
import { RunRetentionService } from '../runs/run-retention.service';
import { RunsService } from '../runs/runs.service';
import { BranchService } from '../workflows/branch.service';
import { WorkflowLifecycleService } from '../workflows/workflow-lifecycle.service';
import { lockWorkflowForPointerMove } from '../workflows/workflow-row-lock';
import {
  AccountGone,
  judgeDeletion,
  markDeletion,
  namesActor,
  NAMES_LEFT,
  namesMaker,
  namesStarter,
  unfinishedTombstone,
  type DeletionPlan,
} from './account-deletion.sql';
import { DELETED_USER_NAME, placeholderEmailSql } from './deleted-user';
import { heldBySql, heldWindows, keepSuccession, windowParams } from './held-addresses';

const SWEEP_EVERY_MS = 60_000;
const STALLED_AFTER_MS = 24 * 60 * 60_000;
const RUNS_UNNAMED_AT_ONCE = 1000;
const ENDED = `(${ENDED_RUN_STATUSES.map((s) => `'${s}'`).join(', ')})`;

/** What the dialog shows before a deletion. */
export interface DeletionPreview extends DeletionPlan {
  reauth_required: boolean;
}

/** A step the finish cannot take yet; the next pass tries again. */
class Waiting extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'Waiting';
  }
}

interface OwnOrg {
  id: string;
  personal: boolean;
  shared: boolean;
}

interface Tombstone {
  id: string;
  email: string;
  email_held_at_mark: boolean | null;
  clerk_user_id: string | null;
  deleted_at: Date;
}

/** SQL true for a review, as `r`, that says which key or agent of the account `$1` made it or a comment on it. */
const NAMES_A_MAKER = `((r.author_id = $1 AND ${namesMaker('r')})
  OR EXISTS (SELECT 1 FROM review_comments c
              WHERE c.review_id = r.id AND c.author_id = $1 AND ${namesMaker('c')}))`;

/** SQL true for an event `alias` of {@link CREDENTIAL_EVENTS}, as `types`, that says which key or agent of the account `user` it is about. */
const aboutCredential = (alias: string, user: string, types: string): string =>
  `(${alias}.type = ANY(${types}::text[]) AND ${alias}.payload ->> 'user_id' = ${user}::text AND ${alias}.subject_id IS NOT NULL)`;

const gone = (err: unknown): boolean => err instanceof DomainError && err.status === 404;

/** Deletes accounts as tombstones: a synchronous mark every door refuses from, then an ordered, resumable finish run in process (constitution row 29). */
@Injectable()
export class AccountDeletionService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AccountDeletionService.name);
  private timer: NodeJS.Timeout | undefined;
  private passes: Promise<unknown> = Promise.resolve();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly lifecycle: WorkflowLifecycleService,
    private readonly runs: RunsService,
    private readonly retention: RunRetentionService,
    private readonly connections: ConnectionsService,
    private readonly branches: BranchService,
    private readonly events: EventsService,
    private readonly orgs: OrgsService,
    private readonly usage: ComposioUsageService,
    private readonly deadline: ShutdownDeadline,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
  ) {}

  onApplicationBootstrap(): void {
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    await settlesWithin(this.passes, this.deadline.remainingMs());
  }

  /** What deleting the caller's account would do, and what stops it. */
  async preview(principal: Principal): Promise<DeletionPreview> {
    this.assertSession(principal);
    try {
      const plan = await judgeDeletion(sqlOver(this.dataSource.manager), principal.user.id, false);
      return { ...plan, reauth_required: !recentlyVerified(principal) };
    } catch (err) {
      throw this.refusal(err);
    }
  }

  /** Mark the caller's account deleted, then start its finish; refused for a session not re-verified within 10 minutes, a wrong confirmation or any blocker. */
  async request(principal: Principal, confirmEmail: string): Promise<void> {
    this.assertSession(principal);
    assertRecentlyVerified(principal);
    const user = principal.user;
    if (confirmEmail.trim().toLowerCase() !== user.email.trim().toLowerCase()) {
      throw new DomainError('That is not the email of this account.', 400, {
        code: 'confirm_email_mismatch',
      });
    }
    await this.mark(user.id);
    void this.finish(user.id);
  }

  /** The mark alone, as the operator's CLI makes it: throws 409 with every blocker, or 404 for an account gone or already deleted. */
  async mark(userId: string): Promise<void> {
    const plan = await this.dataSource
      .transaction(async (tx) => {
        const judged = await markDeletion(
          sqlOver(tx),
          userId,
          this.config.get('env', { infer: true }).openSignup,
        );
        if (judged.blockers.length > 0) throw this.blocked(judged);
        return judged;
      })
      .catch((err: unknown) => {
        throw this.refusal(err);
      });
    this.logger.log(
      `account ${userId} marked for deletion: ${plan.own_workspaces.length} workspace(s) erased, ${plan.leaves.length} left`,
    );
  }

  /** One finish pass over every tombstone the finish has work for, after any pass under way. */
  sweep(): Promise<void> {
    return this.enqueue(async () => {
      const due = await rawQuery<{ id: string }>(
        this.dataSource.manager,
        `SELECT u.id FROM users u WHERE ${unfinishedTombstone('u')} ORDER BY u.deleted_at`,
      );
      for (const { id } of due) {
        if (this.deadline.signal.aborted) return;
        await this.finishPass(id);
      }
    }).catch((err: unknown) => this.logger.error(`account deletion sweep failed: ${errorMessage(err)}`));
  }

  /** One finish pass for `userId`, after any pass under way; true once it is finished. */
  finish(userId: string): Promise<boolean> {
    return this.enqueue(() => this.finishPass(userId)).catch((err: unknown) => {
      this.logger.error(`account ${userId} deletion pass failed: ${errorMessage(err)}`);
      return false;
    });
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const pass = this.passes.then(work);
    this.passes = pass.catch(() => undefined);
    return pass;
  }

  private async finishPass(userId: string): Promise<boolean> {
    const [account] = await rawQuery<Tombstone>(
      this.dataSource.manager,
      `SELECT id, email, email_held_at_mark, clerk_user_id, deleted_at FROM users WHERE id = $1 AND deleted_at IS NOT NULL`,
      [userId],
    );
    if (!account) return false;
    try {
      await this.deleteOwnWorkflows(account);
      await this.cancelOwnRuns(account);
      await this.eraseOwnRuns(account);
      await this.deleteConnections(account);
      await this.detach(account);
      await this.unnameRuns(account);
      await this.scrub(account);
      await this.deleteThreads(account);
      await this.settleSharedOrgs(account);
      await this.unnameEvents(account);
      await this.finalize(account);
      await this.deleteThreads(account);
      this.logger.log(`account ${userId} deleted`);
      return true;
    } catch (err) {
      if (!(err instanceof Waiting)) throw err;
      const stalled = Date.now() - new Date(account.deleted_at).getTime() > STALLED_AFTER_MS;
      const line = `account ${userId} deletion waits: ${err.message}`;
      if (stalled) this.logger.error(`${line} (for more than 24 h)`);
      else this.logger.log(line);
      return false;
    }
  }

  private ownOrgs(em: EntityManager, userId: string): Promise<OwnOrg[]> {
    return rawQuery<OwnOrg>(
      em,
      `SELECT o.id, o.id IS NOT DISTINCT FROM ${personalOrgIdSql('$1')} AS personal,
              EXISTS (SELECT 1 FROM org_members x WHERE x.org_id = o.id AND x.user_id <> $1) AS shared
         FROM organizations o JOIN org_members m ON m.org_id = o.id AND m.user_id = $1
        ORDER BY o.id`,
      [userId],
    );
  }

  private async erasedOrgIds(userId: string): Promise<string[]> {
    return (await this.ownOrgs(this.dataSource.manager, userId))
      .filter((org) => org.personal || !org.shared)
      .map((org) => org.id);
  }

  // F1: every workflow of a workspace it erases, through the one workflow delete.
  private async deleteOwnWorkflows(account: Tombstone): Promise<void> {
    const own = await this.erasedOrgIds(account.id);
    const workflows = await rawQuery<{ id: string }>(
      this.dataSource.manager,
      `SELECT id FROM workflows WHERE org_id = ANY($1::uuid[]) OR (org_id IS NULL AND user_id = $2) ORDER BY id`,
      [own, account.id],
    );
    for (const { id } of workflows) {
      try {
        await this.lifecycle.deleteWorkflow(id, null);
      } catch (err) {
        if (gone(err)) continue;
        if (err instanceof DomainError) throw new Waiting(`workflow ${id}: ${err.message}`);
        throw err;
      }
    }
  }

  private runsOf(own: string[], userId: string, unfinished: boolean): Promise<Array<{ id: string }>> {
    return rawQuery<{ id: string }>(
      this.dataSource.manager,
      `SELECT id FROM runtime_runs
        WHERE parent_run_id IS NULL ${unfinished ? `AND status NOT IN ${ENDED}` : ''}
          AND (org_id = ANY($1::uuid[]) OR (org_id IS NULL AND user_id = $2))
        ORDER BY id`,
      [own, userId],
    );
  }

  // F2: its erased workspaces' runs in flight, and its runs in none, through the one cancel.
  private async cancelOwnRuns(account: Tombstone): Promise<void> {
    const own = await this.erasedOrgIds(account.id);
    for (const { id } of await this.runsOf(own, account.id, true)) await this.runs.cancelForErasure(id);
  }

  // F3: those run trees, DBOS first, through retention's own tree delete.
  private async eraseOwnRuns(account: Tombstone): Promise<void> {
    const own = await this.erasedOrgIds(account.id);
    const left: string[] = [];
    for (const { id } of await this.runsOf(own, account.id, false)) {
      if (this.runs.isSettlingHere(id)) {
        left.push(`${id} (its caller has not been answered)`);
        continue;
      }
      const outcome = await this.retention.eraseTree(id);
      if (outcome !== 'deleted') left.push(`${id} (${outcome})`);
    }
    if (left.length > 0) throw new Waiting(`run tree(s) not yet deletable: ${left.join(', ')}`);
  }

  // F4: every connection it holds, personal or in any workspace, each revoked at Composio once its delete commits.
  private async deleteConnections(account: Tombstone): Promise<void> {
    const held = await rawQuery<{ id: string; org_id: string | null }>(
      this.dataSource.manager,
      `SELECT id, org_id FROM connections WHERE user_id = $1 ORDER BY id`,
      [account.id],
    );
    for (const { id, org_id } of held) {
      try {
        if (org_id) await this.connections.deleteCluster(org_id, id);
        else await this.connections.delete(account.id, id);
      } catch (err) {
        if (!gone(err)) throw err;
      }
    }
  }

  // F5: each workflow elsewhere it created passes to that workspace's earliest-joined owner, the versions it saved show the deleted name, and no version, review or comment says which key or agent of its made it.
  private async detach(account: Tombstone): Promise<void> {
    const named = await rawQuery<{ id: string; org_id: string | null }>(
      this.dataSource.manager,
      `SELECT w.id, w.org_id FROM workflows w
        WHERE w.user_id = $1
           OR EXISTS (SELECT 1 FROM workflow_versions v
                       WHERE v.workflow_id = w.id AND v.author_id = $1
                         AND (v.author IS DISTINCT FROM $2 OR ${namesMaker('v')}))
           OR EXISTS (SELECT 1 FROM workflow_reviews r WHERE r.workflow_id = w.id AND ${NAMES_A_MAKER})
        ORDER BY w.id`,
      [account.id, DELETED_USER_NAME],
    );
    for (const workflow of named) await this.detachWorkflow(account.id, workflow);
  }

  private async detachWorkflow(
    userId: string,
    workflow: { id: string; org_id: string | null },
  ): Promise<void> {
    try {
      await this.dataSource.transaction(async (tx) => {
        await lockWorkflowForPointerMove(tx, workflow.id);
        const branches = await rawQuery<{ branch_id: string }>(
          tx,
          `SELECT DISTINCT branch_id FROM workflow_versions
            WHERE workflow_id = $1 AND author_id = $2 AND branch_id IS NOT NULL`,
          [workflow.id, userId],
        );
        if (branches.length > 0) {
          await this.branches.lockBranches(tx, workflow.id, { ids: branches.map((b) => b.branch_id) });
        }
        const [row] = await rawQuery<{ user_id: string | null; org_id: string | null }>(
          tx,
          `SELECT user_id, org_id FROM workflows WHERE id = $1`,
          [workflow.id],
        );
        if (row?.user_id === userId) await this.reassign(tx, workflow.id, row.org_id, userId);
        await rawMutate(
          tx,
          `UPDATE workflow_versions v SET author = $3, made_by_name = NULL, made_by_client_id = NULL
            WHERE v.workflow_id = $1 AND v.author_id = $2 AND (v.author IS DISTINCT FROM $3 OR ${namesMaker('v')})`,
          [workflow.id, userId, DELETED_USER_NAME],
        );
        await this.unnameReviews(tx, workflow.id, userId);
      });
    } catch (err) {
      if (!gone(err)) throw err;
    }
  }

  // Its reviews and those it commented on in id order, after their branches, as a branch delete takes them.
  private async unnameReviews(tx: EntityManager, workflowId: string, userId: string): Promise<void> {
    const reviews = await rawQuery<{ id: string }>(
      tx,
      `SELECT r.id FROM workflow_reviews r WHERE r.workflow_id = $2 AND ${NAMES_A_MAKER}
        ORDER BY r.id FOR NO KEY UPDATE`,
      [userId, workflowId],
    );
    if (reviews.length === 0) return;
    const params = [userId, reviews.map((r) => r.id)];
    await rawMutate(
      tx,
      `UPDATE workflow_reviews SET made_by_name = NULL, made_by_client_id = NULL
        WHERE author_id = $1 AND id = ANY($2::uuid[])`,
      params,
    );
    await rawMutate(
      tx,
      `UPDATE review_comments SET made_by_name = NULL, made_by_client_id = NULL
        WHERE author_id = $1 AND review_id = ANY($2::uuid[])`,
      params,
    );
  }

  // The runs its keys and agents started in shared workspaces, some at a time; it waits for no run, and one busy just then is left for the next pass.
  private async unnameRuns(account: Tombstone): Promise<void> {
    let unnamed: number;
    do {
      unnamed = await rawMutate(
        this.dataSource.manager,
        `UPDATE runtime_runs SET started_by_name = NULL, started_by_id = user_id
          WHERE id IN (SELECT r.id FROM runtime_runs r WHERE r.user_id = $1 AND ${namesStarter('r')}
                        LIMIT ${RUNS_UNNAMED_AT_ONCE} FOR NO KEY UPDATE SKIP LOCKED)`,
        [account.id],
      );
    } while (unnamed > 0);
  }

  private async reassign(
    tx: EntityManager,
    workflowId: string,
    orgId: string | null,
    userId: string,
  ): Promise<void> {
    const [heir] = orgId
      ? await rawQuery<{ user_id: string }>(
          tx,
          `SELECT user_id FROM org_members WHERE org_id = $1 AND user_id <> $2
            ORDER BY role = 'owner' DESC, created_at, user_id LIMIT 1`,
          [orgId, userId],
        )
      : [];
    if (!heir) throw new Waiting(`workflow ${workflowId} has no member left to pass to`);
    await rawMutate(tx, `UPDATE workflows SET user_id = $2, updated_at = now() WHERE id = $1`, [
      workflowId,
      heir.user_id,
    ]);
    await this.events.emit(tx, {
      orgId,
      actorUserId: null,
      actorType: 'system',
      type: 'workflow.creator_reassigned',
      subjectType: 'workflow',
      subjectId: workflowId,
      payload: { to_user_id: heir.user_id, reason: 'account_deleted' },
    });
  }

  // F6: each address leaves the records made in the windows it held it in; the invites it accepted, or that expired addressed to it in them, go, and those it made forget it. Under each org's KEY SHARE in id order, then their invites FOR UPDATE in org and id order, as a mark takes them.
  private async scrub(account: Tombstone): Promise<void> {
    await this.dataSource.transaction(async (tx) => {
      const held = windowParams(await heldWindows(sqlOver(tx), account));
      const named = (t: string): string =>
        `${t}.created_at <= $6 AND CASE WHEN json_typeof(${t}.payload) = 'object' THEN EXISTS (
           SELECT 1 FROM json_each(${t}.payload) AS kv(k, v)
            WHERE json_typeof(kv.v) = 'string' AND ${heldBySql(`kv.v #>> '{}'`, `${t}.created_at`, `${t}.subject_id`)})
         ELSE false END`;
      const spent = (user: string): string =>
        `(i.accepted_by = ${user} OR (i.accepted_at IS NULL AND i.expires_at <= now() AND i.created_at <= $6
           AND ${heldBySql('i.email', 'i.created_at', 'i.id::text')}))`;
      const orgs = await rawQuery<{ id: string }>(
        tx,
        `SELECT id FROM organizations WHERE id IN (
           SELECT e.org_id FROM domain_events e WHERE e.org_id IS NOT NULL AND ${named('e')}
           UNION SELECT i.org_id FROM org_invites i WHERE i.created_by = $7 OR ${spent('$7')})
         ORDER BY id FOR KEY SHARE`,
        [...held, account.deleted_at, account.id],
      );
      const ids = orgs.map((org) => org.id);
      await rawMutate(
        tx,
        `UPDATE domain_events e SET payload = (
           SELECT json_object_agg(kv.k, CASE WHEN json_typeof(kv.v) = 'string'
                                              AND ${heldBySql(`kv.v #>> '{}'`, 'e.created_at', 'e.subject_id')}
                                             THEN NULL ELSE kv.v END)
             FROM json_each(e.payload) AS kv(k, v))
          WHERE e.org_id = ANY($7::uuid[]) AND ${named('e')}`,
        [...held, account.deleted_at, ids],
      );
      const invites = await rawQuery<{ id: string }>(
        tx,
        `SELECT i.id FROM org_invites i WHERE i.org_id = ANY($8::uuid[]) AND (i.created_by = $7 OR ${spent('$7')})
          ORDER BY i.org_id, i.id FOR UPDATE`,
        [...held, account.deleted_at, account.id, ids],
      );
      const locked = invites.map((invite) => invite.id);
      await rawMutate(tx, `DELETE FROM org_invites i WHERE i.id = ANY($8::uuid[]) AND ${spent('$7')}`, [
        ...held,
        account.deleted_at,
        account.id,
        locked,
      ]);
      await rawMutate(
        tx,
        `UPDATE org_invites SET created_by = NULL WHERE id = ANY($2::uuid[]) AND created_by = $1`,
        [account.id, locked],
      );
      await rawMutate(tx, `DELETE FROM domain_events e WHERE e.org_id IS NULL AND ${named('e')}`, [
        ...held,
        account.deleted_at,
      ]);
    });
  }

  // F7: its composer threads, under its id or a subject the retired token sign-in stored, their events with them; one autocommit statement.
  private async deleteThreads(account: Tombstone): Promise<void> {
    await this.dataSource.query(`DELETE FROM composer_threads WHERE user_key = ANY($1::text[])`, [
      [account.id, account.clerk_user_id].filter((key): key is string => key !== null),
    ]);
  }

  // F8: each shared workspace it alone belongs to is deleted as an org delete deletes one, its events with it; a membership taken past the mark is left.
  private async settleSharedOrgs(account: Tombstone): Promise<void> {
    for (const org of await this.ownOrgs(this.dataSource.manager, account.id)) {
      if (org.personal) continue;
      if (org.shared) await this.leave(account.id, org.id);
      else await this.deleteSoleOrg(account.id, org.id);
    }
  }

  private async leave(userId: string, orgId: string): Promise<void> {
    await this.dataSource.transaction(async (tx) => {
      await lockOrgForWrite(tx, orgId);
      const rows = await leaveRows(sqlOver(tx), orgId, [userId]);
      const mine = rows.find((row) => row.user_id === userId);
      if (!mine) return;
      if (isLastOwner(rows, userId))
        throw new Waiting(`it is the last owner of org ${orgId}, joined after its mark`);
      await endCredentialsIn(sqlOver(tx), orgId, userId);
      await rawMutate(tx, `DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [orgId, userId]);
      await this.events.emit(tx, {
        orgId,
        actorUserId: userId,
        type: 'org.member_left',
        subjectType: 'org_member',
        subjectId: userId,
        payload: { role: mine.role, reason: 'account_deleted' },
      });
    });
  }

  private async deleteSoleOrg(userId: string, orgId: string): Promise<void> {
    let removal: ConnectionRemoval | null = null;
    try {
      removal = await this.dataSource.transaction(async (tx) => {
        const connections = await lockOrgForDelete(tx, orgId, async () => {
          const [left] = await rawQuery<{ workflows: number; others: number }>(
            tx,
            `SELECT (SELECT count(*)::int FROM workflows WHERE org_id = $1) AS workflows,
                    (SELECT count(*)::int FROM org_members WHERE org_id = $1 AND user_id <> $2) AS others`,
            [orgId, userId],
          );
          if (left && (left.workflows > 0 || left.others > 0)) {
            throw new Waiting(
              `org ${orgId} has ${left.workflows} workflow(s) and ${left.others} other member(s)`,
            );
          }
        });
        const removed = await this.connections.deleteLocked(tx, connections);
        await this.forgetRetiredWebhooks(tx, orgId);
        await rawMutate(tx, `DELETE FROM domain_events WHERE org_id = $1`, [orgId]);
        await rawMutate(tx, `DELETE FROM organizations WHERE id = $1`, [orgId]);
        return removed;
      });
    } catch (err) {
      if (!gone(err)) throw err;
    }
    await removal?.afterCommit();
  }

  private async forgetRetiredWebhooks(tx: EntityManager, orgId: string): Promise<void> {
    const forgotten = await rawMutate(
      tx,
      `DELETE FROM trigger_retired_webhooks WHERE environment_id IN (SELECT id FROM environments WHERE org_id = $1)`,
      [orgId],
    );
    if (forgotten > 0)
      this.logger.warn(`org ${orgId}: dropped ${forgotten} retired webhook registration(s) never torn down`);
  }

  // No event says which key or agent of its did it, was made or was ended; after every leave, since one records the end of those it finds. Under each org's KEY SHARE in id order.
  private async unnameEvents(account: Tombstone): Promise<void> {
    await this.dataSource.transaction(async (tx) => {
      const orgs = await rawQuery<{ id: string }>(
        tx,
        `SELECT id FROM organizations WHERE id IN (
           SELECT e.org_id FROM domain_events e WHERE e.actor_user_id = $1 AND ${namesActor('e')}
           UNION SELECT e.org_id FROM domain_events e WHERE ${aboutCredential('e', '$1', '$2')})
         ORDER BY id FOR KEY SHARE`,
        [account.id, CREDENTIAL_EVENTS],
      );
      const ids = orgs.map((org) => org.id);
      await rawMutate(
        tx,
        `UPDATE domain_events e SET subject_id = NULL, payload = (
           SELECT json_object_agg(kv.k, CASE WHEN kv.k NOT IN ('name', 'client_id') THEN kv.v END)
             FROM json_each(e.payload) AS kv(k, v))
          WHERE e.org_id = ANY($2::uuid[]) AND ${aboutCredential('e', '$1', '$3')}`,
        [account.id, ids, CREDENTIAL_EVENTS],
      );
      await rawMutate(
        tx,
        `UPDATE domain_events e SET payload = (
           SELECT json_object_agg(kv.k, kv.v) FROM json_each(e.payload) AS kv(k, v) WHERE kv.k <> 'credential_id')
          WHERE (e.org_id IS NULL OR e.org_id = ANY($2::uuid[])) AND e.actor_user_id = $1 AND ${namesActor('e')}`,
        [account.id, ids],
      );
    });
  }

  // F9: rechecked under its personal workspace's row, that workspace is emptied and kept, every other account's row of an address ending before one of the ends `keepSuccession` reads for it is marked succeeded, its own rows go, and its address becomes the placeholder.
  private async finalize(account: Tombstone): Promise<void> {
    await this.dataSource.transaction(async (tx) => {
      const personal = await this.orgs.personalOrgOf(tx, account.id);
      if (personal) await lockOrgForWrite(tx, personal.id);
      const [left] = await rawQuery<Record<string, boolean>>(
        tx,
        `SELECT EXISTS (SELECT 1 FROM workflows WHERE user_id = $1 OR org_id = $2) AS workflows,
                EXISTS (SELECT 1 FROM runtime_runs WHERE status NOT IN ${ENDED}
                         AND (org_id = $2 OR (org_id IS NULL AND user_id = $1))) AS runs,
                EXISTS (SELECT 1 FROM connections WHERE user_id = $1) AS connections,
                EXISTS (SELECT 1 FROM composer_threads WHERE user_key IN ($1::text, $3)) AS threads,
                ${NAMES_LEFT.versions('$1')} AS versions,
                ${NAMES_LEFT.reviews('$1')} AS reviews,
                ${NAMES_LEFT.comments('$1')} AS comments,
                ${NAMES_LEFT.runs('$1')} AS "run names",
                ${NAMES_LEFT.events('$1')} AS "event names",
                EXISTS (SELECT 1 FROM org_members WHERE user_id = $1 AND org_id IS DISTINCT FROM $2) AS memberships`,
        [account.id, personal?.id ?? null, account.clerk_user_id],
      );
      const pending = Object.entries(left ?? {})
        .filter(([, held]) => held)
        .map(([what]) => what);
      if (pending.length > 0) throw new Waiting(`still holds ${pending.join(', ')}`);
      if (personal) await this.empty(tx, personal.id);
      await keepSuccession(sqlOver(tx), account.id);
      await rawQuery(
        tx,
        `WITH keys AS (DELETE FROM api_keys WHERE user_id = $1),
              agents AS (DELETE FROM agent_grants WHERE user_id = $1),
              idem AS (DELETE FROM idempotency_keys WHERE user_id = $1),
              settings AS (DELETE FROM user_settings WHERE user_id = $1),
              told AS (UPDATE failure_emails SET user_id = NULL WHERE user_id = $1),
              untold AS (DELETE FROM failure_email_opt_outs WHERE user_id = $1),
              refused AS (DELETE FROM refused_addresses WHERE user_id = $1),
              secrets AS (DELETE FROM platform_secrets WHERE user_id = $1),
              identities AS (DELETE FROM user_identities WHERE user_id = $1),
              sessions AS (DELETE FROM auth_sessions WHERE user_id = $1),
              backup AS (DELETE FROM user_backup_codes WHERE user_id = $1),
              totp AS (DELETE FROM user_totp WHERE user_id = $1),
              codes AS (DELETE FROM email_challenges WHERE user_id = $1),
              leavings AS (DELETE FROM held_addresses WHERE user_id = $1),
              oidc AS (DELETE FROM oidc_login_states WHERE user_id = $1),
              oauth AS (DELETE FROM oauth_states WHERE user_id = $1)
         SELECT 1`,
        [account.id],
      );
      await this.usage.forget(tx, account.id);
      await rawMutate(
        tx,
        `UPDATE users u SET email = ${placeholderEmailSql('u')}, name = $2, email_verified = false, email_vouched = false,
                hashed_password = NULL, clerk_user_id = NULL, former_emails = NULL
          WHERE u.id = $1`,
        [account.id, DELETED_USER_NAME],
      );
    });
  }

  private async empty(tx: EntityManager, orgId: string): Promise<void> {
    await this.forgetRetiredWebhooks(tx, orgId);
    // Before the events, as a variable's own delete takes them.
    await rawMutate(tx, `DELETE FROM workspace_vars WHERE org_id = $1`, [orgId]);
    await rawMutate(
      tx,
      `DELETE FROM environment_connections WHERE environment_id IN (SELECT id FROM environments WHERE org_id = $1)`,
      [orgId],
    );
    await rawQuery(
      tx,
      `WITH secrets AS (DELETE FROM platform_secrets WHERE org_id = $1),
            keys AS (DELETE FROM api_keys WHERE org_id = $1),
            agents AS (DELETE FROM agent_grants WHERE org_id = $1),
            invites AS (DELETE FROM org_invites WHERE org_id = $1),
            events AS (DELETE FROM domain_events WHERE org_id = $1)
       SELECT 1`,
      [orgId],
    );
    await rawMutate(tx, `UPDATE organizations SET name = $2, updated_at = now() WHERE id = $1`, [
      orgId,
      DELETED_USER_NAME,
    ]);
  }

  private assertSession(principal: Principal): void {
    if (principal.kind === 'api_key') {
      throw new DomainError('An API key cannot delete its account.', 403);
    }
  }

  private blocked(plan: DeletionPlan): DomainError {
    return new DomainError('This account cannot be deleted yet.', 409, {
      code: 'account_deletion_blocked',
      blockers: plan.blockers,
    });
  }

  private refusal(err: unknown): unknown {
    if (err instanceof AccountGone) {
      return new DomainError(err.message, 404, {
        code: err.deleting ? 'account_deleting' : 'account_not_found',
      });
    }
    return err;
  }
}
