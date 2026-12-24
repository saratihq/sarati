import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { noticeAddressOf } from '../accounts/own-address';
import { addressRefusedAt } from '../accounts/refused-address';
import type { EnvConfig } from '../config/env.config';
import { rawQuery } from '../database/raw-query';
import { sqlOver } from '../database/sql-port';
import { PolicyService } from '../policy/policy.service';

/** A workflow, as deciding who hears that it fails reads it. */
export interface WatchedWorkflow {
  id: string;
  userId: string | null;
  orgId: string | null;
}

/** Somebody the emails about a workflow go to: its maker, or an owner of its workspace standing in for a maker who can't be emailed. */
export interface FailureRecipient {
  userId: string;
  to: string;
  as: 'maker' | 'owner';
}

/** How long a refused address is left alone while others are asked in its place. */
const REFUSED_LEFT_ALONE_MS = 7 * 24 * 3_600_000;

/** Decides who hears that a workflow fails, asked afresh each time, as nothing stores an address or who may read. */
@Injectable()
export class FailureEmailRecipients {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly policy: PolicyService,
  ) {}

  /** The workflow's maker while a notice can reach them and they may read it (constitution rows 16 and 20), otherwise each owner of its workspace by the same test; whoever turned the emails off is still among them. A refused address is asked only once nobody else is left, and once a week beside those asked in its place, so a server that refused it by mistake silences nobody for good. The people in `besides` are passed over as if theirs were. */
  async of(workflow: WatchedWorkflow, besides: string[] = []): Promise<FailureRecipient[]> {
    const maker = workflow.userId && (await this.addressOf(workflow.userId, workflow));
    const made: FailureRecipient[] = maker ? [{ userId: workflow.userId!, to: maker, as: 'maker' }] : [];
    if (made.length > 0 && !(await this.passedOver(made[0]!, workflow, besides))) return made;
    const asked = ({ userId }: FailureRecipient): boolean => !besides.includes(userId);
    const owners = (await this.owners(workflow)).filter(asked);
    const sql = sqlOver(this.dataSource.manager);
    const reached: FailureRecipient[] = [];
    for (const owner of owners)
      if (!(await addressRefusedAt(sql, owner.userId, owner.to))) reached.push(owner);
    if (reached.length === 0 && made.length === 0) return owners;
    const refusedAt = maker && (await addressRefusedAt(sql, workflow.userId!, maker));
    const again = refusedAt && Date.now() - refusedAt.getTime() >= REFUSED_LEFT_ALONE_MS;
    return [...(again || reached.length === 0 ? made.filter(asked) : []), ...reached];
  }

  /** As whom `userId` is sent the emails about `workflow`, or null: an owner is one too while the last of them went to them, as it does beside a maker no answer comes from. */
  async standingOf(userId: string, workflow: WatchedWorkflow): Promise<FailureRecipient['as'] | null> {
    const among = (people: FailureRecipient[]) => people.find((person) => person.userId === userId)?.as;
    const standing = among(await this.of(workflow));
    if (standing || !workflow.userId) return standing ?? null;
    const told = await rawQuery(
      this.dataSource.manager,
      `SELECT 1 FROM failure_emails e JOIN failure_alerts a ON a.id = e.alert_id AND a.emails = e.number
        WHERE a.workflow_id = $1 AND e.user_id = $2 AND e.tries > 0`,
      [workflow.id, userId],
    );
    return (told.length > 0 && among(await this.of(workflow, [workflow.userId]))) || null;
  }

  /** Whether a mail server refused `userId`'s address for good and nothing has reached it since. */
  async isRefused(userId: string): Promise<boolean> {
    const to = await this.noticeAddress(userId);
    return to !== null && (await addressRefusedAt(sqlOver(this.dataSource.manager), userId, to)) !== null;
  }

  // A maker who turned these off keeps the owners out of it, whether or not mail still reaches them.
  private async passedOver(
    { userId, to }: FailureRecipient,
    workflow: WatchedWorkflow,
    besides: string[],
  ): Promise<boolean> {
    const sql = sqlOver(this.dataSource.manager);
    if (!besides.includes(userId) && !(await addressRefusedAt(sql, userId, to))) return false;
    return (await this.offFor([userId], workflow.id)).size === 0;
  }

  private async owners(workflow: WatchedWorkflow): Promise<FailureRecipient[]> {
    if (!workflow.orgId) return [];
    const owners = await rawQuery<{ user_id: string }>(
      this.dataSource.manager,
      `SELECT user_id FROM org_members WHERE org_id = $1 AND role = 'owner' ORDER BY created_at, user_id`,
      [workflow.orgId],
    );
    const standingIn: FailureRecipient[] = [];
    for (const { user_id: userId } of owners) {
      const to = await this.addressOf(userId, workflow);
      if (to) standingIn.push({ userId, to, as: 'owner' });
    }
    return standingIn;
  }

  /** Which of `userIds` turned these emails off, for `workflowId` or for all. */
  async offFor(userIds: string[], workflowId: string, em?: EntityManager): Promise<Set<string>> {
    const rows = await rawQuery<{ user_id: string }>(
      em ?? this.dataSource.manager,
      `SELECT DISTINCT user_id FROM failure_email_opt_outs
        WHERE user_id = ANY($1::uuid[]) AND (workflow_id IS NULL OR workflow_id = $2)`,
      [userIds, workflowId],
    );
    return new Set(rows.map((row) => row.user_id));
  }

  private noticeAddress(userId: string): Promise<string | null> {
    const { openSignup } = this.config.get('env', { infer: true });
    return noticeAddressOf(sqlOver(this.dataSource.manager), userId, openSignup);
  }

  private async addressOf(userId: string, workflow: WatchedWorkflow): Promise<string | null> {
    const to = await this.noticeAddress(userId);
    if (!to) return null;
    const mayRead = await this.policy.personCan(userId, 'read', {
      orgId: workflow.orgId,
      ownerUserId: workflow.userId,
    });
    return mayRead ? to : null;
  }
}
