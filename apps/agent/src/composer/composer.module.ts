import { mkdirSync } from 'node:fs';

import { Logger, Module, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_PIPE } from '@nestjs/core';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { Pool } from 'pg';

import { ShutdownDeadline } from '../common/shutdown-deadline';
import type { EnvConfig } from '../config/env.config';
import { PlatformKeysClient } from '../config/platform-keys.client';
import { ComposerAuthGuard } from './composer-auth.guard';
import { ComposerAvailability } from './composer-availability.service';
import { ComposerEnabledGuard } from './composer-enabled.guard';
import { ComposerStatusController } from './composer-status.controller';
import { ComposerController } from './composer.controller';
import { ComposerService, QUERY_FN } from './composer.service';
import { LiveAccountGuard } from './live-account.guard';
import { PendingAnswers } from './pending-answers';
import { defaultSdkHome, SDK_HOME } from './sdk-home';
import { SessionStore } from './sessions';
import { THREAD_PG_POOL, ThreadStore } from './thread-store';
import { TranscriptSweeper } from './transcript-sweeper';
import { WorkflowServiceClient } from './workflow-client';

@Module({
  controllers: [ComposerStatusController, ComposerController],
  providers: [
    ShutdownDeadline,
    ComposerService,
    ComposerAuthGuard,
    LiveAccountGuard,
    ComposerEnabledGuard,
    ComposerAvailability,
    PlatformKeysClient,
    SessionStore,
    PendingAnswers,
    WorkflowServiceClient,
    ThreadStore,
    TranscriptSweeper,
    {
      provide: SDK_HOME,
      inject: [ConfigService],
      useFactory: (config: ConfigService<{ env: EnvConfig }, true>): string => {
        const home = defaultSdkHome(config.get('env', { infer: true }).databaseUrl);
        mkdirSync(home, { recursive: true });
        return home;
      },
    },
    {
      provide: THREAD_PG_POOL,
      inject: [ConfigService],
      useFactory: (config: ConfigService<{ env: EnvConfig }, true>): Pool | null => {
        const url = config.get('env', { infer: true }).databaseUrl;
        if (!url) return null;
        const pool = new Pool({ connectionString: url, max: 5 });
        // An idle-client error must degrade to a logged warning, never crash
        // the process (an unhandled Pool 'error' event is fatal in Node).
        pool.on('error', (err) => new Logger('ThreadPgPool').warn(`idle client error: ${err.message}`));
        return pool;
      },
    },
    { provide: QUERY_FN, useValue: query },
    { provide: APP_PIPE, useValue: new ValidationPipe({ whitelist: true, transform: true }) },
  ],
  exports: [ShutdownDeadline],
})
export class ComposerModule {}
