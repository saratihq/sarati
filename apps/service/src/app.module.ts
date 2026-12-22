import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';

import { AccountsModule } from './accounts/accounts.module';
import { AppLifecycle } from './app.lifecycle';
import { AuthModule } from './auth/auth.module';
import { LocalAuthModule } from './auth/local/local-auth.module';
import { SignInModule } from './auth/sign-in/sign-in.module';
import { AllExceptionsFilter } from './common/all-exceptions.filter';
import { logOutput } from './common/log-output';
import { genRequestId } from './common/request-id';
import { REQUEST_LOG_SERIALIZERS } from './common/request-log-redaction';
import { ShutdownDeadline } from './common/shutdown-deadline';
import { validateEnv, warnRetiredEnv, type EnvConfig } from './config/env.config';
import { CoreModule } from './core.module';
import { DatabaseModule } from './database/database.module';
import { EnvironmentsModule } from './environments/environments.module';
import { HealthController } from './health/health.controller';
import { requestLogLevel } from './health/request-log-level';
import { JobsModule } from './jobs/jobs.module';
import { OrgsModule } from './orgs/orgs.module';
import { ReviewsModule } from './reviews/reviews.module';
import { ApiKeysModule } from './api-keys/api-keys.module';
import { IconsModule } from './icons/icons.module';
import { TemplatesModule } from './templates/templates.module';
import { IdempotencyInterceptor } from './common/idempotency.interceptor';
import { GenerationModule } from './generation/generation.module';
import { WorkflowsModule } from './workflows/workflows.module';
import { ProvidersModule } from './providers/providers.module';
import { RuntimeModule } from './runtime/runtime.module';
import { DbosModule } from './dbos/dbos.module';
import { RunsModule } from './runs/runs.module';
import { TriggersModule } from './triggers/triggers.module';
import { ConnectionsModule } from './connections/connections.module';
import { ComposeModule } from './compose/compose.module';
import { SubWorkflowModule } from './sub-workflow/sub-workflow.module';
import { McpModule } from './mcp/mcp.module';
import { McpAuthModule } from './mcp-auth/mcp-auth.module';
import { PlatformModule } from './platform/platform.module';
import { rateLimitKey } from './common/rate-limit-key';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [
        () => {
          warnRetiredEnv(process.env);
          return { env: validateEnv(process.env) };
        },
      ],
    }),
    LoggerModule.forRootAsync({
      inject: [ShutdownDeadline],
      useFactory: (deadline: ShutdownDeadline) => ({
        pinoHttp: {
          stream: logOutput(deadline.signal),
          // Reuse the id assigned by the early express middleware (main.ts);
          // fall back to generating one (unit tests that skip main's setup).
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
    }),
    // Keyed per client address, which TRUST_PROXY_HOPS resolves through the proxies in front (bootstrap.ts).
    ThrottlerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<{ env: EnvConfig }, true>) => {
        const env = config.get('env', { infer: true });
        return {
          throttlers: [{ ttl: env.throttleTtlMs, limit: env.throttleLimit }],
          getTracker: (req: { ip?: string }) => rateLimitKey(req.ip),
        };
      },
    }),
    DatabaseModule,
    CoreModule,
    JobsModule,
    AuthModule,
    LocalAuthModule,
    SignInModule,
    OrgsModule,
    WorkflowsModule,
    ReviewsModule,
    ApiKeysModule,
    IconsModule,
    GenerationModule,
    // Managed-integration providers (the SDK + Composio rails). The orchestration
    // runtime injects these to run workflow steps.
    ProvidersModule,
    // The IR interpreter (orchestration runtime).
    RuntimeModule,
    // DBOS durable execution (opt-in via DBOS_ENABLED).
    DbosModule,
    // The runtime's HTTP surface — POST /api/runs executes a plan.
    RunsModule,
    // Polling triggers fire embedded RunPlans.
    TriggersModule,
    // Managed-integration connections (credentials for actions).
    ConnectionsModule,
    // Named environments (slots over the per-user connection pool).
    EnvironmentsModule,
    // AI composer: draft apply-ops + catalog search for apps/agent.
    ComposeModule,
    // The template gallery shipped with this build.
    TemplatesModule,
    // (feature A): the sub-workflow-as-tool runner (binds the interpreter seam).
    SubWorkflowModule,
    // The Platform MCP surface (`/mcp`).
    McpModule,
    // Agent sign-in: the OAuth authorization server for `/mcp`.
    McpAuthModule,
    // The two optional platform API keys, set from Settings rather than the environment.
    PlatformModule,
    // Deleting an account: its mark, and the finish that runs in process.
    AccountsModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_PIPE, useValue: new ValidationPipe({ whitelist: true, transform: true }) },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
    AppLifecycle,
  ],
})
export class AppModule {}
