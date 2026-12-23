import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { noticeAddressOf } from '../accounts/own-address';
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

  /** The workflow's maker while a notice can reach them and they may read it (constitution rows 16 and 20), otherwise each owner of its workspace by the same test; whoever turned the emails off is still among them. */
  async of(workflow: WatchedWorkflow): Promise<FailureRecipient[]> {
    const maker = workflow.userId && (await this.addressOf(workflow.userId, workflow));
    if (workflow.userId && maker) return [{ userId: workflow.userId, to: maker, as: 'maker' }];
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

  private async addressOf(userId: string, workflow: WatchedWorkflow): Promise<string | null> {
    const { openSignup } = this.config.get('env', { infer: true });
    const to = await noticeAddressOf(sqlOver(this.dataSource.manager), userId, openSignup);
    if (!to) return null;
    const mayRead = await this.policy.personCan(userId, 'read', {
      orgId: workflow.orgId,
      ownerUserId: workflow.userId,
    });
    return mayRead ? to : null;
  }
}
