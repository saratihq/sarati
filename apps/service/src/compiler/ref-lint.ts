import { accountRefFields, accountRefText, isAccountRefField } from '../runtime/account-ref';
import { referencesIn } from '../runtime/reference-scan';
import { itemRound, itemVarOf, TRIGGER_NAME, whileRound } from '../runtime/run-names';
import { isTriggerNode } from './compile-ir';
import { VARS_ROOT } from './vars-ref';
import { varsLeftAsText } from './vars-used';

/**
 * Save-time lint for native `{{ref}}` data references — a ref whose root doesn't exist, or points
 * at a step producing no output, would otherwise only fail at run time. It must mirror the
 * compiler/runtime scope rules exactly: `trigger` is seeded by the runtime, trigger nodes compile
 * away, IF/SWITCH produce no output, `$`-rooted refs are reserved, and loop body aliases are valid
 * scope names. Conservative by design — anything not clearly our syntax is skipped silently, since
 * a false warning trains users to ignore real ones.
 */

// A native ref root is a bare id-ish token; anything else is not our syntax and is skipped.
const REF_ROOT = /^[\w-]+$/;

// Control nodes that ROUTE: they write no output, so a `{{<id>.…}}` ref to one never resolves.
const NO_OUTPUT_TYPES = new Set(['orchestr:if', 'orchestr:switch']);

interface LintNode {
  id: string;
  name: string;
  node_type: string;
  parameters: Record<string, unknown>;
}

function lintableNodes(irDoc: Record<string, unknown>): LintNode[] {
  const nodes = irDoc.nodes;
  if (!Array.isArray(nodes)) return [];
  return nodes.filter(
    (n): n is LintNode =>
      n !== null &&
      typeof n === 'object' &&
      typeof (n as LintNode).id === 'string' &&
      typeof (n as LintNode).name === 'string' &&
      typeof (n as LintNode).node_type === 'string' &&
      typeof (n as LintNode).parameters === 'object' &&
      (n as LintNode).parameters !== null,
  );
}

/**
 * The scope aliases every loop node injects into its body — a ref to one is a valid alias, not an
 * unknown step. Reserved whenever ANY loop exists rather than body-scoped: the conservative direction.
 */
function collectLoopBindings(nodes: LintNode[]): Set<string> {
  const bindings = new Set<string>();
  for (const n of nodes) {
    if (n.node_type !== 'orchestr:loop') continue;
    for (const name of Object.keys({ ...itemRound(itemVarOf(n.parameters)), ...whileRound() }))
      bindings.add(name);
  }
  return bindings;
}

/** Lint one IR document's data refs into human sentences; the commit still succeeds. A node `accountRefsWarnedElsewhere` matches gets no `{{$account…}}` warning here. */
export function lintDataRefs(
  irDoc: Record<string, unknown>,
  accountRefsWarnedElsewhere: (node: LintNode) => boolean = () => false,
): string[] {
  const nodes = lintableNodes(irDoc);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const loopBindings = collectLoopBindings(nodes);
  const leftAsText = varsLeftAsText(irDoc);
  const warnings: string[] = [];
  const seen = new Set<string>();

  for (const node of nodes) {
    if (!accountRefsWarnedElsewhere(node)) warnings.push(...lintAccountRefs(node));
    warnings.push(...lintVarsLeft(node, leftAsText.get(node.id)));
    // Trigger parameters configure the trigger; they are never resolved against the run scope.
    if (isTriggerNode(node)) continue;

    const { filled, instructions } = fieldsOf(node);
    for (const { content } of referencesIn(filled)) {
      const ref = content.trim();
      const root = rootOf(ref);
      if (!root || root.startsWith('$') || root === TRIGGER_NAME) continue;
      if (!REF_ROOT.test(root)) continue;
      if (loopBindings.has(root)) continue; // a loop body alias (item/…Index/loopRound/loopPrev)

      const dedupeKey = `${node.id}\0${root}`;
      if (seen.has(dedupeKey)) continue;

      const target = byId.get(root);
      let warning: string | null = null;
      if (!target) {
        warning = `"${node.name}" references {{${ref}}}, but no step "${root}" exists — the run would fail there`;
      } else if (isTriggerNode(target)) {
        warning = `"${node.name}" references the trigger step by id — use {{trigger.…}} instead`;
      } else if (target.id === node.id) {
        warning = `"${node.name}" references its own output, which doesn't exist yet when it runs`;
      } else if (NO_OUTPUT_TYPES.has(target.node_type)) {
        warning = `"${node.name}" references "${target.name}", which produces no output — reference a step before it`;
      }
      if (warning) {
        seen.add(dedupeKey);
        warnings.push(warning);
      }
    }

    const isKnown = (root: string): boolean =>
      root === TRIGGER_NAME ||
      root === VARS_ROOT ||
      loopBindings.has(root) ||
      (byId.has(root) && root !== node.id);
    warnings.push(...lintInstructions(node.name, instructions, isKnown));
  }
  return warnings;
}

// Braces around no known name are the author's own text, such as a template the instructions talk about.
function lintInstructions(name: string, instructions: unknown, isKnown: (root: string) => boolean): string[] {
  for (const { content } of referencesIn(instructions)) {
    if (!isKnown(rootOf(content))) continue;
    return [
      `"${name}" has {{${content.trim()}}} in its system prompt, where references are not filled in — put it in "Task / user message" instead`,
    ];
  }
  return [];
}

/** `{{$vars…}}` where a step fills nothing in; an AI step's instructions have a warning of their own. */
function lintVarsLeft(node: LintNode, ref: string | undefined): string[] {
  if (ref === undefined || node.node_type === 'orchestr:agent') return [];
  const where = isTriggerNode(node) ? "a trigger's settings are" : 'the field it is in is';
  return [`"${node.name}" uses ${ref}, but ${where} never filled in — write the value itself there`];
}

const rootOf = (ref: string): string => ref.split('.')[0]?.trim() ?? '';

/** A step's fields apart from an AI step's instructions, which go to its model exactly as they are written. */
function fieldsOf(node: LintNode): { filled: unknown; instructions?: unknown } {
  if (node.node_type !== 'orchestr:agent') return { filled: node.parameters };
  const { system_prompt: instructions, ...filled } = node.parameters;
  return { filled, instructions };
}

// What to do instead, by step type.
const ACCOUNT_REF_ELSEWHERE: Record<string, string | undefined> = {
  'orchestr:agent': ' — write the value itself, or use it in a separate app step',
  'orchestr:call_workflow': ' — use it in the app step of the workflow it calls',
};

/** `{{$account…}}` is filled only on an app step, and only with a field an account has; which account is its run's to decide. */
function lintAccountRefs(node: LintNode): string[] {
  const fields = [...new Set(accountRefFields(node.parameters))];
  if (fields.length === 0) return [];
  if (isTriggerNode(node) || node.node_type.startsWith('orchestr:')) {
    const ref = accountRefText(fields[0] ?? '');
    const instead = ACCOUNT_REF_ELSEWHERE[node.node_type] ?? '';
    return [
      `"${node.name}" uses ${ref}, but only an app step that runs as a connected account can${instead}`,
    ];
  }
  return fields
    .filter((field) => !isAccountRefField(field))
    .map(
      (field) =>
        `"${node.name}" uses ${accountRefText(field)}, but an account has only an email, handle, id and name`,
    );
}
