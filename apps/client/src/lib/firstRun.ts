import { ApiError, listRuns } from "@/api/client";
import { getTemplate, type TemplateDetail, type TemplateFirstRun } from "@/api/templates";
import { findTriggerNode } from "@/lib/triggerKind";

type StepNode = Record<string, unknown>;

/** What Run does with the workflow on the canvas, as the template it came from tells it. */
export interface FirstRun {
  /** What it starts with; undefined for a start without anything, or once the template's own trigger is gone. */
  start?: Record<string, unknown>;
  begins?: TemplateFirstRun["begins"];
  /** The template's lines whose steps are still there. */
  does: TemplateFirstRun["does"];
  later?: string;
  /** There are steps the template didn't bring, which it can say nothing of. */
  addedSteps: boolean;
}

const templates = new Map<string, Promise<TemplateDetail | null>>();

/** The template of that slug, asked for once; null for one this release doesn't carry, whose workflows run as any other. */
export function templateOf(slug: string): Promise<TemplateDetail | null> {
  const asked = templates.get(slug);
  if (asked) return asked;
  const answer = getTemplate(slug).catch((e: unknown) => {
    if (e instanceof ApiError && e.status === 404) return null;
    templates.delete(slug);
    throw e;
  });
  templates.set(slug, answer);
  return answer;
}

const stepsOf = (doc: Record<string, unknown> | null): StepNode[] => (Array.isArray(doc?.nodes) ? (doc.nodes as StepNode[]) : []);

/** What a Run of `doc` says and starts with, given its template; null when that says nothing of it. */
export function firstRunOf(template: TemplateDetail | null, doc: Record<string, unknown> | null): FirstRun | null {
  const said = template?.first_run;
  if (!said) return null;
  const [brought, now] = [stepsOf(template.workflow), stepsOf(doc)];
  const same = (a: StepNode, b: StepNode) => a.id === b.id && a.node_type === b.node_type;
  const isThere = (step: StepNode | null | undefined) => !!step && now.some((n) => same(n, step));
  const trigger = findTriggerNode(now);
  return {
    ...(isThere(findTriggerNode(brought)) ? { start: said.start, begins: said.begins, later: said.later } : {}),
    does: said.does.filter((line) => isThere(brought.find((n) => n.id === line.node_id))),
    addedSteps: now.some((n) => n !== trigger && !brought.some((b) => same(n, b))),
  };
}

/** Whether this saved workflow ever ran for real, by hand or by its trigger; false when that can't be learned, so it is asked about once more. */
export async function hasRunForReal(workflowId: string): Promise<boolean> {
  try {
    return (await listRuns({ workflowId })).runs.some((run) => !run.dry_run);
  } catch {
    return false;
  }
}

/** The tab a sheet's range names, "Leads" in "Leads!A2:C"; null for cells alone. */
function tabOf(range: string): string | null {
  const named = /^(?:'((?:[^']|'')+)'|([^'!]+))!/.exec(range);
  if (named) return named[1]?.replaceAll("''", "'") ?? named[2]!;
  return /^\$?[A-Z]{0,3}\$?\d*:|^\$?[A-Z]{1,3}\$?\d+$/i.test(range) ? null : range;
}

/** The name in a field somebody typed, a sheet's tab for a range; null while it is empty or filled by an earlier step. */
export function typedName(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "" || value.includes("{{")) return null;
  return tabOf(value.trim());
}
