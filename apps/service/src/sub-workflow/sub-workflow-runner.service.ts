import { createHash } from 'node:crypto';
import { getHeapStatistics } from 'node:v8';

import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { LRUCache } from 'lru-cache';
import type { DataSource, EntityManager } from 'typeorm';

import { DomainError } from '../common/domain-error';
import { errorMessage } from '../common/error-message';
import { isIdShape } from '../database/ids';
import { WorkflowEntity } from '../database/entities/workflow.entity';
import { WorkflowVersionEntity } from '../database/entities/workflow-version.entity';
import { isValueMissing } from '../environments/run-values';
import type { WorkflowIR } from '../ir/models';
import { OrgsService } from '../orgs/orgs.service';
import { RunsService } from '../runs/runs.service';
import { MAX_SUB_WORKFLOW_DEPTH } from '../runtime/base-plan-interpreter';
import { pausesForEvent } from '../runtime/event-wait';
import { stepOutputSize } from '../runtime/step-output-cap';
import { heldBytes, startHeldBytes } from '../runtime/stored-data';
import {
  calledLoopTooLarge,
  type SubWorkflowCall,
  type SubWorkflowContext,
  type SubWorkflowRunner,
} from '../runtime/sub-workflow-runner';
import type { DagPlan } from '../runtime/dag-plan';
import { RuntimeCompiler } from '../runtime/runtime-compiler';
import { answersWithRounds, extractChatReply } from '../runtime/terminal-output';
import { beforeSending, havingSent } from '../runtime/what-was-sent';
import { switchedOff } from '../runtime/workflow-switch';
import { contractOfDocument } from '../runtime/workflow-tool-contract';
import { WorkflowToolContractService } from '../workflows/workflow-tool-contract.service';
import { EnvPointersService } from '../workflows/env-pointers.service';

/** The part of the service's heap that called versions may take between their calls. */
const KEPT_HEAP_SHARE = 1 / 16;

/** A version as its calls run it. */
interface CalledVersion {
  ir: WorkflowIR;
  plan: DagPlan;
}

/** All a call takes to start its run. */
interface PreparedCall extends CalledVersion {
  wf: WorkflowEntity;
  runId: string;
  versionId: string;
  depth: number;
}

/**
 * The ONE way a workflow runs inside another — an AI agent picking it as a
 * tool and an authored `orchestr:call_workflow` step arrive here alike. It sits ABOVE the
 * interpreter, so it wires itself in through the RunsService setter — a constructor dependency
 * would be a module cycle.
 *
 * The locked design: the target's LIVE version for the CALLER's environment; callable only if it
 * DECLARES itself so; RUN-AS-CALLER, so its steps resolve connections through the parent's env
 * slots and never the target owner's; executed nested inside the parent's durable run, while
 * recording as a run in its own right; bounded by the run-time depth guard alongside the compiler's
 * author-time self-reference check; and the result is the called run's answer via
 * {@link extractChatReply}. Any failure is an honest {@link DomainError} the caller surfaces.
 */
@Injectable()
export class SubWorkflowRunnerService implements SubWorkflowRunner, OnModuleInit {
  private readonly logger = new Logger(SubWorkflowRunnerService.name);
  // By version id: what a version says never changes once it is saved, but for where its steps are drawn.
  private readonly versions = new LRUCache<string, CalledVersion, WorkflowEntity>({
    maxSize: Math.floor(getHeapStatistics().heap_size_limit * KEPT_HEAP_SHARE),
    sizeCalculation: ({ ir, plan }) => startHeldBytes({ plan }, false) + (heldBytes(ir) ?? 0),
    fetchMethod: (versionId, _stale, { context }) => this.loadVersion(versionId, context),
    // One dropped for others while it loads still answers those who wait for it.
    ignoreFetchAbort: true,
  });

  constructor(
    private readonly runs: RunsService,
    private readonly compiler: RuntimeCompiler,
    private readonly envPointers: EnvPointersService,
    private readonly toolContracts: WorkflowToolContractService,
    private readonly orgs: OrgsService,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  onModuleInit(): void {
    this.runs.bindSubWorkflowRunner(this);
    this.runs.bindWorkflowToolCatalog(this.toolContracts);
  }

  async run(call: SubWorkflowCall, ctx: SubWorkflowContext): Promise<unknown> {
    const { wf, runId, versionId, depth, ir, plan } = await beforeSending(() => this.prepared(call, ctx));

    // Audit trail for a side-effecting shared-slot feature: what ran, which version, and as whom.
    this.logger.log(
      `sub-workflow → "${wf.name}" (${wf.id}) v=${versionId} depth=${depth} ` +
        `as user=${ctx.externalUserId} env=${ctx.environment ?? 'default'}` +
        (ctx.budgetCharged ? '' : ` budget_left=${ctx.budget.remaining}`),
    );
    const started = this.runs.runSubWorkflowNested(plan, {
      externalUserId: ctx.externalUserId,
      runId,
      workflowId: wf.id,
      workflowVersionId: versionId,
      parentRunId: ctx.parentRunId,
      parentStepKey: ctx.callKey,
      // The caller's structured input IS the sub-workflow's firing event (`{{trigger.<field>}}`).
      initialScope: { trigger: call.input },
      environment: ctx.environment,
      environmentId: ctx.environmentId,
      orgId: ctx.orgId,
      dryRun: ctx.dryRun,
      subWorkflowDepth: depth,
      // The legacy engine's in-memory counter, shared by reference across the whole tree.
      subWorkflowBudget: ctx.budget,
      ownErrorLanePaths: ctx.ownErrorLanePaths,
      skippedStepsFirst: ctx.skippedStepsFirst,
      budgetCharged: ctx.budgetCharged,
      subWorkflowRoot: ctx.rootRunId,
      lineage: ctx.lineage,
      limits: ctx.limits,
      meter: ctx.meter,
      calledRunsData: ctx.calledRunsData,
      variables: { callers: ctx.variables, orgId: wf.orgId },
    });
    const { result, given } = await started.catch((err: unknown) => {
      // Refused before the run began; what a failed step of a run that did sent says nothing of the steps before that one.
      throw isValueMissing(err) ? havingSent(cannotRun(wf, err), 'nothing') : havingSent(err, undefined);
    });

    // The tool result is the run's answer, by the SAME rule the chat intake uses — never the whole
    // scope. The call is one step of its caller's, so it has a Reply step's answer only as the run ends.
    const answer = extractChatReply(ir, result, given);
    if (answersWithRounds(ir, result) && typeof stepOutputSize(answer, ctx.stepOutputMaxBytes) !== 'number') {
      throw calledLoopTooLarge();
    }
    return answer;
  }

  // What the call runs, or why it can't.
  private async prepared(call: SubWorkflowCall, ctx: SubWorkflowContext): Promise<PreparedCall> {
    // DEPTH guard: every hop increments regardless of which workflow, bounding a deep chain
    // AND an indirect cycle A→B→A. Resets per branch.
    const depth = ctx.depth + 1;
    if (depth > MAX_SUB_WORKFLOW_DEPTH) {
      throw new DomainError(
        `Workflows may call each other ${MAX_SUB_WORKFLOW_DEPTH} deep at most, and this call goes past that: the chain is too long, or it runs in a circle. Make it shorter.`,
      );
    }
    // The BREADTH guard is charged by the agent path before it gets here; the counter
    // rides along so every agent nested under this run shares one budget.
    const em = this.dataSource.manager;
    const wf = await this.resolveCallableWorkflow(em, call.workflowId, ctx);
    const runId = childRunId(ctx.parentRunId, ctx.callKey);
    // A call that had begun before the switch goes on when a crash repeats it.
    if (wf.switchedOffAt && !(await this.runs.holdsRun(ctx.externalUserId, runId))) {
      throw switchedOff(wf.name);
    }

    // Resolve the LIVE version for the CALLER's env + load its document.
    const versionId = await this.envPointers.resolveVersionIdForCaller(em, wf, ctx.environmentId);
    if (!versionId) {
      throw new DomainError(
        `Workflow "${wf.name}" has no live version in the "${ctx.environment ?? 'production'}" environment — promote it there first.`,
      );
    }
    const { ir, plan } = await this.versions.forceFetch(versionId, { context: wf });
    // Asked of a kept one again, as the workflow's name may be a part of what it declares.
    assertCallable(wf, ir);
    return { wf, runId, versionId, depth, ir, plan };
  }

  private async loadVersion(versionId: string, wf: WorkflowEntity): Promise<CalledVersion> {
    const version = await this.dataSource.manager.findOne(WorkflowVersionEntity, {
      where: { id: versionId },
    });
    const ir = version?.workflowIr as unknown as WorkflowIR | undefined;
    if (!ir) throw new DomainError(`Workflow "${wf.name}" has no version that can run.`);
    assertCallable(wf, ir);

    // Compile with the self-ref guard armed on the SUB-workflow's own id — the run-time
    // backstop for a self-reference already stored in a version document.
    let plan: DagPlan;
    try {
      plan = this.compiler.compileCalled(ir, wf.id);
    } catch (err) {
      throw cannotRun(wf, err);
    }

    // The call runs synchronously inside ONE durable step of the caller, so it can't park for a
    // human: a `wait_for_event` has no waiter to resume and would hang to timeout. Reject up front.
    if (pausesForEvent(plan)) {
      throw new DomainError(
        `Workflow "${wf.name}" can't be called from another workflow: it waits for a person at a "Wait for event" step, which the calling step can't do. Remove that step, or start the workflow another way.`,
      );
    }
    return { ir, plan };
  }

  /**
   * Load and authorize the target: a caller may only call a workflow in their OWN org or one they
   * OWN. Anything else must be indistinguishable from missing — no cross-org existence leak.
   */
  private async resolveCallableWorkflow(
    em: EntityManager,
    workflowId: string,
    ctx: SubWorkflowContext,
  ): Promise<WorkflowEntity> {
    const notFound = new DomainError(
      `Workflow "${workflowId}" was not found, or you don't have access to it.`,
    );
    const id = typeof workflowId === 'string' ? workflowId.trim() : '';
    if (!isIdShape(id)) throw notFound;
    const wf = await em.findOne(WorkflowEntity, { where: { id } });
    if (!wf) throw notFound;
    const callerOrg =
      ctx.orgId ?? (wf.orgId === null ? null : await this.personalOrgOf(em, ctx.externalUserId));
    const sameOrg = callerOrg !== null && wf.orgId === callerOrg;
    // The creator may call their own workflow only while it has no org; inside an org, the org decides.
    const owned = wf.orgId === null && wf.userId !== null && wf.userId === ctx.externalUserId;
    if (!sameOrg && !owned) throw notFound;
    return wf;
  }

  // A run started in no workspace acts in its runner's personal one, as a request naming none does (constitution row 22).
  private async personalOrgOf(em: EntityManager, userId: string): Promise<string | null> {
    return isIdShape(userId) ? ((await this.orgs.personalOrgOf(em, userId))?.id ?? null) : null;
  }
}

// Being callable is OPT-IN, and asserted against the document about to run rather than a separately-resolved one —
// the same requirement MCP `invoke` makes of an external caller.
function assertCallable(wf: WorkflowEntity, ir: WorkflowIR): void {
  if (contractOfDocument(ir, wf.name)) return;
  throw new DomainError(
    `Workflow "${wf.name}" can't be called from another workflow yet. ` +
      'Open it, set its trigger to "Called by another workflow", and give it a name and description.',
  );
}

function cannotRun(wf: WorkflowEntity, err: unknown): DomainError {
  return new DomainError(`Workflow "${wf.name}" can't run: ${errorMessage(err)}`);
}

/**
 * The child run's id: deterministic, so a crash-replay reuses the row AND re-issues the same step
 * idempotency keys (the SDK rail dedupes on them; Composio does not) — and bounded,
 * because chaining parent id onto call key would outgrow the column a few levels down. What the
 * chain WAS is recorded in `parent_run_id`/`parent_step_key`, not encoded in the id.
 */
function childRunId(parentRunId: string, callKey: string): string {
  const digest = createHash('sha256').update(`${parentRunId}\0${callKey}`).digest('hex');
  return `sub_${digest.slice(0, 32)}`;
}
