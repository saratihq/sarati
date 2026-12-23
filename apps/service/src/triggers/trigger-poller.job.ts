import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { errorMessage } from '../common/error-message';
import type { EnvConfig } from '../config/env.config';
import { JobRegistry } from '../jobs/jobs.module';
import { TriggersService } from './triggers.service';

/** Keeps its name: an earlier release gone back to checks every trigger on it. */
const APPS_QUEUE = 'trigger-poll';
const SCHEDULES_QUEUE = 'schedule-poll';

/**
 * Has the schedules and the polled app triggers checked, each on a pg-boss queue and a beat of its own, so
 * a schedule never waits for an app. Interval from TRIGGER_POLL_INTERVAL_SECONDS (0 disables), floored at 1 minute.
 */
@Injectable()
export class TriggerPollerJob implements OnModuleInit {
  private readonly logger = new Logger(TriggerPollerJob.name);

  constructor(
    private readonly jobs: JobRegistry,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly triggers: TriggersService,
  ) {}

  async onModuleInit(): Promise<void> {
    const env = this.config.get('env', { infer: true });
    if (env.triggerPollIntervalSeconds <= 0) {
      this.logger.log('trigger poller disabled');
      return;
    }

    const minutes = Math.max(1, Math.round(env.triggerPollIntervalSeconds / 60));
    try {
      const on = await this.jobs.register(async (queues) => {
        for (const queue of [SCHEDULES_QUEUE, APPS_QUEUE]) {
          await queues.createQueue(queue);
          // `short` keeps one waiting job at most, however long the check before it takes.
          await queues.updateQueue(queue, { name: queue, policy: 'short' });
          await queues.schedule(queue, `*/${minutes} * * * *`);
        }
        await queues.work(SCHEDULES_QUEUE, (_jobs, signal) => this.triggers.checkSchedules(signal));
        await queues.work(APPS_QUEUE, (_jobs, signal) => this.triggers.checkAppTriggers(signal));
      });
      this.logger.log(
        on ? `trigger poller scheduled every ${minutes}m (pg-boss singleton)` : 'trigger poller disabled',
      );
    } catch (err) {
      // Scheduled and polling triggers do not fire without this — loud, but the API stays up.
      this.logger.error(`trigger poller setup failed, SCHEDULES WILL NOT FIRE: ${errorMessage(err)}`);
    }
  }
}
