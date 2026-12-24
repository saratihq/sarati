import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import {
  type BeforeApplicationShutdown,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';

import { settlesWithin, ShutdownDeadline } from './common/shutdown-deadline';
import { DbosRuntime } from './dbos/dbos-runtime';
import { LaunchGuard } from './dbos/launch-guard';
import { JobRegistry } from './jobs/jobs.module';

// The most a stop waits to have its start marked before it goes on: the write itself still ends in its own time.
const MARK_MS = 1_000;

/** The root module's hooks, which Nest runs after every other module's at a boot and before them at a stop. */
@Injectable()
export class AppLifecycle
  implements OnApplicationBootstrap, OnModuleDestroy, BeforeApplicationShutdown, OnApplicationShutdown
{
  private closeHttp: NodeJS.Timeout | undefined;

  constructor(
    private readonly jobs: JobRegistry,
    private readonly deadline: ShutdownDeadline,
    private readonly http: HttpAdapterHost,
    private readonly dbos: DbosRuntime,
    private readonly launchGuard: LaunchGuard,
  ) {}

  /** Attaches the job workers only once the rest of the boot, DBOS's launch included, has succeeded. */
  onApplicationBootstrap(): Promise<void> {
    const server = this.server();
    server?.prependListener('request', (_req: IncomingMessage, res: ServerResponse) => {
      if (this.deadline.signal.aborted) res.shouldKeepAlive = false;
      // Node leaves a connection open once its response ends, even while its server closes, until the client drops it.
      res.once('close', () => {
        if (this.deadline.signal.aborted && !server.listening) server.closeIdleConnections();
      });
    });
    return this.jobs.start();
  }

  /** Begins the stop's deadline, once it is up the HTTP server takes no connection and drops every one still open, and marks this start as told to stop. */
  async onModuleDestroy(): Promise<void> {
    const ms = this.deadline.remainingMs();
    const server = this.server();
    if (server) {
      this.closeHttp = setTimeout(() => {
        server.close();
        server.closeAllConnections();
      }, ms);
      this.closeHttp.unref();
    }
    await settlesWithin(this.launchGuard.toldToStop(), MARK_MS);
  }

  /** With no signal the service closes and its process lives on: its durable runs are seen through, not left to a next start. */
  beforeApplicationShutdown(signal?: string): void {
    if (!signal) this.dbos.underWay.goOn();
  }

  onApplicationShutdown(): void {
    clearTimeout(this.closeHttp);
  }

  private server(): Server | undefined {
    return this.http.httpAdapter?.getHttpServer() as Server | undefined;
  }
}
