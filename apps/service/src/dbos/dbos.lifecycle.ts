import { Injectable, Logger, Optional } from '@nestjs/common';
import type { OnApplicationBootstrap, OnApplicationShutdown, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DBOS } from '@dbos-inc/dbos-sdk';

import { errorMessage } from '../common/error-message';
import { endProcess } from '../common/log-output';
import { SHUTDOWN_WAIT_MS, ShutdownDeadline, ShuttingDown } from '../common/shutdown-deadline';
import type { EnvConfig } from '../config/env.config';
import { JobsLifecycle } from '../jobs/jobs.module';
import { CodeRunner } from '../runtime/code-runner';
import { endTracing } from '../tracing/tracing.module';
import { launchDbos } from './dbos-config';
import { DbosRuntime } from './dbos-runtime';
import { LaunchGuard } from './launch-guard';
import { RecoveryGuard } from './recovery-guard';
import { recoveryIdentityOf } from './recovery-identity';
import type { StepAtWork } from './runs-under-way';
import { systemDatabaseUrlOf } from './system-db-url';

/** Launches/stops the DBOS runtime on bootstrap, so module-load workflow registration precedes it, and tells the runtime's callers whether it launched. */
@Injectable()
export class DbosLifecycle implements OnApplicationBootstrap, OnModuleDestroy, OnApplicationShutdown {
  private readonly logger = new Logger(DbosLifecycle.name);
  private launched = false;

  constructor(
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly runtime: DbosRuntime,
    private readonly jobs: JobsLifecycle,
    private readonly code: CodeRunner,
    private readonly deadline: ShutdownDeadline,
    @Optional() private readonly guard?: RecoveryGuard,
    @Optional() private readonly launchGuard?: LaunchGuard,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const env = this.config.get('env', { infer: true });
    if (!env.dbosEnabled) {
      this.runtime.notLaunched(new Error('DBOS is off (DBOS_ENABLED=false)'));
      this.logger.log('DBOS disabled (DBOS_ENABLED=false)');
      return;
    }
    const { applicationVersion, executorId } = recoveryIdentityOf(env);
    await this.endWhatStopsTheLaunch();
    await this.logRunsInFlight();
    try {
      await launchDbos({
        name: 'orchestr',
        systemDatabaseUrl: systemDatabaseUrlOf(env),
        applicationVersion,
        executorID: executorId,
      });
    } catch (err) {
      this.runtime.notLaunched(new Error(`DBOS failed to launch: ${errorMessage(err)}`));
      throw err;
    }
    this.launched = true;
    this.runtime.launched();
    this.launchGuard?.launched();
    this.logger.log(`DBOS launched (appVersion=${applicationVersion}, executorId=${executorId})`);
  }

  // A stop that comes before the launch fails every call still waiting for it, so nothing waits on DBOS past the stop.
  async onModuleDestroy(): Promise<void> {
    this.runtime.notLaunched(new ShuttingDown());
    await this.launchGuard?.toldToStop();
  }

  // Right before the launch, and before the count below, which loads the start of each run it judges.
  private async endWhatStopsTheLaunch(): Promise<void> {
    try {
      await this.launchGuard?.beforeLaunch();
    } catch (err) {
      this.logger.warn(`Couldn't look for runs that would stop this start: ${errorMessage(err)}`);
    }
  }

  // Counted before launch starts recovering them, so the counts cover every legacy-engine run this launch recovers; each is judged again then.
  private async logRunsInFlight(): Promise<void> {
    if (!this.guard) return;
    try {
      const { resume, fail, ended } = await this.guard.legacyRuns();
      this.logger.log(
        `Runs v0.2.24 or earlier started, in flight at boot: ${resume} can resume, ${fail} can't be resumed safely and will fail, ${ended} had already ended`,
      );
    } catch (err) {
      this.logger.warn(
        `Couldn't judge the runs v0.2.24 or earlier started, in flight at boot: ${errorMessage(err)}`,
      );
    }
  }

  // pg-boss stops first: a job may still admit a run.
  async onApplicationShutdown(signal?: string): Promise<void> {
    try {
      await this.jobs.stop();
      if (signal) {
        await this.leaveRuns();
        await endTracing(this.deadline.remainingMs());
        // Closing nothing: a step cut off whose connection closed under it would record that as its failure.
        await endProcess(signal);
      }
      if (this.launched) {
        // The process lives on: this waits, with no limit, for every workflow still running or parked.
        await DBOS.shutdown();
        this.launched = false;
      }
    } finally {
      // Last: DBOS's stop waits for every workflow, whose Code steps need the sandboxes.
      await this.code.stop();
    }
  }

  // DBOS holds every run left, so the next start takes each up where its last recorded step ended.
  private async leaveRuns(): Promise<void> {
    const runs = this.runtime.underWay;
    const named = (steps: StepAtWork[]): string =>
      steps.map(({ runId, step }) => `${step} of run ${runId}`).join(', ');
    const atWork = runs.atWork();
    const ms = this.deadline.remainingMs();
    if (atWork.length > 0 && ms > 0) {
      this.logger.log(`Shutting down: waiting up to ${ms} ms for step(s) at work: ${named(atWork)}`);
    }
    const cutOff = await runs.quiet(ms);
    if (cutOff.length > 0) {
      this.logger.warn(
        `Shutting down: cut off step(s) still at work ${SHUTDOWN_WAIT_MS} ms into the stop, which the next start runs again: ${named(cutOff)}`,
      );
    }
    if (runs.size > 0) this.logger.log(`Shutting down: ${runs.size} run(s) go on at the next start`);
  }
}
