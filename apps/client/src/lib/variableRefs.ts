import type { Variable, VariableValue } from "@/api/variables";
import { pathsIn } from "./referenceGrammar";
import { VARIABLE_NAME } from "./variableValue";

/** The name a run keeps its variables under, in a reference and in a Code step. */
export const VARS_ROOT = "$vars";

export const variableRef = (name: string): string => `{{${VARS_ROOT}.${name}}}`;

/** The variables a `{{…}}` holding `content` names; null for a path under `$vars` that names none. */
export const variablesNamedIn = (content: string): (string | null)[] =>
  pathsIn(content)
    .filter(([root]) => root?.name === VARS_ROOT)
    .map(([, name, ...rest]) => (name && rest.length === 0 && VARIABLE_NAME.test(name.name) ? name.name : null));

/** The values a run outside any environment is given. */
export const givenByDefault = (variables: Variable[]): Record<string, VariableValue> =>
  Object.fromEntries(variables.flatMap(({ name, default_value }) => (default_value === null ? [] : [[name, default_value]])));

/** A variable's value in Default in a few words. */
export function defaultInWords({ default_value }: Variable): string {
  if (default_value === null) return "not set";
  return default_value === "" ? "(empty)" : String(default_value);
}
