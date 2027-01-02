import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { madeByView } from '../auth/made-by';
import type { Principal } from '../auth/principal';
import { DomainError } from '../common/domain-error';
import { isTriggerNode } from '../compiler/compile-ir';
import { callsWorkflow } from '../compiler/compile-ir-dag';
import type { MakerKind } from '../database/entities/made-by';
import { WorkflowEntity } from '../database/entities/workflow.entity';
import { now } from '../database/ids';
import { rawMutate, rawQuery } from '../database/raw-query';
import { liveVersionsOf, versionsThatUse } from '../environments/live-versions';
import { EventsService } from '../events/events.service';
import type { WorkflowIR } from '../ir/models';
import type { ActivationHealth } from '../triggers/activation-health';
import { MANUAL_TRIGGER } from '../triggers/trigger-catalog.service';
import { TriggerSignalsService } from '../triggers/trigger-signals.service';
import { EnvPointersService, PROD_ENV } from './env-pointers.service';
import { lockWorkflowForPointerMove } from './workflow-row-lock';

/** How a workflow's switch stands, as its page tells it. */
export type SwitchView = {
  /** Null while it is on. */
  off_since: string | null;
  /** Who switched it off, and the key or agent that acted for them; null where the record names nobody any more. */
  off_by: string | null;
  off_made_by: Record<string, unknown> | null;
  /** Whether there is anything to switch: it is off, or a live version of it starts by more than a person running it. */
  can_switch: boolean;
};

/** What switching a workflow off now would leave and drop. */
export type SwitchOffEffects = {
  /** Its runs that are under way, which finish. */
  runs_under_way: number;
  /** Events its triggers hold until there is room, which are thrown away. */
  waiting_events: number;
  /** The other workflows that are on and whose live version calls it, by name; those calls fail. */
  callers: Array<{ workflow_id: string; workflow_name: string }>;
};

/** A workflow's one on/off switch, for every environment at once; `runtime/workflow-switch.ts` is what it holds back (constitution row 37). */
@Injectable()
export class WorkflowSwitchService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly envPointers: EnvPointersService,
    private readonly events: EventsService,
    private readonly triggerSignals: TriggerSignalsService,
  ) {}

  /** Switches the workflow on or off for whoever may promote, and answers how it and its triggers stand; one that already stands so keeps since when and by whom. */
  async turn(
    workflowId: string,
    on: boolean,
    actor: Principal,
  ): Promise<SwitchView & { triggers: ActivationHealth[] | null }> {
    const wf = await this.dataSource.transaction(async (em) => {
      await lockWorkflowForPointerMove(em, workflowId);
      const held = await em.findOneByOrFail(WorkflowEntity, { id: workflowId });
      await this.envPointers.assertMayPromote(em, held.orgId, PROD_ENV, actor, 'switch');
      if (on !== (held.switchedOffAt !== null)) return held;
      if (!on && !(await startsWithoutAPerson(em, workflowId))) {
        throw new DomainError(
          `Workflow "${held.name}" has nothing to switch off: no live version of it starts by anything but a person running it.`,
          409,
          { code: 'nothing_to_switch_off' },
        );
      }
      held.switchedOffAt = on ? null : now();
      await em.update(WorkflowEntity, { id: workflowId }, { switchedOffAt: held.switchedOffAt });
      if (!on) await silenceTriggers(em, workflowId);
      await this.events.emit(em, {
        orgId: held.orgId,
        by: actor,
        type: on ? 'workflow.switched_on' : 'workflow.switched_off',
        subjectType: 'workflow',
        subjectId: workflowId,
      });
      return held;
    });
    // Off holds from the commit on, so what its apps still have to be told goes on behind the answer.
    if (!on) await this.triggerSignals.enqueue(workflowId);
    return {
      ...(await this.viewOf(wf)),
      triggers: on ? await this.triggerSignals.settleAll(workflowId) : [],
    };
  }

  /** What switching it off now would leave running and throw away. */
  async effectsOfOff({ id: workflowId, orgId }: WorkflowEntity): Promise<SwitchOffEffects> {
    const [counted] = await rawQuery<Omit<SwitchOffEffects, 'callers'>>(
      this.dataSource.manager,
      `SELECT (SELECT count(*)::int FROM runtime_runs
                WHERE workflow_id = $1 AND status IN ('running', 'waiting') AND NOT dry_run) AS runs_under_way,
              (SELECT count(*)::int FROM trigger_waiting_events e
                 JOIN runtime_trigger_activations a ON a.id = e.activation_id
                WHERE a.workflow_id = $1 AND e.starting_at IS NULL) AS waiting_events`,
      [workflowId],
    );
    const callers = orgId ? await callersOf(this.dataSource.manager, orgId, workflowId) : [];
    return { ...(counted ?? { runs_under_way: 0, waiting_events: 0 }), callers };
  }

  async viewOf(wf: WorkflowEntity): Promise<SwitchView> {
    if (!wf.switchedOffAt) {
      const canSwitch = await startsWithoutAPerson(this.dataSource.manager, wf.id);
      return { off_since: null, off_by: null, off_made_by: null, can_switch: canSwitch };
    }
    const by = await this.switchedOffBy(wf.id);
    return {
      off_since: wf.switchedOffAt.toISOString(),
      off_by: by?.person ?? null,
      off_made_by: by
        ? madeByView({ madeByKind: by.kind, madeByName: by.name, madeByClientId: by.client_id })
        : null,
      can_switch: true,
    };
  }

  private async switchedOffBy(workflowId: string): Promise<SwitchedOffBy | undefined> {
    const [by] = await rawQuery<SwitchedOffBy>(
      this.dataSource.manager,
      `SELECT u.name AS person, CASE e.actor_type WHEN 'user' THEN 'person' ELSE e.actor_type END AS kind,
              COALESCE(k.name, g.client_name) AS name, g.client_id
         FROM domain_events e
         LEFT JOIN users u ON u.id = e.actor_user_id
         LEFT JOIN api_keys k ON e.actor_type = 'api_key' AND k.id::text = e.payload ->> 'credential_id'
         LEFT JOIN agent_grants g ON e.actor_type = 'agent' AND g.id::text = e.payload ->> 'credential_id'
        WHERE e.type = 'workflow.switched_off' AND e.subject_id = $1
        ORDER BY e.created_at DESC LIMIT 1`,
      [workflowId],
    );
    return by;
  }
}

interface SwitchedOffBy {
  person: string | null;
  kind: MakerKind;
  name: string | null;
  client_id: string | null;
}

// Whether a version live in any environment starts by a trigger of its own, or as another workflow's or an agent's call.
async function startsWithoutAPerson(em: EntityManager, workflowId: string): Promise<boolean> {
  const live = await rawQuery<{ document: Partial<WorkflowIR> | null }>(
    em,
    `SELECT COALESCE(v.workflow_ir, v.workflow_json) AS document FROM workflow_versions v
      WHERE v.id IN (SELECT version_id FROM workflow_env_pointers WHERE workflow_id = $1
                     UNION SELECT active_version_id FROM workflows WHERE id = $1)`,
    [workflowId],
  );
  return live.some(({ document }) =>
    (document?.nodes ?? []).some((node) => isTriggerNode(node) && node.node_type !== MANUAL_TRIGGER),
  );
}

async function callersOf(
  em: EntityManager,
  orgId: string,
  workflowId: string,
): Promise<SwitchOffEffects['callers']> {
  const live = (await liveVersionsOf(em, orgId)).filter(
    (row) => !row.switchedOff && row.workflowId !== workflowId,
  );
  const calling = await versionsThatUse(em, live, workflowId, (document: Partial<WorkflowIR> | null) =>
    callsWorkflow(document, workflowId),
  );
  const names = new Map(
    live.filter((row) => calling.has(row.versionId)).map((row) => [row.workflowId, row.workflowName]),
  );
  return [...names].map(([workflow_id, workflow_name]) => ({ workflow_id, workflow_name }));
}

// Every intake passes over a paused trigger at once, before the reconcile takes it down at its app; what it held for room would start late, or end as failed.
async function silenceTriggers(em: EntityManager, workflowId: string): Promise<void> {
  const rows = await rawQuery<{ id: string }>(
    em,
    `SELECT id FROM runtime_trigger_activations WHERE workflow_id = $1 ORDER BY id FOR UPDATE`,
    [workflowId],
  );
  const ids = rows.map(({ id }) => id);
  if (ids.length === 0) return;
  await rawMutate(em, `UPDATE runtime_trigger_activations SET paused = true WHERE id = ANY($1::uuid[])`, [
    ids,
  ]);
  await rawMutate(em, `DELETE FROM trigger_waiting_events WHERE activation_id = ANY($1::uuid[])`, [ids]);
}
