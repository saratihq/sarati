import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import {
  createMcpHandler,
  McpServer,
  TRACEPARENT_META_KEY,
  type McpHttpHandler,
} from '@modelcontextprotocol/server';
import { HttpException } from '@nestjs/common';

import { isTeamKey, type Principal } from '../auth/principal';
import { scopeSatisfied } from '../auth/scopes';
import { DomainError } from '../common/domain-error';
import { errorMessage } from '../common/error-message';
import { isRecord } from '../common/json-util';
import { MCP_TOOLS, type McpTool } from './mcp-tool';
import { toToolError, toToolResult } from './presentation/result';
import { uniquelyNamed } from '../workflows/unique-tool-names';
import { WorkflowInvokeTool } from './workflow-invoke.tool';
import { CallableWorkflowsService, type WorkflowTool } from '../workflows/callable-workflows.service';

// What an MCP client labels this server in its own UI — presentational, unlike the `orchestr_*`
// tool names, which are the contract agents call and are not renamed here.
const SERVER_INFO = { name: 'sarati', version: '1.0.0' };

// How long a caller is told to wait before calling again once the service has begun to stop: a container stop's grace.
const RETRY_AFTER_SECONDS = 10;

/** The principal for the request being served; keyed by the Request the controller built for it. */
const principals = new WeakMap<Request, Principal>();

/** Sessions carry their owner's full authority; a key is held to the scopes it was issued with, and in a team workspace to the tools open there. */
function allowedFor(principal: Principal, tool: McpTool): boolean {
  if (isTeamKey(principal) && !tool.openToTeamKeys) return false;
  return principal.kind !== 'api_key' || scopeSatisfied(principal.scopes, tool.scope);
}

function messageOf(err: unknown): string {
  if (err instanceof DomainError || err instanceof HttpException) return err.message;
  return errorMessage(err);
}

// The id a call is answered under; null for a batch or a notification.
function callId(body: unknown): string | number | null {
  return isRecord(body) && (typeof body.id === 'string' || typeof body.id === 'number') ? body.id : null;
}

// What every call is answered once the handler has closed, while HTTP still serves the rest of a stop.
function stoppingResponse(body: unknown): Response {
  const error = { code: -32000, message: 'The service is stopping; call again once it is back' };
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: callId(body), error }), {
    status: 503,
    headers: { 'content-type': 'application/json', 'retry-after': String(RETRY_AFTER_SECONDS) },
  });
}

/** What a call whose data no run could store is answered; a client shows its person an error it can match to its call. */
export function refusedCallResponse(body: unknown, refusal: DomainError): Response {
  const id = callId(body);
  const error = { code: -32602, message: refusal.message, data: refusal.details };
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, error }), {
    status: id === null ? refusal.status : 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** A DomainError's machine-readable fields, so a failure reaches the agent as data, not prose. */
function detailsOf(err: unknown): { code?: string; details?: Record<string, unknown> } {
  if (!(err instanceof DomainError) || !err.details) return {};
  const { code, ...rest } = err.details;
  return {
    ...(typeof code === 'string' ? { code } : {}),
    ...(Object.keys(rest).length > 0 ? { details: rest } : {}),
  };
}

@Injectable()
export class McpHandlerService implements OnModuleDestroy {
  private readonly logger = new Logger(McpHandlerService.name);
  private readonly reportedClashes = new Set<string>();
  private readonly handler: McpHttpHandler;
  private closed = false;

  constructor(
    @Inject(MCP_TOOLS) private readonly tools: readonly McpTool[],
    private readonly workflowTools: CallableWorkflowsService,
    private readonly invoker: WorkflowInvokeTool,
  ) {
    this.handler = createMcpHandler((ctx) => this.buildServer(ctx.requestInfo), {
      onerror: (err) => this.logger.error(`MCP transport error: ${err.message}`),
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.closed = true;
    await this.handler.close();
  }

  /** Tool order is the registry's, sorted by name, so `tools/list` is byte-identical across connections. */
  ordered(): readonly McpTool[] {
    return [...this.tools].sort((a, b) => a.name.localeCompare(b.name));
  }

  toolsFor(principal: Principal): readonly McpTool[] {
    return this.ordered().filter((tool) => allowedFor(principal, tool));
  }

  /** Answers one MCP request; once the handler has closed for a stop, every request is answered 503 with Retry-After. */
  serve(request: Request, principal: Principal, parsedBody: unknown): Promise<Response> {
    if (this.closed) return Promise.resolve(stoppingResponse(parsedBody));
    principals.set(request, principal);
    return this.handler.fetch(request, { parsedBody });
  }

  private async buildServer(request: Request | undefined): Promise<McpServer> {
    const server = new McpServer(SERVER_INFO);
    const principal = request ? principals.get(request) : undefined;
    // A discover probe carries no request; it advertises the surface without listing scoped tools.
    if (!principal) return server;

    const allowed = this.toolsFor(principal);
    const published = await this.publishedToolsFor(principal);
    const availableTools = [...allowed.map((tool) => tool.name), ...published.map((t) => t.name)];

    for (const tool of allowed) {
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema,
          annotations: tool.annotations,
        },
        async (input: unknown, ctx) => {
          const traceparent = ctx.mcpReq._meta?.[TRACEPARENT_META_KEY];
          try {
            return toToolResult(
              await tool.run(input, {
                principal,
                availableTools,
                traceparent: typeof traceparent === 'string' ? traceparent : undefined,
              }),
              { document: tool.returnsDocument === true },
            );
          } catch (err) {
            this.logger.warn(`${tool.name} failed: ${messageOf(err)}`);
            const { code, details } = detailsOf(err);
            return toToolError(messageOf(err), code, details);
          }
        },
      );
    }

    // One published tool the SDK refuses must not take the platform tools and every other workflow down with it.
    for (const tool of published) {
      try {
        this.invoker.register(server, tool, principal);
      } catch (err) {
        this.logger.warn(
          `Published tool "${tool.name}" (workflow ${tool.workflowId}) not offered: ${messageOf(err)}`,
        );
      }
    }
    return server;
  }

  /** A tenant's own published workflows — visible only to a key that may invoke them. */
  private async publishedToolsFor(principal: Principal): Promise<WorkflowTool[]> {
    const holds = principal.kind !== 'api_key' || scopeSatisfied(principal.scopes, 'workflow:invoke');
    if (!holds) return [];
    const { offered, clashes } = uniquelyNamed(await this.workflowTools.listFor(principal.activeOrgId));
    for (const name of clashes) {
      const key = `${principal.activeOrgId}:${name}`;
      if (this.reportedClashes.has(key)) continue;
      this.reportedClashes.add(key);
      this.logger.warn(
        `Published tool name "${name}" is used by more than one live workflow — none of them is offered`,
      );
    }
    return offered;
  }
}
