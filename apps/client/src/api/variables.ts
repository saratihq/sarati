// ─── Variables API: one name and type a workspace's steps read as `{{$vars.name}}`, with a value of its own in each environment ───

import { ApiError, request } from "./client";

export type VariableType = "text" | "number" | "boolean";

/** A value that is set; an empty text is one. */
export type VariableValue = string | number | boolean;

export interface Variable {
  name: string;
  type: VariableType;
  /** What runs outside any environment read; null when it is not set. */
  default_value: VariableValue | null;
  /** By environment id; an environment where it is not set is left out. */
  values: Record<string, VariableValue>;
}

/** The values to change: null takes one away, and one left out stays as it is. */
export interface ValueChanges {
  default_value?: VariableValue | null;
  values?: Record<string, VariableValue | null>;
}

/** A workflow whose version live in an environment reads a variable. */
export interface VariableUser {
  workflow_id: string;
  workflow_name: string;
  environment: string;
}

/** A Code step that runs in an environment and mentions `$vars`: whether it reads a given variable nobody can tell. */
export interface LiveCodeStep {
  workflow_id: string;
  workflow_name: string;
  environment_id: string;
  environment: string;
  node_id: string;
  node_name: string;
}

/** The live Code steps no change or delete of a variable is refused for. */
export async function listLiveCodeSteps(): Promise<LiveCodeStep[]> {
  return (await request<{ code_steps: LiveCodeStep[] }>("/variables/code-steps")).code_steps;
}

/** A workspace's variables by name: `orgId`'s when given, else the active workspace's. */
export async function listVariables(orgId?: string): Promise<Variable[]> {
  const of = orgId ? { headers: { "X-Org-Id": orgId } } : undefined;
  return (await request<{ variables: Variable[] }>("/variables", of)).variables;
}

export function createVariable(name: string, type: VariableType, changes: ValueChanges): Promise<Variable> {
  return request("/variables", { method: "POST", body: JSON.stringify({ name, type, ...changes }) });
}

export function changeVariable(name: string, changes: ValueChanges): Promise<Variable> {
  return request(`/variables/${encodeURIComponent(name)}`, { method: "PATCH", body: JSON.stringify(changes) });
}

export async function deleteVariable(name: string): Promise<void> {
  await request(`/variables/${encodeURIComponent(name)}`, { method: "DELETE" });
}

/** The workflows for whose sake `e` refuses to take a variable or its value away; none when it refuses something else. */
export function usersOf(e: unknown): VariableUser[] {
  if (!(e instanceof ApiError) || e.code !== "variable_in_use") return [];
  return (e.body as { used_by?: VariableUser[] }).used_by ?? [];
}
