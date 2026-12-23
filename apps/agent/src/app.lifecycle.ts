import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import {
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';

import { ShutdownDeadline } from './common/shutdown-deadline';

/** What a stop does with the HTTP server: it takes no new connection, and a response in flight may end by the deadline. */
@Injectable()
export class AppLifecycle implements OnApplicationBootstrap, OnModuleDestroy, OnApplicationShutdown {
  private closeHttp: NodeJS.Timeout | undefined;

  constructor(
    private readonly deadline: ShutdownDeadline,
    private readonly http: HttpAdapterHost,
  ) {}

  onApplicationBootstrap(): void {
    const server = this.server();
    server?.prependListener('request', (_req: IncomingMessage, res: ServerResponse) => {
      // Node leaves a connection open once its response ends, even while its server closes, until the client drops it.
      res.once('close', () => {
        if (!server.listening) server.closeIdleConnections();
      });
    });
  }

  /** Begins the stop's deadline; once it is up, every connection still open is dropped. */
  onModuleDestroy(): void {
    const ms = this.deadline.remainingMs();
    this.server()?.close();
    this.closeHttp = setTimeout(() => this.server()?.closeAllConnections(), ms);
    this.closeHttp.unref();
  }

  onApplicationShutdown(): void {
    clearTimeout(this.closeHttp);
  }

  private server(): Server | undefined {
    return this.http.httpAdapter?.getHttpServer() as Server | undefined;
  }
}
