import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { TriggerSignalsModule } from '../triggers/trigger-signals.module';
import { EnvironmentsController } from './environments.controller';
import { EnvironmentsService } from './environments.service';
import { VariablesController } from './variables.controller';
import { VariablesService } from './variables.service';

/** Named environments and the workspace's variables. Must stay near-leaf — workflows, triggers and connections all import it. */
@Module({
  imports: [AuthModule, TriggerSignalsModule],
  controllers: [EnvironmentsController, VariablesController],
  providers: [EnvironmentsService, VariablesService],
  exports: [EnvironmentsService, VariablesService],
})
export class EnvironmentsModule {}
