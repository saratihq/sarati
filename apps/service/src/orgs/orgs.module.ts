import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { teamAgentsProvider } from '../auth/team-agents';
import { ConnectionsModule } from '../connections/connections.module';
import { MailModule } from '../mail/mail.module';
import { ClustersController } from './clusters.controller';
import { OrgAgentsService } from './org-agents.service';
import { OrgManagementService } from './org-management.service';
import { InvitePreviewController } from './invite-preview.controller';
import { OrgsController } from './orgs.controller';

/** The org admin HTTP surface; the OrgsService tenancy primitive itself lives in the global CoreModule. */
@Module({
  imports: [AuthModule, ConnectionsModule, MailModule],
  controllers: [OrgsController, ClustersController, InvitePreviewController],
  providers: [OrgManagementService, OrgAgentsService, teamAgentsProvider],
  exports: [OrgManagementService],
})
export class OrgsModule {}
