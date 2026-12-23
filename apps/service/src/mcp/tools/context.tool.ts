import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';

import { isOrgPinned } from '../../auth/principal';
import type { ApiScope } from '../../auth/scopes';
import type { EnvConfig } from '../../config/env.config';
import { EnvironmentsService } from '../../environments/environments.service';
import { VariablesService } from '../../environments/variables.service';
import { OrgsService } from '../../orgs/orgs.service';
import { VARIABLE_TYPES } from '../../runtime/variable-rules';
import type { McpCallContext, McpTool } from '../mcp-tool';

const Input = z.object({});

const Output = z.object({
  user: z.object({ id: z.string(), email: z.string().nullable(), name: z.string().nullable() }),
  org: z.object({
    id: z.string().nullable(),
    name: z.string().nullable(),
    role: z.string().nullable(),
    /** True when the credential is bound to this org and cannot address another one. */
    pinned: z.boolean(),
  }),
  capabilities: z.array(z.string()),
  environments: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      is_prod: z.boolean(),
      connected_apps: z.array(z.string()),
    }),
  ),
  /** By name and type; a value is never among them. */
  variables: z.array(z.object({ name: z.string(), type: z.enum(VARIABLE_TYPES) })),
  /** This credential's own; null when there is no limit. */
  limits: z.object({ calls_per_minute: z.number().nullable() }),
});

@Injectable()
export class ContextTool implements McpTool {
  readonly name = 'orchestr_context';
  readonly scope: ApiScope = 'workflow:read';
  readonly openToTeamKeys = true;
  readonly title = 'Sarati context';
  readonly description =
    "Who this credential is, which organization it is pinned to, which tools it may call, which environments exist, and the workspace's variables by name and type: a step reads one as {{$vars.name}}, a Code step as $vars.name, and gets the value of the environment its run is in. Call this first — a mis-issued key otherwise looks like an empty account.";
  readonly inputSchema = Input;
  readonly outputSchema = Output;
  readonly annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  constructor(
    private readonly orgs: OrgsService,
    private readonly environments: EnvironmentsService,
    private readonly variables: VariablesService,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
  ) {}

  async run(_input: unknown, ctx: McpCallContext): Promise<z.infer<typeof Output>> {
    const { principal } = ctx;
    const orgId = principal.activeOrgId;
    const environments = orgId ? await this.environments.list(orgId) : [];
    const variables = orgId ? await this.variables.names(orgId) : [];

    return {
      user: {
        id: principal.user.id,
        email: principal.user.email ?? null,
        name: principal.user.name ?? null,
      },
      org: {
        id: orgId,
        name: orgId ? await this.orgs.nameOf(orgId) : null,
        role: principal.activeOrgRole,
        pinned: isOrgPinned(principal),
      },
      capabilities: [...ctx.availableTools],
      environments: environments.map((env) => ({
        id: env.id,
        name: env.name,
        is_prod: env.is_prod,
        connected_apps: env.slots.map((slot) => slot.app),
      })),
      variables,
      limits: { calls_per_minute: this.config.get('env', { infer: true }).mcpCallsPerMinute || null },
    };
  }
}
