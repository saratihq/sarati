import { cut } from '../common/said';
import { accountRefFields, accountRefText, isAccountRefField } from '../runtime/account-ref';
import {
  ID_SHAPE,
  meantWithSpaces,
  pieces,
  type Reading,
  readingOf,
  unreadableText,
  usesText,
} from '../runtime/reference-grammar';
import { referencesIn } from '../runtime/reference-scan';
import { itemVarOf, namesOfAnyLoop, TRIGGER_NAME } from '../runtime/run-names';
import { VARS_ROOT } from '../runtime/variable-rules';
import { isTriggerNode } from './compile-ir';
import { calledSaid, type FilledIn, valuesFilledIn } from './compile-ir-dag';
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
export const NO_OUTPUT_TYPES: ReadonlySet<string> = new Set([
  'orchestr:if',
  'orchestr:switch',
  'orchestr:wait_for_duration',
]);

interface LintNode {
  id: string;
  name: string;
  node_type: string;
  parameters: Record<string, unknown>;
  /** The values in which a run fills references in. */
  filled: unknown[];
}

function lintableNodes(irDoc: Record<string, unknown>, steps: FilledIn[]): LintNode[] {
  const nodes = irDoc.nodes;
  if (!Array.isArray(nodes)) return [];
  const filled = new Map<unknown, unknown[]>(steps.map(({ node, values }) => [node, values]));
  return nodes
    .filter(
      (n): n is Omit<LintNode, 'name' | 'filled'> & { name?: unknown } =>
        n !== null &&
        typeof n === 'object' &&
        typeof (n as LintNode).id === 'string' &&
        typeof (n as LintNode).node_type === 'string' &&
        typeof (n as LintNode).parameters === 'object' &&
        (n as LintNode).parameters !== null,
    )
    .map((n) => ({
      ...n,
      name: calledSaid({ id: n.id, name: n.name }),
      filled: filled.get(n) ?? [],
    }));
}

/**
 * The scope aliases every loop node injects into its body — a ref to one is a valid alias, not an
 * unknown step. Reserved whenever ANY loop exists rather than body-scoped: the conservative direction.
 */
function collectLoopBindings(nodes: LintNode[]): Set<string> {
  const bindings = new Set<string>();
  for (const n of nodes) {
    if (n.node_type !== 'orchestr:loop') continue;
    for (const name of namesOfAnyLoop(itemVarOf(n.parameters))) bindings.add(name);
  }
  return bindings;
}

/** What is wrong with a data ref, as a human sentence, and the step it is in. */
export interface RefWarning {
  node_id: string;
  message: string;
}

/** Lint one IR document's data refs; the commit still succeeds. A node `accountRefsWarnedElsewhere` matches gets no `{{$account…}}` warning here; `steps` is what {@link valuesFilledIn} answers for it. */
export function lintDataRefs(
  irDoc: Record<string, unknown>,
  accountRefsWarnedElsewhere: (node: LintNode) => boolean = () => false,
  steps: FilledIn[] = valuesFilledIn(irDoc),
): RefWarning[] {
  const nodes = lintableNodes(irDoc, steps);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const loopBindings = collectLoopBindings(nodes);
  const leftAsText = varsLeftAsText(steps);
  const warnings: RefWarning[] = [];
  const seen = new Set<string>();
  const isKnown = (root: string): boolean =>
    root === TRIGGER_NAME || root === VARS_ROOT || loopBindings.has(root) || byId.has(root);

  for (const node of nodes) {
    const warn = (messages: string[]): void => {
      warnings.push(...messages.map((message) => ({ node_id: node.id, message })));
    };
    if (!accountRefsWarnedElsewhere(node)) warn(lintAccountRefs(node));
    const asWritten = isTriggerNode(node)
      ? []
      : lintAsWritten(node, byId, (root) => root !== node.id && isKnown(root));
    if (asWritten.length === 0) warn(lintVarsLeft(node, leftAsText.get(node.id)));
    // Trigger parameters configure the trigger; they are never resolved against the run scope.
    if (isTriggerNode(node)) continue;

    warn(lintSpacing(node.name, node.filled, (root) => root !== node.id && isKnown(root)));
    for (const { ref, root, isFallback } of rootsIn(node.filled)) {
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
        warn([warning]);
      }
    }

    warn(asWritten);
  }
  return [...warnings, ...lintUnreadable(steps)];
}

/** What the references in `values` start with: a step's id, or a name a run gives. */
export const rootsReadIn = (values: unknown): ReadonlySet<string> =>
  new Set(rootsIn(values).map(({ root }) => root));

/** What the references in `values` start with, but for what a `??` names: whether a step has returned something is asked of the first alone. */
export const rootsReadFirst = (values: unknown): ReadonlySet<string> =>
  new Set(rootsIn(values).flatMap(({ root, isFallback }) => (isFallback ? [] : [root])));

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
  return [...new Set([...referencesIn(filled)].map(({ content }) => content))].flatMap((content) => {
    const spaced = meantWithSpaces(content, isKnown);
    return spaced === null
      ? []
      : [`${usesText(name, content)}. Put a space on each side of ??: {{${cut(spaced)}}}`];
  });
}

/** Every reference in the values a run fills in for a step, in order; those of a compiled plan are read by `readingInPlan`. */
export function writtenIn(values: unknown, read = readingOf): Array<Reading & { content: string }> {
  return [...referencesIn(values)].map(({ content }) => ({ content, ...read(content) }));
}

/** The references whose `??` no run can read, where one fills them in. */
function lintUnreadable(steps: FilledIn[]): RefWarning[] {
  return steps.flatMap(({ node, values }) => {
    const found = writtenIn(values).flatMap(({ content, unreadable }) =>
      unreadable ? [unreadableText(calledSaid(node), content, unreadable)] : [],
    );
    return [...new Set(found)].map((message) => ({ node_id: node.id, message }));
  });
}

/** A step's text that a run takes exactly as it is written, and what to do about a reference in it. */
const AS_WRITTEN: Record<
  string,
  | {
      field: string;
      called: string;
      instead: (root: string, step: LintNode | undefined) => string;
      /** Whether braces around a name no step has are meant as a reference too. */
      ofAnyName?: boolean;
    }
  | undefined
> = {
  'orchestr:agent': {
    field: 'system_prompt',
    called: 'system prompt',
    instead: () => 'put it in "Task / user message" instead',
  },
  'orchestr:code': { field: 'code', called: 'code', instead: insteadInCode },
  'orchestr:wait_for_event': {
    field: 'topic',
    called: 'topic',
    instead: () => 'write the topic itself, as nobody can answer it under the value you meant',
    ofAnyName: true,
  },
};

// Braces around no known name are the author's own text, such as a template the text talks about.
function lintAsWritten(
  node: LintNode,
  byId: ReadonlyMap<string, LintNode>,
  isKnown: (root: string) => boolean,
): string[] {
  const text = AS_WRITTEN[node.node_type];
  const isMeant = (root: string): boolean => isKnown(root) || (!!text?.ofAnyName && ID_SHAPE.test(root));
  const meant = text && rootsIn(node.parameters[text.field]).find(({ root }) => isMeant(root));
  if (!meant) return [];
  return [
    `"${node.name}" has {{${cut(meant.ref)}}} in its ${text.called}, where references are not filled in — ${text.instead(meant.root, byId.get(meant.root))}`,
  ];
}

function insteadInCode(root: string, step: LintNode | undefined): string {
  if (step && NO_OUTPUT_TYPES.has(step.node_type))
    return `"${step.name}" produces no output, so read a step before it`;
  if (root === TRIGGER_NAME || (step && isTriggerNode(step))) return `write ${TRIGGER_NAME}… instead`;
  if (root === VARS_ROOT) return `write ${VARS_ROOT}… instead`;
  return `write steps${/^[A-Za-z_]\w*$/.test(root) ? `.${root}` : `[${JSON.stringify(root)}]`}… instead`;
}

/** `{{$vars…}}` where a step fills nothing in; an AI step's instructions have a warning of their own. */
function lintVarsLeft(node: LintNode, ref: string | undefined): string[] {
  if (ref === undefined || node.node_type === 'orchestr:agent') return [];
  const where = isTriggerNode(node) ? "a trigger's settings are" : 'the field it is in is';
  return [`"${node.name}" uses ${ref}, but ${where} never filled in — write the value itself there`];
}

const rootOf = (ref: string): string => ref.split('.')[0]?.trim() ?? '';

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
