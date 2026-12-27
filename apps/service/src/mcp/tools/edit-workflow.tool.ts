import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import type { ApiScope } from '../../auth/scopes';
import { DomainError } from '../../common/domain-error';
import {
  applyOpsJudged,
  ApplyOpsError,
  emptyIr,
  MAX_OPS_PER_BATCH,
  parseOp,
  triggerTypesIn,
} from '../../compose/apply-ops';
import { ComposeCatalogService } from '../../compose/compose-catalog.service';
import type { WorkflowIR } from '../../ir/models';
import { WorkflowAccessService } from '../../workflows/workflow-access.service';
import { judgedIn } from '../judged-in';
import type { McpCallContext, McpTool } from '../mcp-tool';
import { ValidationIssue } from './validate.tool';

/**
 * The vocabulary lives in the description, not in the input schema: the MCP runtime rejects a
 * schema mismatch as a PROTOCOL error, while `parseOp` is the one parser both this tool and
 * `POST /api/compose/apply-ops` use — so every mistake comes back as actionable `ops[i] …` text.
 */
const OPS_DOC = [
  'The batch to apply, in order. Each op is an object with an "op" field:',
  '- add_node {node:{id, node_type, name?, parameters?}} — `id` is a stable identifier YOU choose (letters, digits, _ or -) and never change; `node_type` must be an exact "type" from orchestr_search_actions, of an action or of the one trigger the workflow starts with.',
  "- update_node {node_id, name?, node_type?, parameters?, metadata?} — `parameters` shallow-MERGES, so send only the keys you are setting. Renaming keeps the node id. Only the trigger node may change node_type (which replaces its parameters). A switch's default is always its last output, so when its number of cases changes, the answer names the wires to put right.",
  '- unset_parameters {node_id, keys:[…]} — remove those parameter keys; the only way to clear a field.',
  '- connect {source_node_id, target_node_id, source_port?, port_type?} — port_type "main" (default, the flow), "tool" (from an agent only: bind the target as its tool), or "error" (runs when the source throws). source_port picks the output a "main" edge leaves by: an if 0 (then) or 1 (else), a loop 0 (body) or 1 (after), a switch 0 to cases.length (its cases in order, then the default).',
  '- disconnect {source_node_id, target_node_id, source_port?, target_port?, port_type?} — remove ONE edge. An edge is identified by BOTH endpoints AND its lane and ports, so a "main" and an "error" edge between the same two nodes are different edges: name the port_type of the one you mean.',
  '- remove_node {node_id} — drops the node and every edge touching it. To REWIRE, use disconnect + connect: removing and re-adding a node destroys its identity, so the change reviews as an unrelated add and delete instead of a rewire.',
  "- set_meta {name?, description?} — names the DOCUMENT. It does NOT rename the workflow: committing this leaves the title in the user's workflow list unchanged.",
  `In a parameter, {{step_id.path}} reads what an earlier step gave. A step after an "error" edge that reads what the failed step may not have given says what to use instead, inside the same braces: {{get_price.price ?? "none"}}. After ?? comes another step's value (quote.price) or, as the last one, a number, a text in double quotes or a variable ($vars.price), with a space on each side of ??.`,
  `The batch is atomic — one bad op rejects all of them and names its index. Max ${MAX_OPS_PER_BATCH} ops per call.`,
].join('\n');

const Input = z.object({
  workflow_ir: z
    .record(z.string(), z.unknown())
    .describe(
      'The document to edit: a workflow document with nodes[] and edges[]. Pass what orchestr_get_workflow returned (its nodes and edges), what a previous orchestr_edit_workflow returned, or {"nodes":[],"edges":[]} to start from a blank graph.',
    ),
  ops: z.array(z.record(z.string(), z.unknown())).describe(OPS_DOC),
  workflow_id: z
    .string()
    .optional()
    .describe(
      "The workflow this document belongs to. Pass it whenever you have it — with it, the document is judged as that workflow's commit judges it: its trigger in that workspace, and a step that calls the workflow itself refused.",
    ),
});

const Output = z.object({
  workflow_ir: z
    .record(z.string(), z.unknown())
    .describe(
      'The edited document. NOTHING was saved — pass this to orchestr_validate to check it, then to orchestr_commit to write it to a branch.',
    ),
  applied: z.array(z.string()).describe('What each op did, in the order the ops were given.'),
  warnings: z
    .array(ValidationIssue)
    .describe(
      "What a commit would now warn of and would not have before these ops; orchestr_validate gives the older ones too. Put right what the ops got wrong; anything else is the person's to decide, so tell them and leave it.",
    ),
  ref_warnings: z
    .array(z.string())
    .describe('Data references that will not resolve at run time and are new with these ops.'),
  may_be_older: z
    .boolean()
    .describe(
      'True when the document did not compile before these ops: `warnings` may then hold some it already had.',
    ),
  older_warnings: z
    .string()
    .optional()
    .describe('How many warnings a commit would give besides these; left out when there are none.'),
  errors: z
    .array(ValidationIssue)
    .describe(
      'Why a commit would refuse the document as it is now, whichever edit brought it; empty when none would. Expected halfway through a change, and to be gone before you commit. While there is one, warnings may be missing.',
    ),
});

const olderRemain = (count: number): string =>
  `${count} older ${count === 1 ? 'warning remains' : 'warnings remain'}; orchestr_validate lists ${count === 1 ? 'it' : 'them'}.`;

/** An agent assembles a document from a read projection; fill only what it could not know. */
function toDocument(raw: Record<string, unknown>): WorkflowIR {
  if (!Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) {
    throw new DomainError(
      'workflow_ir must be a workflow document with nodes[] and edges[] arrays — build one from the nodes and edges orchestr_get_workflow returned, or pass {"nodes":[],"edges":[]} to start from a blank graph.',
      422,
    );
  }
  return { ...emptyIr(), ...raw };
}

@Injectable()
export class EditWorkflowTool implements McpTool {
  readonly name = 'orchestr_edit_workflow';
  readonly scope: ApiScope = 'workflow:write';
  readonly openToTeamKeys = true;
  readonly title = 'Edit a workflow document';
  readonly description =
    'Persists NOTHING: this returns the edited document and saves nothing — commit the result to save it. Applies a batch of graph operations (add, update, connect, disconnect, remove) to a workflow document and returns the new document, a line per op saying what it did, the warnings the ops brought, and why a commit would still refuse it, if it would. Positions are computed for you. Validate the result with orchestr_validate before committing it.';
  readonly inputSchema = Input;
  readonly outputSchema = Output;
  readonly annotations = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  readonly returnsDocument = true as const;

  constructor(
    private readonly catalog: ComposeCatalogService,
    private readonly access: WorkflowAccessService,
  ) {}

  async run(input: unknown, ctx: McpCallContext): Promise<z.infer<typeof Output>> {
    const { workflow_ir: raw, ops: rawOps, workflow_id: workflowId } = Input.parse(input);
    if (rawOps.length === 0) throw new DomainError('ops must contain at least one operation.', 422);
    if (rawOps.length > MAX_OPS_PER_BATCH) {
      throw new DomainError(
        `${rawOps.length} ops is more than one edit — send at most ${MAX_OPS_PER_BATCH} per call and commit in steps.`,
        422,
      );
    }
    const document = toDocument(raw);
    try {
      const ops = rawOps.map((op, index) => parseOp(op, index));
      const facts = await this.catalog.authoringFactsFor(
        triggerTypesIn(document, ops),
        await judgedIn(this.access, ctx, workflowId),
      );
      const judged = applyOpsJudged(document, ops, this.catalog.allowedTypes(), facts, { workflowId });
      const { ir, applied, warnings, ref_warnings, may_be_older, older_warnings: older, errors } = judged;
      return {
        workflow_ir: ir as unknown as Record<string, unknown>,
        applied,
        warnings,
        ref_warnings,
        may_be_older,
        ...(older > 0 ? { older_warnings: olderRemain(older) } : {}),
        errors,
      };
    } catch (err) {
      // The op-indexed message is the point: it tells the agent WHICH op to fix.
      if (err instanceof ApplyOpsError) throw new DomainError(err.message, 422);
      throw err;
    }
  }
}
