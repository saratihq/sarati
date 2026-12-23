import './tracing/load';

import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import type { NextFunction, Request, Response } from 'express';
import { Logger } from 'nestjs-pino';

import { AppModule } from './app.module';
import { genRequestId } from './common/request-id';
import { trustProxies } from './common/trust-proxies';
import type { EnvConfig } from './config/env.config';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  const logger = app.get(Logger);
  app.useLogger(logger);

  const env = app.get(ConfigService<{ env: EnvConfig }, true>).get('env', { infer: true });

  if (env.mockAuth) {
    logger.warn(
      'MOCK_AUTH is enabled — caller authentication is bypassed and tool calls use the fallback ork_ key. Development only.',
      'Bootstrap',
    );
  }

  // The Anthropic key is not a boot fact: it is set from Settings at runtime.
  if (!env.serviceSharedSecret) {
    logger.warn(
      'The AI composer is DISABLED (caller_auth_unconfigured) — /api/composer/* answers 503 and /api/composer/status reports why. Set SECRET_KEY to the value the workflow service uses and restart.',
      'Bootstrap',
    );
  }

  trustProxies(app, env.trustProxyHops);

  // Request id first — logs and error responses all see the same id.
  app.use((req: Request, res: Response, next: NextFunction) => {
    (req as unknown as { id: string }).id = genRequestId(req, res);
    next();
  });

  app.enableCors({
    origin: [...env.corsOriginList],
    credentials: true,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Org-Id'],
  });

  app.enableShutdownHooks();
  await (env.listenHost ? app.listen(env.port, env.listenHost) : app.listen(env.port));
}

void bootstrap();
