import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import type { ApiScope } from '../../auth/scopes';
import { validateForSave } from '../../compose/author-validation';
import { ComposeCatalogService } from '../../compose/compose-catalog.service';
import { WorkflowAccessService } from '../../workflows/workflow-access.service';
import { judgedIn } from '../judged-in';
import type { McpCallContext, McpTool } from '../mcp-tool';

const Input = z.object({
  workflow_ir: z.record(z.string(), z.unknown()).describe('The document to check. Nothing is saved.'),
  workflow_id: z
    .string()
    .optional()
    .describe(
      "The workflow this document belongs to. Pass it whenever you have it — without it a self-referential sub-workflow call cannot be detected, and the document would still be refused at commit; with it, the document is judged in that workflow's workspace, as a commit judges it.",
    ),
});

/** One thing wrong with a document, as the author gate names it. */
export const ValidationIssue = z.object({
  code: z.string(),
  message: z.string(),
  node_id: z.string().optional(),
  node_name: z.string().optional(),
  node_type: z.string().optional(),
});

const Output = z.object({
  valid: z.boolean().describe('False when a commit would be refused.'),
  errors: z.array(ValidationIssue).describe('Blocking: fix every one of these before committing.'),
  warnings: z
    .array(ValidationIssue)
    .describe('Advisory: real problems the engine tolerates, so they never block a commit.'),
  ref_warnings: z.array(z.string()).describe('Data references that will not resolve at run time.'),
  unconfigured_connections: z
    .array(
      z.object({
        node_id: z.string(),
        node_name: z.string(),
        node_type: z.string(),
        auth: z.string(),
      }),
    )
    .describe(
      "Steps needing an account that choose none. Each runs as the runner's only active account for its app (a test, an editor run; only one-click accounts count for a step that runs only through one-click sign-in) or as its environment's account once promoted, and fails naming itself when there is none or several — set parameters.connectionId from orchestr_list_connections only to pin a Default run to one account.",
    ),
});

@Injectable()
export class ValidateTool implements McpTool {
  readonly name = 'orchestr_validate';
  readonly scope: ApiScope = 'workflow:read';
  readonly openToTeamKeys = true;
  readonly title = 'Validate a workflow document';
  readonly description =
    'Will this document commit, compile and actually run? Returns blocking errors, advisory warnings, broken data references, and every step missing its connection. Persists nothing — call it before committing.';
  readonly inputSchema = Input;
  readonly outputSchema = Output;
  readonly annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  constructor(
    private readonly catalog: ComposeCatalogService,
    private readonly access: WorkflowAccessService,
  ) {}

  async run(input: unknown, ctx: McpCallContext): Promise<z.infer<typeof Output>> {
    const { workflow_ir: ir, workflow_id: workflowId } = Input.parse(input);
    const facts = await this.catalog.authoringFacts(ir, await judgedIn(this.access, ctx, workflowId));
    const report = validateForSave(ir, facts, workflowId);
    return {
      valid: report.valid,
      errors: report.errors,
      warnings: report.warnings,
      ref_warnings: report.ref_warnings,
      unconfigured_connections: report.unconfigured_connections.map((req) => ({
        node_id: req.node_id,
        node_name: req.node_name,
        node_type: req.node_type,
        auth: req.auth,
      })),
    };
  }
}
