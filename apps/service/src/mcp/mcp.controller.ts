import { All, Controller, ForbiddenException, Req, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { localhostAllowedOrigins, originValidationResponse } from '@modelcontextprotocol/server';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';

import { AuthGuard } from '../auth/auth.guard';
import { principalOf } from '../auth/principal';
import { LimitSetting } from '../auth/request-limits';
import { OpenToTeamKeys, Scope } from '../auth/scope.decorator';
import type { EnvConfig } from '../config/env.config';
import { ProtectedResource } from '../mcp-auth/protected-resource';
import { MCP_PREFIX } from '../mcp-auth/urls';
import { whole } from '../common/whole-json';
import { dataRefusal } from '../runtime/stored-data';
import { MCP_DOOR_SCOPES } from './door-scopes';
import { sendWebResponse, toWebRequest } from './http/express-bridge';
import { McpHandlerService, refusedCallResponse } from './mcp-handler.service';

/** Streamable HTTP transport for the Platform MCP surface. */
@Controller(MCP_PREFIX)
@ProtectedResource()
@UseGuards(AuthGuard)
export class McpController {
  private readonly allowedOrigins: string[];
  private readonly maxBodyBytes: number;

  constructor(
    private readonly mcp: McpHandlerService,
    config: ConfigService<{ env: EnvConfig }, true>,
  ) {
    const env = config.get('env', { infer: true });
    this.maxBodyBytes = env.maxRequestBodyBytes;
    this.allowedOrigins = [
      ...localhostAllowedOrigins(),
      ...env.corsOriginList.map((origin) => new URL(origin).hostname),
    ];
  }

  @Throttle({ default: { limit: 240, ttl: 60_000 } })
  @LimitSetting('mcpCallsPerMinute')
  @Scope(...MCP_DOOR_SCOPES)
  @OpenToTeamKeys()
  @All()
  async handle(@Req() req: Request, @Res() res: Response): Promise<void> {
    const request = toWebRequest(req);

    // DNS-rebinding guard: a browser page on another origin must not drive a local MCP server.
    const rejected = originValidationResponse(request, this.allowedOrigins);
    if (rejected) {
      await sendWebResponse(res, rejected);
      return;
    }

    const principal = principalOf(req);
    if (!principal) throw new ForbiddenException({ detail: 'Authentication required.' });

    const refusal = dataRefusal(req.body, this.maxBodyBytes, 400);
    await sendWebResponse(
      res,
      refusal
        ? refusedCallResponse(req.body, refusal)
        : await this.mcp.serve(request, principal, whole<unknown>(req.body)),
    );
  }
}
