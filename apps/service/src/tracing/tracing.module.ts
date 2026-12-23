import {
  Global,
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';

import { ShutdownDeadline } from '../common/shutdown-deadline';
import { tracing, tracingProblem } from './load';

const REPORT_EVERY_MS = 60_000;
const logger = new Logger('Tracing');

function report(): void {
  const lost = tracing?.lost();
  if (lost) logger.warn(lost);
}

/** Sends what still waits within the `leftMs` a stop has left, at once without any, and says in the log what was lost. Never rejects. For the end of a stop: what ends after it is not sent. */
export async function endTracing(leftMs: number): Promise<void> {
  if (!tracing) return;
  await tracing.shutdown(leftMs);
  report();
}

/** Says in the log why tracing is off although it was asked for, and what it lost while on, once a minute at most and once more at the stop. Global and imported right after the log's module, so that Nest runs its last hook after what is still traced and before the log ends. */
@Global()
@Module({})
export class TracingModule implements OnApplicationBootstrap, OnApplicationShutdown {
  private reports: NodeJS.Timeout | undefined;

  constructor(private readonly modules: ModuleRef) {}

  onApplicationBootstrap(): void {
    if (tracingProblem) logger.error(tracingProblem);
    if (!tracing) return;
    this.reports = setInterval(report, REPORT_EVERY_MS);
    this.reports.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    clearInterval(this.reports);
    await endTracing(this.modules.get(ShutdownDeadline, { strict: false }).remainingMs());
  }
}
