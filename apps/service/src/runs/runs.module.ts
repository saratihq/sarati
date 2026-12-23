import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { ComposeModule } from '../compose/compose.module';
import { DbosModule } from '../dbos/dbos.module';
import { JobsModule } from '../jobs/jobs.module';
import { RuntimeModule } from '../runtime/runtime.module';
import { ClaimResender } from './claim-resender';
import { FailedRunCounter } from './failed-run-counter';
import { RunsController } from './runs.controller';
import { RunReaperJob } from './run-reaper.job';
import { RunReaperService } from './run-reaper.service';
import { RunRetentionJob } from './run-retention.job';
import { RunRetentionService } from './run-retention.service';
import { RunsService } from './runs.service';

/** The orchestration runtime's HTTP surface, the reaper that sweeps crashed runs to a terminal state, run retention, the count of failed runs, and the resender of claimed decisions. */
@Module({
  imports: [AuthModule, RuntimeModule, DbosModule, JobsModule, ComposeModule],
  controllers: [RunsController],
  providers: [
    RunsService,
    RunReaperService,
    RunReaperJob,
    RunRetentionService,
    RunRetentionJob,
    ClaimResender,
    FailedRunCounter,
  ],
  exports: [RunsService, RunReaperService, RunRetentionService, FailedRunCounter],
})
export class RunsModule {}
