import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import type { UserPrincipal } from '../auth/principal';
import { failureEmailsOff, type EnvConfig } from '../config/env.config';
import { rawQuery } from '../database/raw-query';
import { WorkflowAccessService } from '../workflows/workflow-access.service';
import { FailureEmailRecipients } from './failure-email-recipients';

/** A person's switch for every workflow. */
export interface FailureEmailSetting {
  /** Whether they want these emails. */
  on: boolean;
  /** Why this instance sends none, whatever they want; null while it sends them. */
  unavailable: 'no_mail' | 'turned_off' | null;
  /** Whether a mail server refused their address for good, so these go to the workspace's owners instead. */
  address_refused: boolean;
}

/** A person's switch for one workflow. */
export interface WorkflowFailureEmailSetting {
  on: boolean;
  /** Why this workflow's emails go to them; null when they don't, or this instance sends none, and then there is no switch to show. */
  sent_as: 'maker' | 'owner' | null;
  /** Whether they turned these emails off for every workflow, which this switch can't undo. */
  all_off: boolean;
}

/** Who wants the emails that say a workflow failed: everybody they go to, until they turn them off for one workflow or for all. */
@Injectable()
export class FailureEmailSettingsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly access: WorkflowAccessService,
    private readonly recipients: FailureEmailRecipients,
  ) {}

  async forAll(userId: string): Promise<FailureEmailSetting> {
    const [off, refused] = await Promise.all([this.isOff(userId, null), this.recipients.isRefused(userId)]);
    return { on: !off, unavailable: this.off, address_refused: refused };
  }

  async setForAll(userId: string, on: boolean): Promise<FailureEmailSetting> {
    await this.write(userId, null, on);
    return this.forAll(userId);
  }

  /** The caller's switch for a workflow they may read; one they may not answers 404 (constitution row 16). */
  async forWorkflow(principal: UserPrincipal, workflowId: string): Promise<WorkflowFailureEmailSetting> {
    const workflow = await this.access.require(principal, workflowId, 'read');
    const userId = principal.user.id;
    const [off, allOff, people] = await Promise.all([
      this.isOff(userId, workflowId),
      this.isOff(userId, null),
      this.off ? [] : this.recipients.of(workflow),
    ]);
    const sentAs = people.find((person) => person.userId === userId)?.as ?? null;
    return { on: !off, sent_as: sentAs, all_off: allOff };
  }

  async setForWorkflow(
    principal: UserPrincipal,
    workflowId: string,
    on: boolean,
  ): Promise<WorkflowFailureEmailSetting> {
    await this.access.require(principal, workflowId, 'read');
    await this.write(principal.user.id, workflowId, on);
    return this.forWorkflow(principal, workflowId);
  }

  private get off(): FailureEmailSetting['unavailable'] {
    return failureEmailsOff(this.config.get('env', { infer: true }));
  }

  private async isOff(userId: string, workflowId: string | null): Promise<boolean> {
    const rows = await rawQuery(
      this.dataSource.manager,
      `SELECT 1 FROM failure_email_opt_outs WHERE user_id = $1 AND workflow_id IS NOT DISTINCT FROM $2::uuid`,
      [userId, workflowId],
    );
    return rows.length > 0;
  }

  // A workflow deleted meanwhile keeps no switch, and the answer read after it is then its 404.
  private async write(userId: string, workflowId: string | null, on: boolean): Promise<void> {
    if (on) {
      await this.dataSource.query(
        `DELETE FROM failure_email_opt_outs WHERE user_id = $1 AND workflow_id IS NOT DISTINCT FROM $2::uuid`,
        [userId, workflowId],
      );
      return;
    }
    await this.dataSource.query(
      `INSERT INTO failure_email_opt_outs (user_id, workflow_id)
       SELECT $1, $2::uuid WHERE $2::uuid IS NULL OR EXISTS (SELECT 1 FROM workflows WHERE id = $2::uuid FOR KEY SHARE)
       ON CONFLICT DO NOTHING`,
      [userId, workflowId],
    );
  }
}
