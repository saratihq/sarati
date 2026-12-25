import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import type { ApiScope } from '../../auth/scopes';
import { DiffService } from '../../workflows/diff.service';
import type { McpCallContext, McpTool } from '../mcp-tool';

const Input = z.object({
  workflow_id: z.uuid().describe('The workflow both versions belong to.'),
  from_version_id: z
    .uuid()
    .describe('Base version id. Version NUMBERS are per-branch and are never accepted here.'),
  to_version_id: z
    .uuid()
    .describe('Head version id. Version NUMBERS are per-branch and are never accepted here.'),
});

const Side = z.object({
  version_id: z.string(),
  version_number: z.number(),
  branch: z.string().nullable(),
  commit_message: z.string().nullable(),
});

const sideValue = (side: string) =>
  z.unknown().optional().describe(`Left out when the ${side} has no such key; null means the value is null.`);

/** What `renames` holds in every answer that describes a comparison. */
export const Renames = z
  .array(z.object({ old_id: z.string(), old_name: z.string(), new_id: z.string(), new_name: z.string() }))
  .describe(
    'Steps shown as renamed although the new version has them under another id: old_id is the step in the base, new_id the one in the head. A step renamed under its own id is only in node_changes.',
  );

const Output = z.object({
  workflow_id: z.string(),
  from: Side,
  to: Side,
  summary: z.string(),
  /** Field-level ops keyed by `(node_id, path)`; `path` is null for a whole-node add/remove. */
  node_changes: z.array(
    z.object({
      operation: z.string(),
      node_id: z.string(),
      node_name: z.string().nullable(),
      path: z
        .string()
        .nullable()
        .describe("Keys joined with dots; a key that holds a dot is written parameters.data['user.name']."),
      old_value: sideValue('base'),
      new_value: sideValue('head'),
    }),
  ),
  /** Connection ops keyed by the endpoint tuple incl. `port_type` — never by the edge id. */
  edge_changes: z.array(
    z.object({
      operation: z.string(),
      source_node_id: z.string(),
      source_port: z.number(),
      target_node_id: z.string(),
      target_port: z.number(),
      port_type: z.string(),
    }),
  ),
  settings_changes: z.array(
    z.object({
      path: z.string().nullable(),
      old_value: sideValue('base'),
      new_value: sideValue('head'),
    }),
  ),
  renames: Renames,
  variables_added: z
    .array(z.object({ name: z.string(), node_id: z.string(), node_name: z.string() }))
    .describe(
      'Workspace variables, {{$vars.name}}, that the head reads and neither the base nor their common version does, once for each step that reads one. The head goes live only in an environment where each has a value.',
    ),
  code_steps_with_variables: z
    .array(z.object({ node_id: z.string(), node_name: z.string() }))
    .describe(
      "The head's Code steps that mention $vars. Which variables one reads is not checked: it is in no other list, and the step fails where one it reads has no value.",
    ),
  /** Rename collapse is a display heuristic: it never feeds apply/merge, so never replay it as an edit. */
  renames_are_presentational: z.literal(true),
});

@Injectable()
export class DiffTool implements McpTool {
  readonly name = 'orchestr_diff';
  readonly scope: ApiScope = 'workflow:read';
  readonly openToTeamKeys = true;
  readonly title = 'Diff two versions';
  readonly description =
    'The field-level change set between two versions, keyed by node and path — never a text diff. Both sides are version ids: a version NUMBER means nothing without its branch, because numbers are per-branch. Connection changes are keyed by the endpoint tuple including port_type, so a main and an error edge between the same nodes are distinct.';
  readonly inputSchema = Input;
  readonly outputSchema = Output;
  readonly annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  constructor(private readonly diffs: DiffService) {}

  async run(input: unknown, ctx: McpCallContext): Promise<z.infer<typeof Output>> {
    const args = Input.parse(input);
    const changes = await this.diffs.getChangeSet(
      ctx.principal,
      args.workflow_id,
      { id: args.from_version_id },
      { id: args.to_version_id },
    );
    return { ...changes, renames_are_presentational: true };
  }
}
