import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { noticeAddressOf } from '../accounts/own-address';
import { isRefusedAddress } from '../accounts/refused-address';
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

/** Decides who hears that a workflow fails, asked afresh each time, as nothing stores an address or who may read. */
@Injectable()
export class FailureEmailRecipients {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly policy: PolicyService,
  ) {}

  /** The workflow's maker while a notice can reach them and they may read it (constitution rows 16 and 20), otherwise each owner of its workspace by the same test; whoever turned the emails off is still among them. An address refused for good is asked only once nobody else is left, so a server that refused everybody by mistake silences nobody for good. */
  async of(workflow: WatchedWorkflow): Promise<FailureRecipient[]> {
    const maker = workflow.userId && (await this.addressOf(workflow.userId, workflow));
    const made: FailureRecipient[] = maker ? [{ userId: workflow.userId!, to: maker, as: 'maker' }] : [];
    if (made.length > 0 && !(await this.passedOver(made[0]!, workflow))) return made;
    const owners = await this.owners(workflow);
    const sql = sqlOver(this.dataSource.manager);
    const reached: FailureRecipient[] = [];
    for (const owner of owners)
      if (!(await isRefusedAddress(sql, owner.userId, owner.to))) reached.push(owner);
    if (reached.length > 0) return reached;
    return made.length > 0 ? made : owners;
  }

  /** Whether a mail server refused `userId`'s address for good and nothing has reached it since. */
  async isRefused(userId: string): Promise<boolean> {
    const to = await this.noticeAddress(userId);
    return to !== null && isRefusedAddress(sqlOver(this.dataSource.manager), userId, to);
  }

  // A maker who turned these off keeps the owners out of it, whether or not mail still reaches them.
  private async passedOver({ userId, to }: FailureRecipient, workflow: WatchedWorkflow): Promise<boolean> {
    if (!(await isRefusedAddress(sqlOver(this.dataSource.manager), userId, to))) return false;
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
