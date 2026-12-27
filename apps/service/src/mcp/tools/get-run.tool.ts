import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import type { ApiScope } from '../../auth/scopes';
import { DomainError } from '../../common/domain-error';
import { PolicyService } from '../../policy/policy.service';
import { runAccessOf } from '../../runs/run-access';
import type { Decider as DeciderShape, RunWaiting } from '../../runs/run-waits';
import { RunsService } from '../../runs/runs.service';
import { failedNodeIdOf } from '../../runs/run-failure';
import type { McpCallContext, McpTool } from '../mcp-tool';

const Input = z.object({
  run_id: z
    .string()
    .min(1)
    .describe('The run handle a run listing or an execution returned (`<owner>:<run>` or a bare run id).'),
  include_step_outputs: z
    .boolean()
    .default(false)
    .describe(
      'Include each step’s full provider payload. Off by default — payloads are unbounded third-party content; read the log first and ask for outputs only when you need them.',
    ),
});

const Decider = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string().nullable(),
}) satisfies z.ZodType<DeciderShape>;

const Waiting = z.object({
  kind: z.enum(['timer', 'event', 'decided']),
  until: z.string().nullable(),
  decided_by: Decider.nullable().optional(),
}) satisfies z.ZodType<RunWaiting>;

const Step = z.object({
  /** Unique per step in the run — a node inside a loop or a branch runs under several. */
  step_key: z.string(),
  node_id: z.string(),
  kind: z.string(),
  status: z.string(),
  /** Provider calls this step took — greater than 1 means it was retried. */
  attempts: z.number(),
  /** The step errored but the run continued past it (continue-on-fail). */
  continued: z.boolean(),
  /** The step replayed a pinned sample instead of calling the provider. */
  pinned: z.boolean(),
  error: z.string().nullable(),
  /** Its run was cancelled before the step finished: `status` reads `error`, but nothing went wrong in it. */
  cancelled: z.boolean(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  /** Set while this step is parked — a run can wait on several steps at once. */
  waiting: Waiting.nullable(),
  /** Who answered this wait — each approval names its own; null until the run takes an answer. */
  decided_by: Decider.nullable(),
  /** When that answer was made. */
  decided_at: z.string().nullable(),
  output: z.unknown().optional(),
});

const Output = z.object({
  run_id: z.string(),
  status: z.string(),
  workflow_id: z.string().nullable(),
  workflow_name: z.string().nullable(),
  workflow_version_id: z.string().nullable(),
  environment: z.string().nullable(),
  /** The `{{$vars.…}}` values the run was given as it started, which later changes leave alone; null for one that uses none, absent where its steps are not shown. */
  variables: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .nullable()
    .optional(),
  source: z.string().nullable(),
  /** The run fired no state-changing external call. */
  dry_run: z.boolean(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  duration_ms: z.number().nullable(),
  error: z.string().nullable(),
  /** Set while `waiting`: `timer` resumes on its own at `until`; `event` waits for someone to answer it; `decided` has `decided_by`'s answer on its way. */
  waiting: Waiting.nullable(),
  /** The node whose failure ended the run; null when it completed, was cancelled, or every failure was tolerated. */
  failed_node_id: z.string().nullable(),
  /** Non-fatal notes from the rails and from `{{ref}}`s that resolved to nothing. */
  warnings: z.array(z.object({ node_id: z.string(), message: z.string() })),
  steps: z.array(Step),
  outputs: z.record(z.string(), z.unknown()).optional(),
  /** The workflow's answer, where a team workspace shows its agents that and not the steps. */
  result: z.unknown().optional(),
  /** What was left out of the run, and why. */
  note: z.string().optional(),
  /** Whether payloads are present at all — so an empty log is never mistaken for an empty run. */
  step_outputs_included: z.boolean(),
});

type StepRow = Record<string, unknown>;

function str(row: StepRow, key: string): string {
  const value = row[key];
  return typeof value === 'string' ? value : '';
}

function nullableStr(row: StepRow, key: string): string | null {
  const value = row[key];
  return typeof value === 'string' ? value : null;
}

function warningsOf(steps: readonly StepRow[]): Array<{ node_id: string; message: string }> {
  return steps.flatMap((s) => {
    const list = Array.isArray(s.warnings) ? s.warnings : [];
    return list
      .filter((w): w is string => typeof w === 'string')
      .map((message) => ({ node_id: str(s, 'node_id'), message }));
  });
}

function toStep(row: StepRow, includeOutputs: boolean): z.infer<typeof Step> {
  const waiting = Waiting.safeParse(row.waiting);
  const decider = Decider.safeParse(row.decided_by);
  return {
    step_key: str(row, 'step_key'),
    node_id: str(row, 'node_id'),
    kind: str(row, 'kind'),
    status: str(row, 'status'),
    attempts: typeof row.attempts === 'number' ? row.attempts : 1,
    continued: row.continued === true,
    pinned: row.pinned === true,
    error: nullableStr(row, 'error'),
    cancelled: row.cancelled === true,
    started_at: nullableStr(row, 'started_at'),
    finished_at: nullableStr(row, 'finished_at'),
    waiting: waiting.success ? waiting.data : null,
    decided_by: decider.success ? decider.data : null,
    decided_at: nullableStr(row, 'decided_at'),
    ...(includeOutputs ? { output: row.output ?? null } : {}),
  };
}

@Injectable()
export class GetRunTool implements McpTool {
  readonly name = 'orchestr_get_run';
  readonly scope: ApiScope = 'workflow:read';
  readonly openToTeamKeys = true;
  readonly title = 'Get a run';
  readonly description =
    "Run status, per-step log — each answered wait names who answered it — the failing node and any warnings, the variables it was given — and, for a waiting run, whether it resumes on its own, waits for someone to answer it, or has a decision on its way. A key reads only runs recorded as its holder's, in a workspace the key reaches — whether one of their keys or sessions started the run or a trigger fired it as them. Reach over other members' runs belongs to a signed-in session, not to a key. In a team workspace a key reads only runs that its holder's own keys and agents started, and of a workflow it called only the answer and which step failed.";
  readonly inputSchema = Input;
  readonly outputSchema = Output;
  readonly annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  constructor(
    private readonly runs: RunsService,
    private readonly policy: PolicyService,
  ) {}

  async run(input: unknown, ctx: McpCallContext): Promise<z.infer<typeof Output>> {
    const { run_id, include_step_outputs } = Input.parse(input);
    // The flag is a READ option, not a filter over an already-assembled payload.
    const detail = await this.runs.getRun(run_id, await runAccessOf(ctx.principal, this.policy), {
      includeStepOutputs: include_step_outputs,
    });
    if (detail.status === 'not_found') {
      throw new DomainError(
        `Run ${run_id} not found — it does not exist, or it is not readable by this credential.`,
        404,
      );
    }
    const { told } = detail;
    const steps: StepRow[] = detail.steps ?? [];
    const includeOutputs = include_step_outputs && !told;

    return {
      run_id: detail.runId,
      status: detail.status,
      workflow_id: detail.workflow_id,
      workflow_name: detail.workflow_name,
      workflow_version_id: detail.workflow_version_id,
      environment: detail.environment,
      ...(told ? {} : { variables: detail.variables }),
      source: detail.source,
      dry_run: detail.dry_run,
      started_at: detail.started_at ?? null,
      finished_at: detail.finished_at ?? null,
      duration_ms: detail.duration_ms,
      error: detail.error ?? null,
      waiting: detail.waiting,
      failed_node_id: told ? told.failed_node_id : failedNodeIdOf(steps),
      warnings: warningsOf(steps),
      steps: steps.map((s) => toStep(s, includeOutputs)),
      ...(includeOutputs ? { outputs: detail.outputs ?? {} } : {}),
      step_outputs_included: includeOutputs,
      ...(told?.answer === undefined ? {} : { result: told.answer }),
      ...(told ? { note: told.note } : {}),
    };
  }
}
