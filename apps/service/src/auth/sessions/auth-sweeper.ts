import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { errorMessage } from '../../common/error-message';
import { ShutdownDeadline, settlesWithin } from '../../common/shutdown-deadline';
import { rawMutate } from '../../database/raw-query';
import { sqlOver } from '../../database/sql-port';
import { sweepAgentSignIn } from '../../mcp-auth/agent-sign-in-sweep';
import { trimSignInEvents } from '../account-events';
import { sweepChallenges } from '../email-challenges';
import { ENDED_SESSION_KEPT_MS } from '../limits';
import { sweepSignInFailures } from '../local/sign-in-failures';
import { sweepTwoStepSetUps } from '../two-step/second-factors';

const SWEEP_EVERY_MS = 60_000;
const TRIM_EVERY_MS = 60 * 60_000;

/** Deletes session rows a day after they ended or expired, emailed-code challenges a day past the last send or guess they can take, failure counts a day after their last wrong guess, two-step set-ups never confirmed, and agent sign-in's spent rows, at boot and every minute; apart from them, so neither waits for the other, sign-in events past their days, at boot and every hour. */
@Injectable()
export class AuthSweeper implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AuthSweeper.name);
  private timer: NodeJS.Timeout | undefined;
  private trimTimer: NodeJS.Timeout | undefined;
  private pass: Promise<void> = Promise.resolve();
  private trimming: Promise<void> | undefined;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly deadline: ShutdownDeadline,
  ) {}

  onApplicationBootstrap(): void {
    this.run();
    this.timer = setInterval(() => this.run(), SWEEP_EVERY_MS);
    this.timer.unref();
    this.trim();
    this.trimTimer = setInterval(() => this.trim(), TRIM_EVERY_MS);
    this.trimTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    clearInterval(this.trimTimer);
    await settlesWithin(Promise.all([this.pass, this.trimming]), this.deadline.remainingMs());
  }

  /** Delete every session row that ended or expired more than a day ago; how many it deleted. */
  sweep(): Promise<number> {
    return rawMutate(
      this.dataSource.manager,
      `DELETE FROM auth_sessions
        WHERE expires_at < now() - make_interval(secs => $1) OR revoked_at < now() - make_interval(secs => $1)`,
      [ENDED_SESSION_KEPT_MS / 1000],
    );
  }

  // One at a time: an hour that finds the last trim still going leaves it to finish.
  private trim(): void {
    this.trimming ??= trimSignInEvents(this.dataSource.manager)
      .then(() => undefined)
      .catch((err: unknown) => this.logger.error(`sign-in event trim failed: ${errorMessage(err)}`))
      .finally(() => (this.trimming = undefined));
  }

  private run(): void {
    this.pass = this.pass
      .then(() =>
        Promise.all([
          this.sweep(),
          sweepChallenges(this.dataSource.manager),
          sweepSignInFailures(this.dataSource.manager),
          sweepTwoStepSetUps(sqlOver(this.dataSource.manager)),
          sweepAgentSignIn(this.dataSource.manager),
        ]),
      )
      .then(() => undefined)
      .catch((err: unknown) => this.logger.error(`sign-in sweep failed: ${errorMessage(err)}`));
  }
}
