import { Injectable, Logger, OnModuleInit } from '@nestjs/common';

import { errorMessage } from '../common/error-message';
import { JobRegistry } from '../jobs/jobs.module';
import { RunRetentionService } from './run-retention.service';

const QUEUE = 'run-retention';

/** Schedules run retention every 15 minutes on pg-boss, with no retries: the next tick is the retry. */
@Injectable()
export class RunRetentionJob implements OnModuleInit {
  private readonly logger = new Logger(RunRetentionJob.name);

  constructor(
    private readonly jobs: JobRegistry,
    private readonly retention: RunRetentionService,
  ) {}

  async onModuleInit(): Promise<void> {
    let on: boolean;
    try {
      on = await this.jobs.register(async (queues) => {
        await queues.createQueue(QUEUE);
        await queues.updateQueue(QUEUE, { name: QUEUE, retryLimit: 0 });
        await queues.work(QUEUE, (_jobs, signal) => this.tick(signal));
        await queues.schedule(QUEUE, '*/15 * * * *');
      });
    } catch (err) {
      // Retention must never take the API down: log and serve, the boot pass still runs.
      this.logger.error(`run retention setup failed: ${errorMessage(err)}`);
      return;
    }
    const hours = this.retention.maxAgeHours;
    this.logger.log(
      hours <= 0
        ? 'run history kept forever (RUN_HISTORY_MAX_AGE_HOURS=0)'
        : `run history kept ${hours} h (RUN_HISTORY_MAX_AGE_HOURS); pruned at boot ${on ? 'and every 15 min' : 'only (no pg-boss)'}`,
    );
  }

  // A failed pass is logged and still fails the job, so pg-boss records it.
  private async tick(signal: AbortSignal): Promise<void> {
    try {
      const line = this.retention.summary(await this.retention.prune(signal));
      if (line) this.logger.log(line);
    } catch (err) {
      this.logger.error(`run retention failed: ${errorMessage(err)}`);
      throw err;
    }
  }
}
