import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { DbosModule } from '../dbos/dbos.module';
import { EnvironmentsModule } from '../environments/environments.module';
import { RunsModule } from '../runs/runs.module';
import { RuntimeModule } from '../runtime/runtime.module';
import { WorkflowsModule } from '../workflows/workflows.module';
import { RunAgainController } from './run-again.controller';
import { RunAgainService } from './run-again.service';

/** Running a failed run again; a leaf module, as it reads runs, versions and environments alike. */
@Module({
  imports: [AuthModule, DbosModule, EnvironmentsModule, RunsModule, RuntimeModule, WorkflowsModule],
  controllers: [RunAgainController],
  providers: [RunAgainService],
})
export class RunAgainModule {}
