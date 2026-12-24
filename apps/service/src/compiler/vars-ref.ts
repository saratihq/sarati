import { DomainError } from '../common/domain-error';
import { cutText } from '../common/whole-json';
import {
  pieces,
  readingOf,
  textInPlan,
  unreadableText,
  variableInPlan,
  variableNamed,
} from '../runtime/reference-grammar';
import { findReferences, referencesIn, replaceReferences } from '../runtime/reference-scan';
import { VARS_NAME } from '../runtime/run-names';
import { VARS_ROOT } from '../runtime/variable-rules';

// A third brace or another `{{` may come before it, and `$varsity` is another name.
const MEANT = /(?:^\{?|\{\{)\s*\$vars(?![\w$-])/;
const LONGEST_SHOWN = 60;

/** The variable a `{{…}}` holding `content` names: `''` when it is meant to name one and doesn't, null for any other reference. */
function variableIn(content: string): string | null {
  const ref = content.trim();
  const name = variableNamed(ref);
  if (name !== null) return name;
  // The name a run keeps the values under is never one to write: alone, it would hand out all of them.
  const root = ref
    .split('.')
    .map((part) => part.trim())
    .find(Boolean);
  return MEANT.test(ref) || root === VARS_ROOT || root === VARS_NAME ? '' : null;
}

/** What `variableIn` answers for each alternative of a reference holding `content`; none for one a run fills in without reading a variable, as its `??` can't be read. */
function variablesOf(content: string): Array<string | null> {
  if (!content.includes('vars')) return [];
  const names = pieces(content).map(({ text }) => variableIn(text));
  return names[0] === null && (names.includes('') || readingOf(content).unreadable) ? [] : names;
}

/** What `variablesOf` answers for each reference in `value`, wherever it is nested, in order; what is no variable is left out. */
export function variablesIn(value: unknown): string[] {
  return [...referencesIn(value)]
    .flatMap(({ content }) => variablesOf(content))
    .filter((name) => name !== null);
}

/** `text` of `step` with each `{{$vars.<name>}}` as the run reads it; one that names no variable is refused. */
export function readFromRun(text: string, step: { id: string; name: string }): string {
  return replaceReferences(text, findReferences(text), ({ content }) => {
    const alternatives = pieces(content).map((piece) => piece.text.trim());
    const names = variablesOf(content);
    if (names.every((name) => name === null)) return `{{${textInPlan(content)}}}`;
    const { unreadable } = readingOf(content);
    if (unreadable && !names.includes('')) {
      throw new DomainError(unreadableText(step.name || step.id, content, unreadable), 400, {
        code: 'unreadable_reference',
        node_id: step.id,
      });
    }
    if (!names.includes('')) {
      return `{{${names.map((name, i) => (name === null ? alternatives[i] : variableInPlan(name))).join(' ?? ')}}}`;
    }
    const written = content.trim();
    const shown = written.length > LONGEST_SHOWN ? `${cutText(written, LONGEST_SHOWN)}…` : written;
    throw new DomainError(
      `"${step.name || step.id}" has {{${shown}}}, which names no variable. Write {{${VARS_ROOT}.name}}, with the variable's own name after the dot.`,
      400,
      { code: 'names_no_variable', node_id: step.id },
    );
  });
}
