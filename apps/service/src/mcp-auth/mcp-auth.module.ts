import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { teamAgentsProvider } from '../auth/team-agents';
import { AgentGrantsService } from './agent-grants.service';
import { AuthorizationService } from './authorization.service';
import { ConnectedAgentsController } from './connected-agents.controller';
import { ConsentController } from './consent.controller';
import { CLIENT_DOCUMENT_FETCH, OAuthClients } from './oauth-clients.service';
import { OAuthMetadataController } from './oauth-metadata.controller';
import { OAuthController } from './oauth.controller';
import { TokenEndpoint } from './token-endpoint.service';
import { TokenRequestLimits } from './token-request-limits';

/** Agent sign-in: Sarati as the OAuth authorization server for its own MCP endpoint. */
@Module({
  imports: [AuthModule],
  controllers: [OAuthMetadataController, OAuthController, ConsentController, ConnectedAgentsController],
  providers: [
    AgentGrantsService,
    AuthorizationService,
    OAuthClients,
    TokenEndpoint,
    TokenRequestLimits,
    { provide: CLIENT_DOCUMENT_FETCH, useValue: undefined },
    teamAgentsProvider,
  ],
})
export class McpAuthModule {}
