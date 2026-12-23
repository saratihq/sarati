import { DomainError } from '../common/domain-error';
import { findReferences, referencesIn, replaceReferences } from '../runtime/reference-scan';
import { VARS_NAME } from '../runtime/run-names';
import { VARIABLE_NAME_SHAPE } from '../runtime/variable-rules';

/** The reserved root of `{{$vars.<name>}}` — persisted in saved workflows, so renaming it is a data migration. */
export const VARS_ROOT = '$vars';

const NAMED = /^\$vars\s*\.\s*(\S+)$/;
// A third brace or another `{{` may come before it, and `$varsity` is another name.
const MEANT = /(?:^\{?|\{\{)\s*\$vars(?![\w$-])/;
const LONGEST_SHOWN = 60;

/** The variable a `{{…}}` holding `content` names: `''` when it is meant to name one and doesn't, null for any other reference. */
function variableIn(content: string): string | null {
  const ref = content.trim();
  const name = NAMED.exec(ref)?.[1];
  if (name !== undefined && VARIABLE_NAME_SHAPE.test(name)) return name;
  // The name a run keeps the values under is never one to write: alone, it would hand out all of them.
  const root = ref
    .split('.')
    .map((part) => part.trim())
    .find(Boolean);
  return MEANT.test(ref) || root === VARS_ROOT || root === VARS_NAME ? '' : null;
}

/** What `variableIn` answers for each reference in `value`, wherever it is nested, in order; other references are left out. */
export function variablesIn(value: unknown): string[] {
  return [...referencesIn(value)].map(({ content }) => variableIn(content)).filter((name) => name !== null);
}

/** `text` of `step` with each `{{$vars.<name>}}` as the run reads it; one that names no variable is refused. */
export function readFromRun(text: string, step: { id: string; name: string }): string {
  return replaceReferences(text, findReferences(text), ({ start, end, content }) => {
    const name = variableIn(content);
    if (name === null) return text.slice(start, end);
    if (name !== '') return `{{${VARS_NAME}.${name}}}`;
    const written = content.trim();
    const shown = written.length > LONGEST_SHOWN ? `${written.slice(0, LONGEST_SHOWN)}…` : written;
    throw new DomainError(
      `"${step.name || step.id}" has {{${shown}}}, which names no variable. Write {{${VARS_ROOT}.name}}, with the variable's own name after the dot.`,
      400,
      { code: 'names_no_variable', node_id: step.id },
    );
  });
}
