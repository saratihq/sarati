import { Column, Entity, Index, PrimaryColumn, Unique } from 'typeorm';

import type { RefusedKeyMark } from '../../connections/refused-key';
import type { VariableValue } from '../../runtime/variable-rules';
import type { MakerKind } from './made-by';

export type RuntimeRunStatus = 'running' | 'waiting' | 'completed' | 'error' | 'cancelled';
/** The statuses a run has ended in, from which it never moves on. */
export const ENDED_RUN_STATUSES = [
  'completed',
  'error',
  'cancelled',
] as const satisfies readonly RuntimeRunStatus[];
export type RuntimeStepStatus = 'running' | 'completed' | 'error';
export type RuntimeStepKind =
  'action' | 'code' | 'delay' | 'waitForEvent' | 'agent' | 'callWorkflow' | 'reply' | 'if' | 'switch';
/**
 * What started the run (best-effort provenance for the runs panel); `mcp` = an agent invoked a
 * published workflow, `sub_workflow` = another workflow called it.
 */
export type RunSource = 'manual' | 'trigger' | 'webhook' | 'api' | 'review_test' | 'mcp' | 'sub_workflow';

/** One runtime run; `id` is the user-scoped run id (`<user_id>:<run_id>`) == the DBOS workflow id. */
@Entity('runtime_runs')
@Index('ix_runtime_runs_user_started', ['userId', 'startedAt'])
export class RuntimeRunEntity {
  @PrimaryColumn({ type: 'varchar', length: 200 })
  id!: string;

  /** Client-facing run id (unscoped). */
  @Column({ name: 'run_id', type: 'varchar', length: 120 })
  runId!: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId!: string;

  @Column({ name: 'plan_id', type: 'varchar', length: 200 })
  planId!: string;

  @Column({ type: 'json', nullable: true })
  plan!: Record<string, unknown> | null;

  @Column({ type: 'varchar', length: 20, default: 'running' })
  status!: RuntimeRunStatus;

  @Column({ type: 'json', nullable: true })
  outputs!: Record<string, unknown> | null;

  @Column({ type: 'text', nullable: true })
  error!: string | null;

  @Column({ name: 'started_at', type: 'timestamptz' })
  startedAt!: Date;

  @Column({ name: 'finished_at', type: 'timestamptz', nullable: true })
  finishedAt!: Date | null;

  /** The workflow this run executed (manual from-ir / workflow-bound trigger fires). */
  @Column({ name: 'workflow_id', type: 'uuid', nullable: true })
  workflowId!: string | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  source!: RunSource | null;

  /** The run that called this one; null for a top-level run. */
  @Column({ name: 'parent_run_id', type: 'varchar', length: 200, nullable: true })
  parentRunId!: string | null;

  /** The calling step's `step_key` in the parent run — what links the two in both directions. */
  @Column({ name: 'parent_step_key', type: 'varchar', length: 500, nullable: true })
  parentStepKey!: string | null;

  /** The review this run tested, when `source = 'review_test'`. */
  @Column({ name: 'review_id', type: 'uuid', nullable: true })
  reviewId!: string | null;

  /** Dry run (preview): this run fired no state-changing external call. */
  @Column({ name: 'dry_run', type: 'boolean', default: false })
  dryRun!: boolean;

  /** The run's last decider, kept for an older image and read only for a run no step credits. */
  @Column({ name: 'decided_by', type: 'uuid', nullable: true, insert: false, update: false })
  decidedBy!: string | null;

  /** When that last decision was made. */
  @Column({ name: 'decided_at', type: 'timestamptz', nullable: true, insert: false, update: false })
  decidedAt!: Date | null;

  /** Environment name at run time (null = Default) — a historical SNAPSHOT, never re-resolved. */
  @Column({ type: 'varchar', length: 100, nullable: true })
  environment!: string | null;

  @Column({ name: 'environment_id', type: 'uuid', nullable: true })
  environmentId!: string | null;

  /** The exact version this run executed — null for inline-plan/raw-IR runs or a deleted version. */
  @Column({ name: 'workflow_version_id', type: 'uuid', nullable: true })
  workflowVersionId!: string | null;

  /** The org the run executed in — its workflow's, else the caller's; kept when the workflow is deleted. */
  @Column({ name: 'org_id', type: 'uuid', nullable: true })
  orgId!: string | null;

  /** The `step_key` of the Reply step that answered whoever waits for the run, its output being the answer; null while none has. */
  @Column({ name: 'answered_by', type: 'varchar', length: 500, nullable: true, insert: false, update: false })
  answeredBy!: string | null;

  /** The run this one runs again, which may be deleted by now. */
  @Column({ name: 'again_of', type: 'varchar', length: 200, nullable: true })
  againOf!: string | null;

  /** The variables the run was given as it was admitted, by name; null for one that uses none. */
  @Column({ type: 'jsonb', nullable: true })
  vars!: Record<string, VariableValue> | null;

  /** What started the run, a called run's caller's; null for a trigger's, or a run from before migration 080. */
  @Column({ name: 'started_by_kind', type: 'varchar', length: 20, nullable: true })
  startedByKind!: MakerKind | null;

  /** That person's, key's or agent connection's id; the key or connection may be gone. */
  @Column({ name: 'started_by_id', type: 'uuid', nullable: true })
  startedById!: string | null;

  /** That key's or agent's name when it started the run, emptied when its person's account is deleted. */
  @Column({ name: 'started_by_name', type: 'varchar', length: 120, nullable: true })
  startedByName!: string | null;
}

/** One executed step (action/delay/waitForEvent); `step_key` is loop-iteration-unique. */
@Entity('runtime_run_steps')
@Unique('uq_runtime_run_steps_run_step', ['runId', 'stepKey'])
export class RuntimeRunStepEntity {
  @PrimaryColumn('uuid')
  id!: string;

  /** The scoped run id (runtime_runs.id). */
  @Column({ name: 'run_id', type: 'varchar', length: 200 })
  runId!: string;

  @Column({ name: 'step_key', type: 'varchar', length: 300 })
  stepKey!: string;

  @Column({ name: 'node_id', type: 'varchar', length: 200 })
  nodeId!: string;

  @Column({ type: 'varchar', length: 20 })
  kind!: RuntimeStepKind;

  @Column({ type: 'varchar', length: 20 })
  status!: RuntimeStepStatus;

  @Column({ type: 'json', nullable: true })
  output!: unknown;

  @Column({ type: 'text', nullable: true })
  error!: string | null;

  /** The pasted key it failed for, told to the key's owner only. */
  @Column({ name: 'refused_key', type: 'jsonb', nullable: true })
  refusedKey!: RefusedKeyMark | null;

  /** True pinning: this step replayed a pinned sample, so no side effect fired. */
  @Column({ type: 'boolean', default: false })
  pinned!: boolean;

  /** Its result is the one of the run this run goes on from: it didn't run here. */
  @Column({ name: 'taken_over', type: 'boolean', default: false })
  takenOver!: boolean;

  /** Continue-on-fail: this step errored but the run went on (with `status = 'error'`). */
  @Column({ type: 'boolean', default: false })
  continued!: boolean;

  /** Retry-on-fail: how many times the provider was called for this step. */
  @Column({ type: 'integer', default: 1 })
  attempts!: number;

  /** Non-fatal `{{ref}}`s that resolved to nothing at run time; null when none. */
  @Column({ type: 'json', nullable: true })
  warnings!: string[] | null;

  /** The topic this step is parked on — set only while it waits; a timer's is reserved (`isTimerWait`). */
  @Column({ name: 'waiting_topic', type: 'varchar', length: 200, nullable: true })
  waitingTopic!: string | null;

  /** When this step parked. */
  @Column({ name: 'waiting_since', type: 'timestamptz', nullable: true })
  waitingSince!: Date | null;

  /** When this step's wait times out — for a timer, when it wakes. */
  @Column({ name: 'waiting_timeout_at', type: 'timestamptz', nullable: true })
  waitingTimeoutAt!: Date | null;

  /** The DBOS topic this wait receives on when it isn't `waitingTopic` itself; null means the topic itself. */
  @Column({ name: 'delivery_topic', type: 'varchar', length: 500, nullable: true })
  deliveryTopic!: string | null;

  /** When a decision claimed this wait; it stays parked until the run takes it. */
  @Column({ name: 'claimed_at', type: 'timestamptz', nullable: true })
  claimedAt!: Date | null;

  /** Who made the claimed decision — credited on this step once the run takes it. */
  @Column({ name: 'claimed_by', type: 'uuid', nullable: true })
  claimedBy!: string | null;

  /** The claimed decision itself, kept so it can be sent again until the run takes it. */
  @Column({ name: 'claimed_payload', type: 'json', nullable: true })
  claimedPayload!: unknown;

  /** When this step's wait ended; a replay never parks it again. */
  @Column({ name: 'resumed_at', type: 'timestamptz', nullable: true })
  resumedAt!: Date | null;

  /** Who answered this wait — org-wide approvals mean it may differ from the run's `user_id`; null until the run takes an answer. */
  @Column({ name: 'decided_by', type: 'uuid', nullable: true })
  decidedBy!: string | null;

  /** When the answer this step took was made. */
  @Column({ name: 'decided_at', type: 'timestamptz', nullable: true })
  decidedAt!: Date | null;

  @Column({ name: 'started_at', type: 'timestamptz' })
  startedAt!: Date;

  @Column({ name: 'finished_at', type: 'timestamptz', nullable: true })
  finishedAt!: Date | null;
}
