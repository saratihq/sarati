import type { StepSaid } from "@/api/environments";
import type { LiveCodeStep } from "@/api/variables";

const NAMED = 3;
const UNCHECKED = "Code steps aren't checked.";

function listed(names: string[]): string {
  const more = names.length - NAMED;
  if (more > 0) return `${names.slice(0, NAMED).join(", ")} and ${more} more`;
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** What is said of a version's Code steps that mention `$vars`, since nobody can tell which names those read; null with none. */
export function codeStepsUnchecked(steps: StepSaid[], environment?: string): string | null {
  if (steps.length === 0) return null;
  const [reads, fails] = steps.length === 1 ? ["reads", "fails"] : ["read", "fail"];
  const where = environment ? `if one has no value in ${environment}` : "where one has no value";
  return `${UNCHECKED} ${listed(steps.map((step) => `“${step.node_name}”`))} ${reads} variables, and ${fails} ${where}.`;
}

/** The same before a variable or its value is taken away; null with no live Code step that could read it, and without their names when they couldn't be loaded. */
export function takenFromCodeSteps(steps: LiveCodeStep[] | "failed"): string | null {
  const said = `${UNCHECKED} One that reads it fails from then on.`;
  if (steps === "failed") return said;
  const names = [...new Map(steps.map((step) => [`${step.workflow_id} ${step.node_id}`, `“${step.node_name}” in ${step.workflow_name}`])).values()];
  return names.length === 0 ? null : `${said} ${listed(names)} ${names.length === 1 ? "reads" : "read"} variables.`;
}
