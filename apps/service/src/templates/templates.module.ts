import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { ComposeModule } from '../compose/compose.module';
import { ConnectionsModule } from '../connections/connections.module';
import { dataFile } from '../generation/data-dir';
import { ProvidersModule } from '../providers/providers.module';
import { ReviewsModule } from '../reviews/reviews.module';
import { WorkflowsModule } from '../workflows/workflows.module';
import { ExampleService } from './example.service';
import { TemplatesController } from './templates.controller';
import { TEMPLATES_ROOT, TemplatesService } from './templates.service';

@Module({
  imports: [AuthModule, ComposeModule, ConnectionsModule, ProvidersModule, ReviewsModule, WorkflowsModule],
  controllers: [TemplatesController],
  providers: [
    ExampleService,
    TemplatesService,
    { provide: TEMPLATES_ROOT, useFactory: () => dataFile(__dirname, 'templates') },
  ],
})
export class TemplatesModule {}
