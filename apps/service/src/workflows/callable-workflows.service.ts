import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { compileForCall } from '../compiler/compile-for-run';
import { rawQuery } from '../database/raw-query';
import { PROD_ENV } from '../environments/env-name';
import { liveVersionsOf, type LiveVersion } from '../environments/live-versions';
import type { WorkflowIR } from '../ir/models';
import { pausesForEvent } from '../runtime/event-wait';
import { contractOfDocument } from '../runtime/workflow-tool-contract';
import type { WorkflowToolInput } from '../runtime/workflow-tool-contract';

export type { WorkflowToolInput };

/** One workflow that DECLARES itself callable, as a caller sees it. */
export interface WorkflowTool {
  workflowId: string;
  name: string;
  description: string;
  inputs: WorkflowToolInput[];
}

/** Why a step that calls a workflow fails in one environment. */
export type Uncallable = 'switched_off' | 'not_live' | 'not_callable' | 'cannot_run' | 'waits_for_event';

/** One workflow a step can call somewhere, and what its live version makes of the call in production, then in each other environment that runs anything. */
export interface StepCallable extends WorkflowTool {
  environments: Array<{ environment: string; unavailable: Uncallable | null }>;
}

type Contract = Omit<WorkflowTool, 'workflowId'>;

/** What calling one version comes to: the contract it declares, and why the call fails. */
interface CallVerdict {
  contract: Contract | null;
  unavailable: Uncallable | null;
}

const NOT_LIVE: CallVerdict = { contract: null, unavailable: 'not_live' };

interface PublishedRow {
  workflow_id: string;
  workflow_name: string;
  document: Record<string, unknown> | null;
}

/** Which of an org's workflows can be called: those whose live version has an `orchestr:tool_trigger` with a description and a usable tool name — in production for MCP ({@link listFor}), which leaves out one that is switched off and drops a name two of them share, and in each environment for a step ({@link listForSteps}), which runs what is live in its own run's. */
@Injectable()
export class CallableWorkflowsService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async listFor(orgId: string | null): Promise<WorkflowTool[]> {
    if (!orgId) return [];
    const rows = await rawQuery<PublishedRow>(
      this.dataSource.manager,
      `SELECT w.id AS workflow_id,
              w.name AS workflow_name,
              COALESCE(v.workflow_ir, v.workflow_json) AS document
         FROM workflows w
         JOIN environments e ON e.org_id = w.org_id AND e.is_prod = true
         JOIN workflow_env_pointers p ON p.workflow_id = w.id AND p.environment_id = e.id
         JOIN workflow_versions v ON v.id = p.version_id
        WHERE w.org_id = $1 AND w.switched_off_at IS NULL
        ORDER BY w.name`,
      [orgId],
    );
    return rows.flatMap((row) => this.toolOf(row) ?? []);
  }

  /** The workflows any environment's live version declares callable, with where a step calling them fails and why. */
  async listForSteps(orgId: string | null): Promise<StepCallable[]> {
    if (!orgId) return [];
    const live = await liveVersionsOf(this.dataSource.manager, orgId);
    const verdicts = await this.verdictsOn(live);
    // An environment nothing runs in yet would be named "not live" on every workflow.
    const inUse = new Set([PROD_ENV, ...live.flatMap((row) => (row.versionId ? [row.environment] : []))]);
    const byWorkflow = new Map<string, LiveVersion[]>();
    for (const row of live) byWorkflow.set(row.workflowId, [...(byWorkflow.get(row.workflowId) ?? []), row]);
    return [...byWorkflow].flatMap(([workflowId, rows]) => {
      const calls = rows.map((row) => ({
        environment: row.environment,
        ...verdictOn(row, verdicts),
      }));
      const declared = calls.filter((call) => call.contract !== null);
      const offered = declared.find((call) => call.unavailable === null) ?? declared[0];
      if (!offered?.contract) return [];
      const environments = calls
        .filter((call) => inUse.has(call.environment))
        .map(({ environment, unavailable }) => ({ environment, unavailable }));
      return [{ workflowId, ...offered.contract, environments }];
    });
  }

  private async verdictsOn(live: LiveVersion[]): Promise<Map<string, CallVerdict>> {
    const liveAs = new Map(live.flatMap((row) => (row.versionId ? [[row.versionId, row] as const] : [])));
    const rows = await rawQuery<{
      id: string;
      workflow_ir: Record<string, unknown> | null;
      workflow_json: Record<string, unknown> | null;
    }>(
      this.dataSource.manager,
      `SELECT id, workflow_ir, CASE WHEN workflow_ir IS NULL THEN workflow_json END AS workflow_json
         FROM workflow_versions WHERE id = ANY($1)`,
      [[...liveAs.keys()]],
    );
    return new Map(
      rows.map(({ id, workflow_ir: ir, workflow_json: json }) => {
        const { workflowId, workflowName } = liveAs.get(id)!;
        const contract = contractOfDocument(ir ?? json, workflowName);
        return [id, { contract, unavailable: whyUncallable(ir, contract, workflowId) }];
      }),
    );
  }

  private toolOf(row: PublishedRow): WorkflowTool | null {
    const contract = contractOfDocument(row.document, row.workflow_name);
    return contract ? { workflowId: row.workflow_id, ...contract } : null;
  }
}

// A switched-off workflow keeps the contract its live version declares, so the picker still names it.
function verdictOn(row: LiveVersion, verdicts: ReadonlyMap<string, CallVerdict>): CallVerdict {
  const verdict = (row.versionId && verdicts.get(row.versionId)) || NOT_LIVE;
  return row.switchedOff ? { ...verdict, unavailable: 'switched_off' } : verdict;
}

// In the order `SubWorkflowRunnerService` refuses a call.
function whyUncallable(
  ir: Record<string, unknown> | null,
  contract: Contract | null,
  workflowId: string,
): Uncallable | null {
  if (!ir) return 'cannot_run';
  if (!contract) return 'not_callable';
  try {
    const plan = compileForCall(ir as unknown as WorkflowIR, workflowId);
    return pausesForEvent(plan) ? 'waits_for_event' : null;
  } catch {
    return 'cannot_run';
  }
}
