import { Module, type OnModuleDestroy } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';

import { logOutput } from './common/log-output';
import { genRequestId } from './common/request-id';
import { REQUEST_LOG_SERIALIZERS } from './common/request-log';
import { validateEnv } from './config/env.config';
import { ComposerModule } from './composer/composer.module';
import { HealthController } from './health/health.controller';
import { requestLogLevel } from './health/request-log-level';

const stopping = new AbortController();

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [() => ({ env: validateEnv(process.env) })],
    }),
    LoggerModule.forRoot({
      pinoHttp: {
        stream: logOutput(stopping.signal),
        genReqId: (req, res) => {
          const existing = (req as unknown as { id?: unknown }).id;
          return typeof existing === 'string' ? existing : genRequestId(req, res);
        },
        autoLogging: true,
        customLogLevel: requestLogLevel,
        serializers: REQUEST_LOG_SERIALIZERS,
        level: process.env.LOG_LEVEL ?? 'info',
      },
    }),
    ComposerModule,
  ],
  controllers: [HealthController],
})
export class AppModule implements OnModuleDestroy {
  onModuleDestroy(): void {
    stopping.abort();
  }
}
