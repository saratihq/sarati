import { tracingProblem } from './tracing/load';

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { AppModule } from './app.module';
import { configureApp } from './bootstrap';
import { LaunchGuard } from './dbos/launch-guard';

async function bootstrap(): Promise<void> {
  // Nest's built-in bodyParser is off: configureApp installs the body parsers
  // itself so prod and the e2e harness share one pipeline.
  const app = await NestFactory.create(AppModule, { bufferLogs: true, bodyParser: false });
  const env = configureApp(app);
  if (tracingProblem) new Logger('Tracing').error(tracingProblem);
  try {
    await (env.listenHost ? app.listen(env.port, env.listenHost) : app.listen(env.port));
  } catch (err) {
    await app.get(LaunchGuard).failed(err);
    throw err;
  }
}

void bootstrap();
