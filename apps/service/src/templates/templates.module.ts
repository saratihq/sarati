import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { ComposeModule } from '../compose/compose.module';
import { ConnectionsModule } from '../connections/connections.module';
import { dataFile } from '../generation/data-dir';
import { ProvidersModule } from '../providers/providers.module';
import { TemplatesController } from './templates.controller';
import { TEMPLATES_ROOT, TemplatesService } from './templates.service';

@Module({
  imports: [AuthModule, ComposeModule, ConnectionsModule, ProvidersModule],
  controllers: [TemplatesController],
  providers: [
    TemplatesService,
    { provide: TEMPLATES_ROOT, useFactory: () => dataFile(__dirname, 'templates') },
  ],
})
export class TemplatesModule {}
