import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { errorMessage } from '../common/error-message';
import { rawMutate, rawQuery } from '../database/raw-query';
import type { TriggerTroubleSaid } from '../mail/templates/trigger-trouble';
import { dueSooner, givesWay } from '../runs/failed-run-counter';
import { type ActivationFault, hasLasted } from '../triggers/activation-fault';
import type { ActivationHealth } from '../triggers/activation-health';
import { TriggerSignalsService } from '../triggers/trigger-signals.service';

/** SQL true for an alert whose trigger is in a trouble worth an email now. */
export const triggerInTrouble = (alert: string): string =>
  `(${alert}.trigger_trouble IS NOT NULL AND ${alert}.trigger_ended_at IS NULL)`;

interface Troubled {
  environment_id: string;
  trouble: TriggerTroubleSaid;
}

/** Keeps in each workflow and environment's `failure_alerts` row whether its trigger is in a lasting trouble, by the answer its card shows. */
@Injectable()
export class TriggerTroubleWatch {
  private readonly logger = new Logger('FailureEmails');

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly signals: TriggerSignalsService,
  ) {}

  /** Looks at every trigger that has failed for long enough and every one an alert says is in trouble, until `signal` aborts. */
  async look(signal: AbortSignal): Promise<void> {
    const failing = await rawQuery<{ workflow_id: string; fault: ActivationFault }>(
      this.dataSource.manager,
      `SELECT workflow_id, fault FROM runtime_trigger_activations
        WHERE fault ->> 'reason' = last_error AND NOT paused ORDER BY workflow_id`,
    );
    const known = await rawQuery<{ workflow_id: string }>(
      this.dataSource.manager,
      `SELECT a.workflow_id FROM failure_alerts a WHERE ${triggerInTrouble('a')} ORDER BY a.workflow_id`,
    );
    const lasting = failing.filter((row) => hasLasted(row.fault));
    for (const workflowId of new Set([...lasting, ...known].map((row) => row.workflow_id))) {
      if (signal.aborted) return;
      await this.lookAt(workflowId);
    }
  }

  /** Looks at a workflow's triggers as they are now; one that can't be looked at keeps what was seen last, and stops no other. */
  async lookAt(workflowId: string): Promise<void> {
    try {
      const health = await this.signals.healthOf([workflowId]);
      await this.note(workflowId, troubledOf(health.get(workflowId) ?? []));
    } catch (err) {
      this.logger.warn(`the triggers of workflow ${workflowId} were not looked at: ${errorMessage(err)}`);
    }
  }

  private async note(workflowId: string, troubled: Troubled[]): Promise<void> {
    await this.dataSource.transaction(async (tx) => {
      await givesWay(tx);
      await rawMutate(
        tx,
        `UPDATE failure_alerts a SET trigger_ended_at = now()
          WHERE a.workflow_id = $1 AND ${triggerInTrouble('a')} AND NOT a.environment_id = ANY($2::uuid[])`,
        [workflowId, troubled.map((one) => one.environment_id)],
      );
      // Another trouble than the last one is told of a day after the last email, where that would be a week.
      await rawMutate(
        tx,
        `INSERT INTO failure_alerts AS a (workflow_id, environment_id, trigger_trouble)
         SELECT w.id, e.id, t.trouble FROM json_to_recordset($2::json) AS t(environment_id uuid, trouble jsonb)
           JOIN environments e ON e.id = t.environment_id JOIN workflows w ON w.id = $1
          ORDER BY e.id
         ON CONFLICT (workflow_id, environment_id) DO UPDATE
            SET trigger_trouble = EXCLUDED.trigger_trouble, trigger_ended_at = NULL,
                next_email_at = CASE WHEN a.trigger_trouble ->> 'fix' IS DISTINCT FROM EXCLUDED.trigger_trouble ->> 'fix'
                                     THEN ${dueSooner('a')} ELSE a.next_email_at END
          WHERE a.trigger_trouble IS DISTINCT FROM EXCLUDED.trigger_trouble OR a.trigger_ended_at IS NOT NULL`,
        [workflowId, JSON.stringify(troubled)],
      );
    });
  }
}

// One trouble for each environment, of the trigger that has been in it longest.
function troubledOf(entries: ActivationHealth[]): Troubled[] {
  const byEnvironment = new Map<string, Troubled>();
  for (const { environment_id: environmentId, trouble } of entries) {
    if (!trouble?.lasting || !trouble.fix || !trouble.since) continue;
    const { fix, since, since_at_least: atLeast } = trouble;
    const known = byEnvironment.get(environmentId);
    if (known && known.trouble.since <= since) continue;
    byEnvironment.set(environmentId, {
      environment_id: environmentId,
      trouble: { fix, since, since_at_least: atLeast },
    });
  }
  return [...byEnvironment.values()];
}
