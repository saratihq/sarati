import { cut, nameSaid } from '../common/said';
import { accountRefFields, accountRefText, isAccountRefField } from '../runtime/account-ref';
import {
  ID_SHAPE,
  isFixed,
  pieces,
  type Reading,
  readingOf,
  unreadableText,
} from '../runtime/reference-grammar';
import { referencesIn } from '../runtime/reference-scan';
import { itemRound, itemVarOf, TRIGGER_NAME, whileRound } from '../runtime/run-names';
import { VARS_ROOT } from '../runtime/variable-rules';
import { isTriggerNode } from './compile-ir';
import { valuesFilledIn } from './compile-ir-dag';
import { varsLeftAsText } from './vars-used';

/**
 * Save-time lint for native `{{ref}}` data references — a ref whose root doesn't exist, or points
 * at a step producing no output, would otherwise only fail at run time. It must mirror the
 * compiler/runtime scope rules exactly: `trigger` is seeded by the runtime, trigger nodes compile
 * away, IF/SWITCH produce no output, `$`-rooted refs are reserved, and loop body aliases are valid
 * scope names. Conservative by design — anything not clearly our syntax is skipped silently, since
 * a false warning trains users to ignore real ones.
 */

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
  return nodes
    .filter(
      (n): n is Omit<LintNode, 'name'> & { name?: unknown } =>
        n !== null &&
        typeof n === 'object' &&
        typeof (n as LintNode).id === 'string' &&
        typeof (n as LintNode).node_type === 'string' &&
        typeof (n as LintNode).parameters === 'object' &&
        (n as LintNode).parameters !== null,
    )
    .map((n) => ({ ...n, name: nameSaid(typeof n.name === 'string' && n.name ? n.name : n.id) }));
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
  const isKnown = (root: string): boolean =>
    root === TRIGGER_NAME || root === VARS_ROOT || loopBindings.has(root) || byId.has(root);

  for (const node of nodes) {
    if (!accountRefsWarnedElsewhere(node)) warnings.push(...lintAccountRefs(node));
    warnings.push(...lintVarsLeft(node, leftAsText.get(node.id)));
    // Trigger parameters configure the trigger; they are never resolved against the run scope.
    if (isTriggerNode(node)) continue;

    const { filled, instructions } = fieldsOf(node);
    warnings.push(...lintSpacing(node.name, filled, (root) => root !== node.id && isKnown(root)));
    for (const { ref, root, isFallback } of rootsIn(filled)) {
      if (!root || root.startsWith('$') || root === TRIGGER_NAME) continue;
      // A root that can be no step's id is not our syntax, but for one behind a `??`.
      if (!isFallback && !ID_SHAPE.test(root)) continue;
      if (loopBindings.has(root)) continue; // a loop body alias (item/…Index/loopRound/loopPrev)

      const dedupeKey = `${node.id}\0${root}`;
      if (seen.has(dedupeKey)) continue;

      const target = byId.get(root);
      let warning: string | null = null;
      if (!target) {
        const then = isFallback ? 'so it never gives a value' : 'the run would fail there';
        // Said once for each name in it, so never whole: one reference can hold thousands.
        warning = `"${node.name}" references {{${cut(ref)}}}, but no step "${cut(root)}" exists — ${then}`;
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

    warnings.push(...lintInstructions(node.name, instructions, (root) => root !== node.id && isKnown(root)));
  }
  return [...warnings, ...lintUnreadable(irDoc)];
}

/** What each alternative of each reference starts with; a fixed value names nothing. */
function rootsIn(filled: unknown): Array<{ ref: string; root: string; isFallback: boolean }> {
  return writtenIn(filled).flatMap(({ content, alternatives }) =>
    alternatives.flatMap((one, i) =>
      'fixed' in one ? [] : [{ ref: content.trim(), root: rootOf(one.text), isFallback: i > 0 }],
    ),
  );
}

/** A `??` without a space on each side is a part of a name; said only where what follows shows that it was meant to be one. */
function lintSpacing(name: string, filled: unknown, isKnown: (root: string) => boolean): string[] {
  const written = new Set(
    [...referencesIn(filled)].map(({ content }) => content).filter((content) => content.includes('??')),
  );
  return [...written].flatMap((content) => {
    const spaced = pieces(content)
      .map(({ text }, i) => (i > 0 && isFixed(text) ? text : spacedOut(text)).trim())
      .join(' ?? ');
    if (pieces(spaced).length === pieces(content).length) return [];
    const { alternatives, unreadable } = readingOf(spaced);
    const meant =
      !unreadable && alternatives.slice(1).every((one) => 'fixed' in one || isKnown(rootOf(one.text)));
    return meant
      ? [`"${name}" uses {{${content.trim()}}}. Put a space on each side of ??: {{${spaced}}}`]
      : [];
  });
}

// No pattern: one that begins with the spaces takes a time that grows with the square of their number.
const spacedOut = (text: string): string =>
  text
    .split('??')
    .map((part) => part.trim())
    .join(' ?? ');

/** Every reference in the values a run fills in for a step, in order; those of a compiled plan are read by `readingInPlan`. */
export function writtenIn(values: unknown, read = readingOf): Array<Reading & { content: string }> {
  return [...referencesIn(values)].map(({ content }) => ({ content, ...read(content) }));
}

/** The references whose `??` no run can read, where one fills them in. */
function lintUnreadable(irDoc: Record<string, unknown>): string[] {
  return valuesFilledIn(irDoc).flatMap(({ node, values }) => {
    const found = writtenIn(values).flatMap(({ content, unreadable }) =>
      unreadable ? [unreadableText(nameSaid(node.name || node.id), content, unreadable)] : [],
    );
    return [...new Set(found)];
  });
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
    .filter((field) => !isAccountRefField(field) && pieces(field).length === 1)
    .map(
      (field) =>
        `"${node.name}" uses ${accountRefText(field)}, but an account has only an email, handle, id and name`,
    );
}
