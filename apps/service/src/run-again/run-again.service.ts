import { randomUUID } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { makerOf } from '../auth/made-by';
import type { Principal } from '../auth/principal';
import { shapeKnownError } from '../common/all-exceptions.filter';
import { DomainError } from '../common/domain-error';
import { errorMessage } from '../common/error-message';
import { appName } from '../connections/app-name';
import { deepEqual, type WorkflowIR } from '../ir/models';
import type { EnvConfig } from '../config/env.config';
import type { EnvironmentEntity } from '../database/entities/environment.entity';
import { type RuntimeRunEntity, RuntimeRunStepEntity } from '../database/entities/runtime-run.entity';
import type { WorkflowEntity } from '../database/entities/workflow.entity';
import { WorkflowVersionEntity } from '../database/entities/workflow-version.entity';
import { isUniqueViolationOf } from '../database/pg-errors';
import { rawQuery } from '../database/raw-query';
import { DbosRuntime } from '../dbos/dbos-runtime';
import { type WalkedRun, walkRun } from '../dbos/run-walk';
import { EnvironmentsService } from '../environments/environments.service';
import { isValueMissing, type PlacedValues, valuesAt, valuesGiven } from '../environments/run-values';
import { PolicyService } from '../policy/policy.service';
import { runAccessOf } from '../runs/run-access';
import { failedNodeIdOf } from '../runs/run-failure';
import { RunsService, variablesChanged } from '../runs/runs.service';
import type { DagPlan } from '../runtime/dag-plan';
import { planRefusal } from '../runtime/plan-size';
import {
  AGAIN_OF_INDEX,
  forgetAgain,
  keptStartOf,
  runAgainOf,
  RunRecorderService,
  type StartData,
  stepNameIn,
} from '../runtime/run-recorder.service';
import { callsAnother, heldVariables, withoutVariables } from '../runtime/run-names';
import { RuntimeCompiler } from '../runtime/runtime-compiler';
import type { TakenOver } from '../runtime/taken-over';
import type { VariableValue } from '../runtime/variable-rules';
import { isSwitchedOff } from '../runtime/workflow-switch';
import { EnvPointersService } from '../workflows/env-pointers.service';
import { WorkflowAccessService } from '../workflows/workflow-access.service';
import { goOn, goOnWith, type GoingOn, type InTheWay, startAlike } from './going-on';
import {
  type AgainOffer,
  type AgainRefusal,
  type AgainVersion,
  refused,
  type WhatHappened,
  whatHappened,
} from './offer';

/** What a person chose: the version as the offer named it, and where the run starts. */
export interface AgainChoice {
  versionId: string | null;
  from: 'failure' | 'beginning';
  /** The variables the offer said have other values now. */
  variables: string[];
}

/** The code of a refusal to run a run again that was run again already; `run_id` in its details is the newer run. */
export const RUN_AGAIN_ALREADY = 'run_again_already';

/** The code of a failure nobody foresaw after which it is certain that no run was started. */
const RUN_AGAIN_NOT_STARTED = 'run_again_not_started';

/** One version the run can be run again with, and all it takes to start it. */
interface Candidate {
  versionId: string | null;
  number: number | null;
  live: boolean;
  plan: DagPlan;
  on: GoingOn | InTheWay | null;
  variables: string[];
  /** The values its variables have now, as it was judged with. */
  values: Record<string, VariableValue>;
  cannotStart: string | null;
}

/** A failed run as it was read, whole. */
interface ReadRun {
  row: RuntimeRunEntity;
  start: StartData;
  /** What it did; null for one that never began. */
  walked: WalkedRun | null;
  plan: DagPlan | null;
  env: EnvironmentEntity | null;
  candidates: Candidate[];
  nameOf: (id: string) => string;
}

class NotAgain extends Error {
  constructor(
    readonly refusal: AgainRefusal,
    readonly atWork: string[] = [],
  ) {
    super(refusal);
  }
}

const isInTheWay = (on: GoingOn | InTheWay): on is InTheWay => 'why' in on;

const REFUSED: Record<AgainRefusal, { message: string; status: number }> = {
  not_failed: { message: 'Only a run that failed can be run again.', status: 409 },
  again: { message: 'This run was run again already.', status: 409 },
  switched_off: { message: 'This workflow is switched off. Switch it on to run this again.', status: 409 },
  at_work: {
    message: 'One step is still working. Once it is done, you can run this again.',
    status: 409,
  },
  called: { message: 'Another workflow called this run: run that one again.', status: 409 },
  test: { message: "A test can't be run again from here: start it anew.", status: 409 },
  no_right: { message: 'Running a run again takes the right to edit its workflow.', status: 403 },
  no_workflow: { message: 'The workflow of this run was deleted.', status: 409 },
  no_promote: {
    message: 'Running this again takes the right to promote to its environment.',
    status: 403,
  },
  personal: {
    message: 'Only the person who started this run can run it again: it uses their own accounts.',
    status: 403,
  },
  environment_deleted: {
    message:
      "This run can't be run again: its environment was deleted. Promote the workflow to another one and start it there.",
    status: 409,
  },
  never_began: {
    message: 'This run never began. Run the earlier one again.',
    status: 409,
  },
  no_data: {
    message:
      "This run can't be run again: its data isn't stored. To repeat all of it, start it the way it started before.",
    status: 409,
  },
  cannot_tell: {
    message:
      "This run can't be run again: it isn't certain which steps are done. Check the apps it uses before you start it anew.",
    status: 409,
  },
};

function toAnswer(refusal: AgainRefusal): DomainError {
  const { message, status } = REFUSED[refusal];
  return new DomainError(message, status, { code: `run_again_${refusal}` });
}

/** Runs a failed run again as a new run: from where it stopped, with what it did taken over, or from the beginning. */
@Injectable()
export class RunAgainService {
  private readonly logger = new Logger(RunAgainService.name);
  // A run's whole record is read into memory, so one at a time.
  private reading: Promise<unknown> = Promise.resolve();
  // The failed runs a new run is being started for just now, one entry a press.
  private readonly beingStarted: string[] = [];

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly runs: RunsService,
    private readonly dbos: DbosRuntime,
    private readonly recorder: RunRecorderService,
    private readonly compiler: RuntimeCompiler,
    private readonly envPointers: EnvPointersService,
    private readonly environments: EnvironmentsService,
    private readonly policy: PolicyService,
    private readonly access: WorkflowAccessService,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
  ) {}

  /** What running the run `runRef` again would do, for the person to decide on, or why it can't be. */
  offer(runRef: string, principal: Principal): Promise<AgainOffer> {
    return this.oneAtATime(async () => {
      try {
        const read = await this.read(runRef, principal);
        return {
          refusal: null,
          at_work: [],
          ...(await this.told(read)),
          other_account: await this.otherAccountsSince(read.row.id),
          versions: read.candidates.map((c) => versionOf(c, read)),
        };
      } catch (err) {
        if (err instanceof NotAgain) return refused(err.refusal, err.atWork);
        throw err;
      }
    });
  }

  /** Runs it again as a new run, whose id this answers; one that was run again already answers 409 with that run's id. */
  async start(runRef: string, principal: Principal, choice: AgainChoice): Promise<{ run_id: string }> {
    const { read, candidate, takenOver } = await this.oneAtATime(() =>
      this.chosen(runRef, principal, choice),
    ).catch(async (err: unknown) => {
      throw await this.toTell(err, runRef, principal);
    });
    const { row, env, start } = read;
    const runId = randomUUID();
    try {
      await this.starting(
        row.id,
        this.runs.admit(candidate.plan, {
          externalUserId: row.userId,
          runId,
          initialScope: start.scope,
          pins: start.pins,
          workflowId: row.workflowId,
          workflowVersionId: candidate.versionId,
          source: row.source ?? undefined,
          environment: env?.name ?? row.environment,
          environmentId: env?.id ?? null,
          orgId: row.orgId,
          startedBy: makerOf(principal),
          againOf: row.id,
          takenOver,
          variablesSeen: candidate.values,
        }),
      );
    } catch (err) {
      if (isUniqueViolationOf(err, AGAIN_OF_INDEX)) throw await this.already(row.id);
      if (isSwitchedOff(err)) throw toAnswer('switched_off');
      throw await this.toTell(err, runRef, principal);
    }
    return { run_id: runId };
  }

  private async starting(scoped: string, admitted: Promise<unknown>): Promise<void> {
    this.beingStarted.push(scoped);
    try {
      await admitted;
    } finally {
      this.beingStarted.splice(this.beingStarted.indexOf(scoped), 1);
    }
  }

  /** What whoever pressed is told of `err`: that nothing was started only once a look has found it so, as an earlier press may have started a run whose answer was lost. */
  private async toTell(err: unknown, runRef: string, principal: Principal): Promise<unknown> {
    if (shapeKnownError(err) || (await this.mayHaveStarted(runRef, principal))) return err;
    this.logger.error(`run ${runRef} was not run again: ${errorMessage(err)}`);
    return new DomainError("Couldn't run it again. Nothing was started.", 500, {
      code: RUN_AGAIN_NOT_STARTED,
    });
  }

  // A run refused as it started no longer counts as one that runs it again; any other does, and may go on.
  private async mayHaveStarted(runRef: string, principal: Principal): Promise<boolean> {
    try {
      const row = await this.runs.actionable(runRef, await runAccessOf(principal, this.policy));
      if (!row || this.beingStarted.includes(row.id)) return true;
      return (await runAgainOf(this.dataSource.manager, row.id)) !== null;
    } catch {
      return true;
    }
  }

  private async chosen(
    runRef: string,
    principal: Principal,
    { versionId, from, variables }: AgainChoice,
  ): Promise<{ read: ReadRun; candidate: Candidate; takenOver?: TakenOver }> {
    let read: ReadRun;
    try {
      read = await this.read(runRef, principal, true);
    } catch (err) {
      if (!(err instanceof NotAgain)) throw err;
      throw toAnswer(err.refusal);
    }
    const candidate = read.candidates.find((found) => found.versionId === versionId);
    if (!candidate) {
      throw new DomainError('Another version is live now. Look again before you run it.', 409, {
        code: 'run_again_version_changed',
      });
    }
    if (candidate.cannotStart !== null) {
      throw new DomainError(candidate.cannotStart, 409, { code: 'run_again_cannot_start' });
    }
    if (!deepEqual(candidate.variables.toSorted(), variables.toSorted())) throw variablesChanged();
    if (from === 'beginning') return { read, candidate };
    const { on } = candidate;
    if (!on || isInTheWay(on)) {
      throw new DomainError("This version can't go on from where the run stopped.", 409, {
        code: 'run_again_cannot_go_on',
      });
    }
    return { read, candidate, takenOver: on.takenOver };
  }

  private oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.reading.then(work);
    this.reading = mine.catch(() => undefined);
    return mine;
  }

  private async already(scoped: string): Promise<DomainError> {
    const newer = await runAgainOf(this.dataSource.manager, scoped);
    const { message, status } = REFUSED.again;
    return new DomainError(message, status, { code: RUN_AGAIN_ALREADY, run_id: newer?.run_id ?? null });
  }

  /** `toStart`: a newer run of it that never began is let go of. */
  private async read(runRef: string, principal: Principal, toStart = false): Promise<ReadRun> {
    const em = this.dataSource.manager;
    const row = await this.runs.actionable(runRef, await runAccessOf(principal, this.policy));
    if (!row) throw new DomainError(`Run ${runRef} not found`, 404);
    const wf = await this.assertMay(row, principal);
    const newer = await runAgainOf(em, row.id);
    if (newer) {
      const neverBegan = await this.runs.neverBegan(newer);
      if (!neverBegan && toStart) throw await this.already(row.id);
      if (!neverBegan) throw new NotAgain('again');
    }
    if (wf.switchedOffAt !== null) throw new NotAgain('switched_off');
    // What it sends may work yet, and its record doesn't have it.
    const atWork = await this.recorder.stillAtWork(row.id);
    if (atWork.length > 0) {
      const nameOf = (id: string): string => stepNameIn(row.plan?.step_names, id) ?? id;
      throw new NotAgain('at_work', atWork.map(nameOf));
    }
    if (newer && toStart) await forgetAgain(em, newer.id);
    const env = await this.environmentOf(row);
    return this.readRecord(row, wf, env, principal);
  }

  // What needs no reading of its record.
  private async assertMay(row: RuntimeRunEntity, principal: Principal): Promise<WorkflowEntity> {
    if (row.status !== 'error' && row.status !== 'cancelled') throw new NotAgain('not_failed');
    if (row.dryRun || row.reviewId) throw new NotAgain('test');
    // One that ran another again has its button, once it did something itself.
    if (row.status === 'cancelled' && !(await this.carriesOn(row))) {
      const failed = await this.dataSource.manager.find(RuntimeRunStepEntity, {
        select: { nodeId: true, status: true, continued: true, error: true },
        where: { runId: row.id, status: 'error', continued: false },
      });
      const steps = failed.map(({ nodeId, status, continued, error }) => ({
        node_id: nodeId,
        status,
        continued,
        error,
      }));
      if (failedNodeIdOf(steps) === null) throw new NotAgain('not_failed');
    }
    const wf = await this.editable(row.workflowId, principal);
    if (row.parentRunId) throw new NotAgain('called');
    if (row.environment === null && row.userId !== principal.user.id) throw new NotAgain('personal');
    return wf;
  }

  private async carriesOn({ againOf }: RuntimeRunEntity): Promise<boolean> {
    return againOf !== null && (await runAgainOf(this.dataSource.manager, againOf))?.idle === false;
  }

  private async editable(workflowId: string | null, principal: Principal): Promise<WorkflowEntity> {
    if (workflowId === null) throw new NotAgain('no_workflow');
    try {
      return await this.access.require(principal, workflowId, 'write');
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      throw err.status === 403 ? new NotAgain('no_right') : new NotAgain('no_workflow');
    }
  }

  private async environmentOf(row: RuntimeRunEntity): Promise<EnvironmentEntity | null> {
    if (row.environment === null || row.orgId === null) return null;
    if (row.environmentId === null) throw new NotAgain('environment_deleted');
    return this.environments.byIdForOrg(this.dataSource.manager, row.orgId, row.environmentId);
  }

  private async readRecord(
    row: RuntimeRunEntity,
    wf: WorkflowEntity,
    env: EnvironmentEntity | null,
    principal: Principal,
  ): Promise<ReadRun> {
    const em = this.dataSource.manager;
    const kept = await keptStartOf(em, row.id);
    if (kept && 'again_of' in kept) throw new NotAgain('never_began');
    const record = kept ? null : await this.dbos.recordOf(row.id);
    if (!kept && !record) throw new NotAgain((await this.tookNoStep(row)) ? 'never_began' : 'no_data');
    const start = kept ?? {
      scope: withoutVariables(record!.args.initialScope ?? {}),
      ...(record!.args.pins ? { pins: record!.args.pins } : {}),
    };
    let walked: WalkedRun | null = null;
    if (record) {
      walked = await walkRun(record, this.config.get('env', { infer: true }).stepOutputMaxBytes);
      if (!walked || !(await this.agrees(row.id, walked))) throw new NotAgain('cannot_tell');
    }

    const before = await this.versionRow(row.workflowVersionId, wf);
    const names = row.plan?.step_names;
    const plan = record?.args.plan ?? null;
    const candidates: Candidate[] = [];
    let nameOf = (id: string): string =>
      stepNameIn(names, id) ?? nameIn(before?.ir, id) ?? walked?.taken?.names?.[id] ?? id;
    const judged = {
      row,
      wf,
      env,
      plan,
      before,
      walked,
      vars: heldVariables(record?.args.initialScope ?? {}),
      calledVars: await this.recorder.variablesOfCalls([...(walked?.taken?.runs ?? []), row.id]),
    };
    const live = await this.liveVersion(wf, env, row);
    if (live && live.row.id !== before?.row.id && before && !start.pins && startAlike(before.ir, live.ir)) {
      const then = nameOf;
      nameOf = (id) => nameIn(live.ir, id) ?? then(id);
      candidates.push(await this.candidate(judged, live, true, nameOf));
    }
    const beforeIsLive = live !== null && live.row.id === before?.row.id;
    const mayPick =
      beforeIsLive ||
      env === null ||
      (await this.envPointers.promoteRightMissing(em, wf.orgId, principal)) === null;
    if (mayPick && (plan || before))
      candidates.push(await this.candidate(judged, before, beforeIsLive, nameOf));
    if (candidates.length === 0) throw new NotAgain(before || plan ? 'no_promote' : 'no_data');
    return { row, start, walked, plan, env, candidates, nameOf };
  }

  // One the service went down with before it began has no record, and what it was to start with is the earlier run's.
  private async tookNoStep({ id, againOf }: RuntimeRunEntity): Promise<boolean> {
    if (againOf === null) return false;
    return !(await this.dataSource.manager.exists(RuntimeRunStepEntity, { where: { runId: id } }));
  }

  private async candidate(
    {
      row,
      wf,
      env,
      plan,
      before,
      walked,
      vars,
      calledVars,
    }: {
      row: RuntimeRunEntity;
      wf: WorkflowEntity;
      env: EnvironmentEntity | null;
      plan: DagPlan | null;
      before: LoadedVersion | null;
      walked: WalkedRun | null;
      vars: Record<string, VariableValue>;
      /** What the workflows it called may have read. */
      calledVars: Record<string, VariableValue>;
    },
    version: LoadedVersion | null,
    live: boolean,
    nameOf: (id: string) => string,
  ): Promise<Candidate> {
    const asBefore = version?.row.id === before?.row.id;
    const place = {
      orgId: row.orgId,
      environment: env?.name ?? row.environment,
      environmentId: env?.id ?? null,
    };
    let started: DagPlan;
    let cannotStart: string | null = null;
    let values: Candidate['values'] = {};
    const variables = new Set<string>();
    try {
      started = asBefore && plan ? plan : this.compiler.compile(version!.ir, wf.id);
      cannotStart = planRefusal(started)?.message ?? null;
      const hadByCalls = callsAnother(started) ? Object.entries(calledVars) : [];
      const uses = Boolean(started.vars) || started.allVars === true || hadByCalls.length > 0;
      const today: PlacedValues = uses ? await valuesAt(this.dataSource.manager, place) : new Map();
      values = valuesGiven(started, place, today);
      if (walked) {
        for (const name of Object.keys(values)) if (!deepEqual(values[name], vars[name])) variables.add(name);
        for (const [name, had] of hadByCalls) {
          if (!deepEqual(today.get(name) ?? null, had)) variables.add(name);
        }
      }
    } catch (err) {
      if (!(err instanceof DomainError) && !(err instanceof Error)) throw err;
      return {
        ...{ versionId: version?.row.id ?? null, number: version?.row.versionNumber ?? null, live },
        ...{ plan: started! ?? { id: wf.name, nodes: [] }, on: null, variables: [], values: {} },
        cannotStart: isValueMissing(err) ? upperFirst(errorMessage(err)) : errorMessage(err),
      };
    }
    let on: Candidate['on'] = null;
    if (walked && plan) {
      const run = { runId: row.id, walked, newValues: variables, nameOf };
      on =
        started === plan
          ? goOnWith(plan, plan, run)
          : goOn({ ir: before!.ir, plan }, { ir: version!.ir, plan: started }, run);
    }
    return {
      ...{
        versionId: version?.row.id ?? null,
        number: version?.row.versionNumber ?? null,
        live,
        plan: started,
      },
      ...{
        on,
        variables: [...variables],
        values,
        cannotStart,
      },
    };
  }

  private async liveVersion(
    wf: WorkflowEntity,
    env: EnvironmentEntity | null,
    { environment, workflowVersionId }: RuntimeRunEntity,
  ): Promise<LoadedVersion | null> {
    // A person's run of a draft is of no version.
    if (!workflowVersionId) return null;
    const em = this.dataSource.manager;
    const id = env
      ? await this.envPointers.resolveVersionIdForEnv(em, wf, env)
      : await this.envPointers.resolveVersionId(em, wf, environment);
    return this.versionRow(id, wf);
  }

  private async versionRow(id: string | null, wf: WorkflowEntity): Promise<LoadedVersion | null> {
    if (!id) return null;
    const row = await this.dataSource.manager.findOne(WorkflowVersionEntity, {
      where: { id, workflowId: wf.id },
    });
    return row?.workflowIr ? { row, ir: row.workflowIr as unknown as WorkflowIR } : null;
  }

  // Whether every step the run page shows as done is done by the record too; a step without a row or a record never began.
  private async agrees(scoped: string, walked: WalkedRun): Promise<boolean> {
    const rows = await rawQuery<{ step_key: string; kind: string; over: boolean }>(
      this.dataSource.manager,
      `SELECT step_key, kind, status = 'completed' OR continued AS over FROM runtime_run_steps WHERE run_id = $1`,
      [scoped],
    );
    const shown = new Map(rows.map((row) => [row.step_key, row]));
    for (const [key, step] of walked.steps) {
      if (step.state === 'open' && !step.recorded && !shown.has(key)) {
        walked.steps.delete(key);
        delete walked.begun[key];
      }
    }
    return rows.every(({ step_key: key, kind, over }) => {
      if (!over || kind === 'if' || kind === 'switch') return true;
      const state = walked.steps.get(key)?.state;
      return state === 'done' || state === 'handled';
    });
  }

  private async otherAccountsSince(scoped: string): Promise<string[]> {
    const rows = await rawQuery<{ provider: string }>(
      this.dataSource.manager,
      `SELECT DISTINCT c.provider FROM runtime_run_steps s JOIN connections c ON c.id::text = s.refused_key ->> 'connection_id'
        WHERE s.run_id = $1 AND (s.refused_key ->> 'key_revision')::int < c.account_revision
        ORDER BY c.provider`,
      [scoped],
    );
    return rows.map(({ provider }) => appName(provider));
  }

  private async told({ row, walked, plan, nameOf }: ReadRun): Promise<WhatHappened> {
    if (!walked || !plan) {
      const { done, failed, from, unsure, called, agents } = refused('no_data');
      return { done, failed, from, unsure, called, agents };
    }
    const calls = [...walked.steps].filter(
      ([, { kind, state }]) => kind === 'callWorkflow' && (state === 'open' || state === 'handled'),
    );
    const parts =
      calls.length > 0
        ? await this.partsOfCalls(
            [row.id, ...(walked.taken?.runs ?? [])],
            calls.map(([key]) => key),
          )
        : new Map();
    return whatHappened(walked, plan, nameOf, parts);
  }

  // The steps of the workflows it called that do something, each with those of the workflows they called themselves.
  private async partsOfCalls(runs: string[], keys: string[]): Promise<Map<string, string[]>> {
    const rows = await rawQuery<{ call: string; node_id: string; step_names: unknown }>(
      this.dataSource.manager,
      `WITH RECURSIVE called AS (
         SELECT r.id, r.parent_step_key AS call, r.plan -> 'step_names' AS step_names
           FROM runtime_runs r WHERE r.parent_run_id = ANY($1) AND r.parent_step_key = ANY($2)
         UNION ALL
         SELECT r.id, c.call, r.plan -> 'step_names'
           FROM runtime_runs r JOIN called c ON r.parent_run_id = c.id
       )
       SELECT c.call, s.node_id, c.step_names::text::json AS step_names
         FROM called c JOIN runtime_run_steps s ON s.run_id = c.id
        WHERE s.status = 'completed' AND s.kind IN ('action', 'agent') AND NOT s.pinned
        ORDER BY s.started_at`,
      [runs, keys],
    );
    const parts = new Map<string, string[]>();
    for (const { call, node_id, step_names } of rows) {
      parts.set(call, [...(parts.get(call) ?? []), stepNameIn(step_names, node_id) ?? node_id]);
    }
    return parts;
  }
}

/** A version as it is stored, with its document. */
interface LoadedVersion {
  row: WorkflowVersionEntity;
  ir: WorkflowIR;
}

const nameIn = (ir: WorkflowIR | undefined, id: string): string | null =>
  ir?.nodes.find((node) => node.id === id)?.name ?? null;

const upperFirst = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

function versionOf(
  { versionId, number, live, on, variables, cannotStart }: Candidate,
  { nameOf }: ReadRun,
): AgainVersion {
  const names = (ids: string[]): string[] => ids.map(nameOf);
  const goesOn = on && !isInTheWay(on) ? on : null;
  const way = on && isInTheWay(on) ? on : null;
  return {
    version_id: versionId,
    version_number: number,
    live,
    goes_on: goesOn && {
      changed: names(goesOn.changed),
      added: names(goesOn.added),
      gone: names(goesOn.gone),
      asked_again: names(goesOn.askedAgain),
    },
    in_the_way: way && { why: way.why, step: nameOf(way.step), rounds: way.rounds },
    variables,
    cannot_start: cannotStart,
  };
}
