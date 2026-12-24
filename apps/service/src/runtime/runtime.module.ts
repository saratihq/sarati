import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { EnvConfig } from '../config/env.config';
import { ProvidersModule } from '../providers/providers.module';
import { AGENT_STEP_SINK } from './agent';
import { AgentStepBus } from './agent-step-bus';
import { BlobStoreModule } from './blob-store.module';
import { CodeRunner } from './code-runner';
import { DagInterpreter } from './dag-interpreter';
import { HeldData } from './held-data';
import { RunRecorderService } from './run-recorder.service';
import { RuntimeCompiler } from './runtime-compiler';
import { STEP_OUTPUT_MAX_BYTES } from './step-output-cap';
import { UncleanEnds } from './unclean-ends';

/**
 * The orchestration runtime — ONE engine (slice 4): the gating-scheduler `DagInterpreter`
 * over a `DagPlan`, with per-node execution in `base-plan-interpreter.ts`. `RuntimeCompiler`
 * produces that plan from either a `WorkflowIR` or a raw client `RunPlan`.
 */
@Module({
  imports: [ProvidersModule, BlobStoreModule],
  providers: [
    DagInterpreter,
    RunRecorderService,
    RuntimeCompiler,
    CodeRunner,
    UncleanEnds,
    // One in-process singleton wires both ends of the live agent step stream:
    // the subscribe surface, and the interpreter's publish sink behind AGENT_STEP_SINK.
    AgentStepBus,
    { provide: AGENT_STEP_SINK, useExisting: AgentStepBus },
    {
      provide: STEP_OUTPUT_MAX_BYTES,
      inject: [ConfigService],
      useFactory: (config: ConfigService<{ env: EnvConfig }, true>): number =>
        config.get('env', { infer: true }).stepOutputMaxBytes,
    },
    {
      provide: HeldData,
      inject: [ConfigService],
      useFactory: (config: ConfigService<{ env: EnvConfig }, true>): HeldData =>
        new HeldData(config.get('env', { infer: true }).unfinishedRunsMaxBytes),
    },
  ],
  exports: [
    DagInterpreter,
    RunRecorderService,
    RuntimeCompiler,
    CodeRunner,
    AgentStepBus,
    HeldData,
    UncleanEnds,
  ],
})
export class RuntimeModule {}
