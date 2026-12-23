import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { errorMessage } from '../common/error-message';
import { failureEmailsOff, type EnvConfig } from '../config/env.config';
import { JobRegistry } from '../jobs/jobs.module';
import { FailedRunCounter } from '../runs/failed-run-counter';
import { FailureEmailSender } from './failure-email-sender';
import { TriggerTroubleWatch } from './trigger-trouble-watch';

const QUEUE = 'failure-emails';
/** What one pass may take to count and then to send; the next minute's goes on from there. */
const COUNT_BUDGET_MS = 60_000;
const SEND_BUDGET_MS = 5 * 60_000;

/** Counts the failed runs, looks at the triggers in trouble and sends the emails about both, every minute on pg-boss; not scheduled where this instance sends none. */
@Injectable()
export class FailureEmailsJob implements OnModuleInit, OnApplicationBootstrap {
  private readonly logger = new Logger('FailureEmails');

  constructor(
    private readonly jobs: JobRegistry,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
    private readonly counter: FailedRunCounter,
    private readonly triggers: TriggerTroubleWatch,
    private readonly sender: FailureEmailSender,
  ) {}

  async onModuleInit(): Promise<void> {
    const env = this.config.get('env', { infer: true });
    const off = failureEmailsOff(env);
    if (off) {
      const why =
        off === 'no_mail'
          ? 'no email transport is configured'
          : 'FAILURE_EMAILS_PER_DAY is 0 or PGBOSS_ENABLED is false';
      this.logger.log(`No email is sent when a workflow fails: ${why}`);
      return;
    }
    try {
      await this.jobs.register(async (queues) => {
        await queues.createQueue(QUEUE);
        // `short` keeps one waiting job at most, however long the pass before it takes.
        await queues.updateQueue(QUEUE, { name: QUEUE, policy: 'short', retryLimit: 0 });
        await queues.work(QUEUE, (_jobs, signal) => this.pass(signal));
        await queues.schedule(QUEUE, '* * * * *');
      });
      const perDay = env.failureEmailsPerDay;
      this.logger.log(
        `A workflow whose triggered runs fail or whose trigger stops working is emailed about, at most ${perDay} emails a day (FAILURE_EMAILS_PER_DAY)`,
      );
    } catch (err) {
      // These emails must never take the API down: log and serve.
      this.logger.error(`the emails about failed workflows could not be set up: ${errorMessage(err)}`);
    }
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!failureEmailsOff(this.config.get('env', { infer: true }))) return;
    try {
      await this.sender.forgetAll();
    } catch (err) {
      this.logger.warn(
        `what was counted while these emails were sent could not be deleted: ${errorMessage(err)}`,
      );
    }
  }

  /** One pass; what it leaves undone the next goes on with. */
  async pass(signal: AbortSignal): Promise<void> {
    try {
      await this.counter.count(signal, COUNT_BUDGET_MS);
      await this.triggers.look(signal);
      await this.sender.send(signal, SEND_BUDGET_MS);
    } catch (err) {
      this.logger.error(`a pass over failed workflows failed: ${errorMessage(err)}`);
      throw err;
    }
  }
}
