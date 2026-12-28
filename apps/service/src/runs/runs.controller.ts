import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  Allow,
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { Request } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { makerOf } from '../auth/made-by';
import { requirePrincipal, signedIn } from '../auth/principal';
import { isIdShape } from '../database/ids';
import type { RunSource } from '../database/entities/runtime-run.entity';
import type { WorkflowIR } from '../ir/models';
import { channelKey } from '../runtime/agent-step-bus';
import type { RunHandle, RunOutcome, RunPlan, RunResult } from '../runtime/run-plan';
import type { LoopRounds } from './loop-rounds';
import { dryRunFor, ONLY_THEIR_KEYS_RUNS, runAccessOf, type RunAccess } from './run-access';
import { PolicyService } from '../policy/policy.service';
import { RunsService, type IrRunOptions, type PlanSource, type StepOutput } from './runs.service';
import type { TeamRunTold } from './team-run-view';
import { OpenToTeamKeys, Scope } from '../auth/scope.decorator';
import { DomainError } from '../common/domain-error';

class CreateRunDto {
  /** The RunPlan to execute (validated structurally at runtime by the interpreter). */
  @IsObject()
  plan!: RunPlan;

  /** Optional idempotency/resume key, scoped to the caller; a UUID is generated when omitted. */
  @IsOptional()
  @IsString()
  run_id?: string;

  /** Dry run (preview): fire no state-changing external call. */
  @IsOptional()
  @IsBoolean()
  dry_run?: boolean;
}

/** Longest a caller may hold a request open on a run before it must take a handle and poll. */
const MAX_AWAIT_MS = 60_000;

/** The run-provenance fields the document-bearing entry points share. */
interface RunProvenance {
  run_id?: string;
  workflow_id?: string;
  trigger_payload?: Record<string, unknown>;
}

/** `POST /runs/async`: start durably without waiting — a raw RunPlan or a WorkflowIR, exactly one. */
class StartAsyncDto {
  @IsOptional()
  @IsObject()
  plan?: RunPlan;

  /** A WorkflowIR, compiled through the same seam `from-ir` uses. */
  @IsOptional()
  @IsObject()
  workflow_ir?: WorkflowIR;

  @IsOptional()
  @IsString()
  run_id?: string;

  /** Link this run to a workflow (runs panel history). Must exist in the caller's active org — 404 otherwise. */
  @IsOptional()
  @IsString()
  workflow_id?: string;

  /** The trigger event to run with — arrives in scope as `trigger` (trigger nodes compile away). */
  @IsOptional()
  @IsObject()
  trigger_payload?: Record<string, unknown>;

  /** Declared only so it can be REFUSED: a dry run is never durable. */
  @IsOptional()
  @IsBoolean()
  dry_run?: boolean;
}

// What the run page shows of a loop at a time, twice over.
const MOST_ROUNDS_ASKED = 100;

class LoopRoundsDto {
  /** The loop: a step key of the run up to the loop's own id. */
  @IsString()
  @MaxLength(300)
  loop!: string;

  /** The rounds to give a word for, by their place in the loop's list, the first being 0. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MOST_ROUNDS_ASKED)
  @IsInt({ each: true })
  @Min(0, { each: true })
  rounds?: number[];

  /** Text to look for in the word of every round. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  text?: string;
}

class SendEventDto {
  @IsString()
  topic!: string;

  /** The parked step to answer; without it, the oldest undecided wait on `topic` more than 2 s from timing out. */
  @IsOptional()
  @IsString()
  step_key?: string;

  /** Arbitrary event payload (e.g. an approval decision). */
  @Allow()
  payload?: unknown;
}

class RunFromIrDto {
  /** A WorkflowIR (from generation) — compiled to a RunPlan and run. */
  @IsObject()
  workflow_ir!: WorkflowIR;

  @IsOptional()
  @IsString()
  run_id?: string;

  /** Link this run to a workflow (runs panel history). Must exist in the caller's active org — 404 otherwise. */
  @IsOptional()
  @IsString()
  workflow_id?: string;

  /** The trigger event to run with — arrives in scope as `trigger` (trigger nodes compile away). */
  @IsOptional()
  @IsObject()
  trigger_payload?: Record<string, unknown>;

  /** TRUE PINNING: ephemeral `{ [nodeId]: output }` overrides — a pinned node replays instead of calling the provider. */
  @IsOptional()
  @IsObject()
  pins?: Record<string, unknown>;

  /** Dry run (preview): fire NO state-changing external call; recorded as a dry run. */
  @IsOptional()
  @IsBoolean()
  dry_run?: boolean;

  /** Bounded wait in ms: the full result when the run settles in time, else `{run_id, status:'running'}` to poll. Absent = wait for the run. */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_AWAIT_MS)
  await_ms?: number;
}
// SECURITY: `environment` is deliberately NOT caller-supplied — it would let a member run a
// hand-crafted IR on the org's prod connections. Env is threaded only from deployed-trigger dispatch.

/** One IR node to test in isolation, plus the observed upstream samples to seed. */
class TestStepDto {
  /** `{ id, node_type, name?, parameters? }` — the single step to run. */
  @IsObject()
  node!: { id: string; node_type: string; name?: string; parameters?: Record<string, unknown> };

  /** node id (or `trigger`) → previously observed output, seeded so `{{stepId.field}}` refs resolve. */
  @IsOptional()
  @IsObject()
  sample_scope?: Record<string, unknown>;
}

/** "Test this agent": run ONE agent node out of the full draft document (its tools are canvas edges). */
class TestAgentDto {
  /** The FULL draft document — the agent's tools are `port_type:'tool'` edges in it. */
  @IsObject()
  workflow_ir!: Record<string, unknown>;

  /** The agent node to run. */
  @IsString()
  node_id!: string;

  /** The task/user message for THIS test — overrides the node's input expression as a literal. */
  @IsOptional()
  @IsString()
  input?: string;

  /** node id (or `trigger`) → previously observed output, seeded so `{{…}}` refs in tool params resolve. */
  @IsOptional()
  @IsObject()
  sample_scope?: Record<string, unknown>;

  /** With `session_id`, the streaming rendezvous: the client must subscribe to the SSE channel BEFORE posting this. */
  @IsOptional()
  @IsString()
  workflow_id?: string;

  @IsOptional()
  @IsString()
  session_id?: string;
}

/** Pseudo-env a "Test this agent" stream rendezvouses under — must stay in lockstep with the client's `testAgentStep` helper. */
const AGENT_TEST_ENV = 'draft';

/** What a run says beside its status to a key or agent of a team workspace not shown it whole: its answer goes by the name the call's does. */
function toldFields(told: TeamRunTold | undefined): Record<string, unknown> {
  if (!told) return {};
  const { answer, ...rest } = told;
  return answer === undefined ? rest : { ...rest, output: answer };
}

/** Exactly one of `plan` / `workflow_ir` — a body carrying both, or neither, is a caller bug rather than a guess. */
function asyncRunSource(body: StartAsyncDto): PlanSource {
  if (body.plan && body.workflow_ir) {
    throw new DomainError('Send either `plan` or `workflow_ir`, not both.', 400);
  }
  if (body.workflow_ir) return { ir: body.workflow_ir };
  if (body.plan) return { plan: body.plan };
  throw new DomainError('An asynchronous run needs a `plan` or a `workflow_ir`.', 400);
}

/** The engine's HTTP surface: sync runs, the async durable trio, and the `waiting` approvals inbox. */
@Controller('api/runs')
@UseGuards(AuthGuard)
export class RunsController {
  constructor(
    private readonly runs: RunsService,
    private readonly policy: PolicyService,
  ) {}

  private access(req: Request): Promise<RunAccess> {
    return runAccessOf(requirePrincipal(req), this.policy);
  }

  /** The run id a caller may set; never an API key's, since a replayed id reuses or overwrites that id's history row, so a key could rewrite its own audit trail. */
  private requestedRunId(req: Request, runId: string | undefined): string | undefined {
    if (runId === undefined) return undefined;
    if (requirePrincipal(req).kind !== 'api_key') return runId;
    throw new DomainError(
      'run_id is chosen by the server for API-key callers — read it off the response, and use an Idempotency-Key header if you need retry safety.',
      400,
      { code: 'run_id_not_accepted' },
    );
  }

  /** The provenance a document-bearing entry point threads onto its run. */
  private runOptions(req: Request, body: RunProvenance, source: RunSource): IrRunOptions {
    const principal = requirePrincipal(req);
    return {
      externalUserId: principal.user.id,
      runId: this.requestedRunId(req, body.run_id),
      workflowId: body.workflow_id ?? null,
      activeOrgId: principal.activeOrgId,
      source,
      initialScope: body.trigger_payload ? { trigger: body.trigger_payload } : undefined,
      authored: true,
      startedBy: makerOf(principal),
    };
  }

  /** Run a plan synchronously and return the result (best for short plans). */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Scope('run:execute')
  @Post()
  run(@Req() req: Request, @Body() body: CreateRunDto): Promise<RunResult> {
    const principal = requirePrincipal(req);
    return this.runs.run(body.plan, {
      externalUserId: principal.user.id,
      orgId: principal.activeOrgId,
      runId: this.requestedRunId(req, body.run_id),
      source: 'api',
      dryRun: dryRunFor(principal, body.dry_run),
      authored: true,
      startedBy: makerOf(principal),
    });
  }

  /**
   * Compile a WorkflowIR (generation output) to a plan and run it. With `await_ms` the wait is
   * BOUNDED: a run that outlives it answers `{run_id, status:'running'}` and is polled via `GET :runId`.
   */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Scope('run:execute')
  @Post('from-ir')
  runFromIr(@Req() req: Request, @Body() body: RunFromIrDto): Promise<RunOutcome> {
    const opts: IrRunOptions = {
      ...this.runOptions(req, body, 'manual'),
      pins: body.pins,
      dryRun: dryRunFor(requirePrincipal(req), body.dry_run),
    };
    return body.await_ms === undefined
      ? this.runs.runFromIr(body.workflow_ir, opts)
      : this.runs.runFromIrBounded(body.workflow_ir, { ...opts, awaitMs: body.await_ms });
  }

  /** Test ONE step in isolation — transient, not recorded in run history. */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Scope('run:execute')
  @Post('test-step')
  testStep(@Req() req: Request, @Body() body: TestStepDto): Promise<RunResult> {
    const principal = requirePrincipal(req);
    return this.runs.testStep(body.node, body.sample_scope ?? {}, {
      externalUserId: principal.user.id,
      activeOrgId: principal.activeOrgId,
      signedIn: signedIn(principal),
    });
  }

  /** Test ONE agent node with its real tools — transient, streams live steps. */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Scope('run:execute')
  @Post('test-agent')
  testAgent(@Req() req: Request, @Body() body: TestAgentDto): Promise<RunResult> {
    const chatChannelKey =
      body.workflow_id && body.session_id
        ? channelKey(body.workflow_id, AGENT_TEST_ENV, body.session_id)
        : null;
    const principal = requirePrincipal(req);
    return this.runs.testAgent(body.workflow_ir as unknown as WorkflowIR, body.node_id, {
      externalUserId: principal.user.id,
      activeOrgId: principal.activeOrgId,
      signedIn: signedIn(principal),
      workflowId: body.workflow_id,
      input: body.input,
      sampleScope: body.sample_scope ?? {},
      chatChannelKey,
    });
  }

  /** Start a plan or a WorkflowIR asynchronously (long-running / human-in-the-loop). Requires DBOS. */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Scope('run:execute')
  @Post('async')
  async startAsync(@Req() req: Request, @Body() body: StartAsyncDto): Promise<RunHandle> {
    if (body.dry_run) {
      throw new DomainError(
        'A dry run is never durable — preview with POST /api/runs/from-ir and `dry_run`.',
        400,
      );
    }
    const source = asyncRunSource(body);
    const { runId } = await this.runs.startRun(
      source,
      this.runOptions(req, body, 'ir' in source ? 'manual' : 'api'),
    );
    return { run_id: runId, status: 'running' };
  }

  /** The runs the caller sees, newest first; `?workflow_id=`, `?started_by=me` and `?run=<id or run_id>` filter. */
  // The run page asks every 3 seconds, in each tab it is open in.
  @Throttle({ default: { limit: 240, ttl: 60_000 } })
  @Scope('workflow:read')
  @OpenToTeamKeys()
  @Get()
  async listRuns(
    @Req() req: Request,
    @Query('limit') limit?: string,
    @Query('workflow_id') workflowId?: string,
    @Query('started_by') startedBy?: string,
    @Query('run') run?: string,
  ): Promise<Record<string, unknown>> {
    if (startedBy && startedBy !== 'me') {
      throw new HttpException({ detail: "started_by must be 'me'" }, 400);
    }
    const parsed = limit !== undefined && limit !== '' ? Number(limit) : 50;
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new HttpException({ detail: 'limit must be a positive integer' }, 400);
    }
    const access = await this.access(req);
    return {
      runs: await this.runs.listRuns(access, {
        limit: parsed,
        workflowId: this.parsedWorkflowId(workflowId),
        startedByCaller: startedBy === 'me',
        run,
      }),
      ...(access.teamKey ? { note: `${ONLY_THEIR_KEYS_RUNS}.` } : {}),
    };
  }

  /** Sample data for the editor's picker: the caller's latest completed run. Must stay declared before `:runId` so the literal path wins. */
  @Scope('workflow:read')
  @Get('samples')
  async samples(
    @Req() req: Request,
    @Query('workflow_id') workflowId?: string,
  ): Promise<Record<string, unknown>> {
    const parsed = this.parsedWorkflowId(workflowId);
    if (!parsed) throw new HttpException({ detail: 'workflow_id is required' }, 400);
    return { sample: await this.runs.sampleFor(await this.access(req), parsed) };
  }

  /** The approvals inbox: one entry per parked `waitForEvent` step. Must stay declared before `:runId` so the literal path wins. */
  @Scope('workflow:read')
  @Get('waiting')
  async listWaiting(
    @Req() req: Request,
    @Query('workflow_id') workflowId?: string,
  ): Promise<Record<string, unknown>> {
    return {
      runs: await this.runs.listWaitingRuns(await this.access(req), this.parsedWorkflowId(workflowId)),
    };
  }

  /** A run's status + step log (works for durable AND direct runs); `?step_outputs=false` leaves out everything a step returned. */
  // The run page asks every 3 seconds, in each tab it is open in.
  @Throttle({ default: { limit: 240, ttl: 60_000 } })
  @Scope('workflow:read')
  @OpenToTeamKeys()
  @Get(':runId')
  async getRun(
    @Req() req: Request,
    @Param('runId') runId: string,
    @Query('step_outputs') stepOutputs?: string,
  ): Promise<Record<string, unknown>> {
    if (stepOutputs && stepOutputs !== 'true' && stepOutputs !== 'false') {
      throw new HttpException({ detail: "step_outputs must be 'true' or 'false'" }, 400);
    }
    const s = await this.runs.getRun(runId, await this.access(req), {
      includeStepOutputs: stepOutputs !== 'false',
    });
    return {
      run_id: s.runId,
      workflow_id: s.workflow_id,
      workflow_name: s.workflow_name,
      // Which env + exact version this run executed; the env name is a historical
      // snapshot ("Default" when null), the id links the live row (null once deleted).
      workflow_version_id: s.workflow_version_id,
      environment: s.environment,
      environment_id: s.environment_id,
      variables: s.variables,
      status: s.status,
      source: s.source,
      dry_run: s.dry_run,
      outputs: s.outputs,
      error: s.error,
      steps: s.steps ?? [],
      loop_names: s.loop_names,
      loops_ended: s.loops_ended,
      started_at: s.started_at ?? null,
      finished_at: s.finished_at ?? null,
      duration_ms: s.duration_ms,
      decided_by: s.decided_by,
      decided_at: s.decided_at,
      unattributed_decision: s.unattributed_decision,
      waiting: s.waiting,
      // Both ends of a sub-workflow call — a nested run is recorded under the workflow
      // that ran it, so these are the only path between the two.
      again_of: s.again_of,
      run_again: s.run_again,
      called_by: s.called_by,
      calls: s.calls,
      ...toldFields(s.told),
    };
  }

  /** What one step of a run returned; `?step_key=` is the step's own in the run. */
  @Scope('workflow:read')
  @OpenToTeamKeys()
  @Get(':runId/step-output')
  async stepOutput(
    @Req() req: Request,
    @Param('runId') runId: string,
    @Query('step_key') stepKey?: string,
  ): Promise<StepOutput> {
    if (typeof stepKey !== 'string' || !stepKey) {
      throw new HttpException({ detail: 'step_key is required' }, 400);
    }
    const returned = await this.runs.stepOutput(runId, stepKey, await this.access(req));
    if (!returned) throw new HttpException({ detail: 'This run, or this step of it, is gone.' }, 404);
    return returned;
  }

  /** How many rounds a loop of a run has, and a word for what each round asked about worked on. Reads only: a POST, as text people look for belongs in no address. */
  @Throttle({ default: { limit: 240, ttl: 60_000 } })
  @HttpCode(200)
  @Scope('workflow:read')
  @OpenToTeamKeys()
  @Post(':runId/loop-rounds')
  async loopRounds(
    @Req() req: Request,
    @Param('runId') runId: string,
    @Body() { loop, rounds, text }: LoopRoundsDto,
  ): Promise<LoopRounds> {
    const asked = { of: rounds ?? [], text };
    const told = await this.runs.loopRounds(runId, loop, asked, await this.access(req));
    if (!told) throw new HttpException({ detail: 'This run, or this loop of it, is gone.' }, 404);
    return told;
  }

  /** Resume a run parked on a `waitForEvent` node (deliver an approval decision). */
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @HttpCode(200)
  @Scope('run:execute')
  @Post(':runId/events')
  async sendEvent(
    @Req() req: Request,
    @Param('runId') runId: string,
    @Body() body: SendEventDto,
  ): Promise<{ status: string; step_key: string | null }> {
    const decided = await this.runs.sendEvent(
      runId,
      body.topic,
      body.payload,
      await this.access(req),
      body.step_key,
    );
    return { status: 'sent', step_key: decided };
  }

  /** Cancel a run at its next step boundary, on either rail, for whoever may edit where it ran. Idempotent when already terminal. */
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @HttpCode(200)
  @Scope('run:execute')
  @Post(':runId/cancel')
  async cancel(@Req() req: Request, @Param('runId') runId: string): Promise<{ status: string }> {
    const principal = requirePrincipal(req);
    const result = await this.runs.cancelRun(runId, await this.access(req), (ranIn) =>
      this.policy.can(principal, 'write', ranIn),
    );
    return { status: result.status };
  }

  /** `?workflow_id=` must be a uuid when present — garbage is a caller bug, not an empty list. */
  private parsedWorkflowId(workflowId?: string): string | undefined {
    if (workflowId === undefined || workflowId === '') return undefined;
    if (!isIdShape(workflowId)) {
      throw new HttpException({ detail: 'workflow_id must be a UUID' }, 400);
    }
    return workflowId;
  }
}
