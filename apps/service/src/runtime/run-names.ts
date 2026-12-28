import { isRecord } from '../common/json-util';
import {
  type DagForEachNode,
  type DagNode,
  type DagPlan,
  type DagWhileNode,
  failureOf,
  isScopeStart,
} from './dag-plan';
import { childPlans, planAncestors } from './event-wait';
import { MAX_PLAN_STEPS } from './plan-size';
import type { VariableValue } from './variable-rules';

/** The name every run keeps its trigger's data under, beside each step's output under the step's id. */
export const TRIGGER_NAME = 'trigger';

/** The name every run keeps its workflow's variables under — persisted in plans and in runs in progress. No step and no loop's item can have it. */
export const VARS_NAME = 'vars$';

/** What a run holds without its variables, which are no part of its outputs; `scope` itself when it has none. */
export function withoutVariables(scope: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(scope, VARS_NAME)) return scope;
  const rest = { ...scope };
  delete rest[VARS_NAME];
  return rest;
}

/** What a run starts with: `scope`, with `values` as its variables and no others. */
export function withVariables(
  scope: Record<string, unknown> | undefined,
  values: Record<string, unknown>,
): Record<string, unknown> {
  return { ...withoutVariables(scope ?? {}), [VARS_NAME]: values };
}

/** The variables a run holds, by name; none when it was given none. */
export function heldVariables(scope: Record<string, unknown>): Record<string, VariableValue> {
  const held = Object.hasOwn(scope, VARS_NAME) ? scope[VARS_NAME] : null;
  return isRecord(held) ? (held as Record<string, VariableValue>) : {};
}

/** Whether a called run of `plan` is given its caller's variables: it reads one, or calls a workflow that they are passed on to. */
export function takesVariables(plan: DagPlan): boolean {
  return plan.vars !== undefined || plan.allVars === true || callsAnother(plan);
}

/** Whether a step of `plan`, or a tool of an AI Agent in it, runs another workflow. */
export function callsAnother(plan: DagPlan): boolean {
  return plan.nodes.some(
    (node) =>
      node.kind === 'callWorkflow' ||
      (node.kind === 'agent' && node.tools.some((tool) => tool.kind === 'workflow')) ||
      childPlans(node).some(callsAnother),
  );
}

const DEFAULT_ITEM_VAR = 'item';

/** What a loop over items calls its current item. */
export function itemVarOf(parameters: Record<string, unknown>): string {
  const raw = parameters.item_var;
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : DEFAULT_ITEM_VAR;
}

/** What one round of a loop over items fills in for its steps. */
export function itemRound(itemVar: string, item?: unknown, index?: number): Record<string, unknown> {
  return { [itemVar]: item, [`${itemVar}Index`]: index };
}

/** What one round of a while loop fills in for its steps, beside its earlier rounds under its own id. */
export function whileRound(round?: number, previous?: unknown): Record<string, unknown> {
  return { loopRound: round, loopPrev: previous };
}

/** Every name a loop may fill in, whichever kind it is. */
export const namesOfAnyLoop = (itemVar = DEFAULT_ITEM_VAR): string[] =>
  Object.keys({ ...itemRound(itemVar), ...whileRound() });

/** The names a document's node fills in for the steps inside it: a loop's, by its mode; none for any other. */
export function namesFilledInBy(node: { node_type: string; parameters?: unknown }): string[] {
  if (node.node_type !== 'orchestr:loop' || !isRecord(node.parameters)) return [];
  return Object.keys(node.parameters.mode === 'while' ? whileRound() : itemRound(itemVarOf(node.parameters)));
}

const namesOfLoop = (loop: DagForEachNode | DagWhileNode): string[] =>
  Object.keys(loop.kind === 'forEach' ? itemRound(loop.itemVar) : whileRound());

/** A step whose id is also a name the run fills in: `by` the trigger (null) or a loop's id. */
export interface NameClash {
  id: string;
  by: string | null;
  /** `fails`: no run gets past the step. `replaces`: it may overwrite what the run filled in. `hidden`: the loop's own steps can't read its output. */
  effect: 'fails' | 'replaces' | 'hidden';
}

const REPLACE_IT =
  'Replace it with a copy (copy, paste, connect, delete the old one): a copy gets an id of its own. Then pick its data again in the steps that read it.';

/** Why the clash matters and the way out of it, for a person; `nameOf` gives a step's name for its id. */
export function clashMessage({ id, by, effect }: NameClash, nameOf: (id: string) => string): string {
  const step = `"${nameOf(id)}"`;
  const filler =
    by === null
      ? "the name every run keeps the trigger's data under"
      : `a name the loop "${nameOf(by)}" fills in itself`;
  if (effect === 'fails') return `${step} can't run, because its id, "${id}", is ${filler}. ${REPLACE_IT}`;
  if (effect === 'replaces') {
    return `${step} has the id "${id}", ${filler}, so the steps after it may not find what belongs there. ${REPLACE_IT}`;
  }
  return `Inside the loop "${nameOf(by ?? '')}", {{${id}}} is what the loop fills in, not the output of ${step}, because that step's id is "${id}" too. ${REPLACE_IT}`;
}

const FAILS: ReadonlySet<DagNode['kind']> = new Set([
  'action',
  'code',
  'agent',
  'callWorkflow',
  'reply',
  'waitForEvent',
]);
const NO_OUTPUT: ReadonlySet<DagNode['kind']> = new Set(['if', 'switch', 'delay', 'parallel']);

/** Every step of `plan` whose id is a name its run fills in too, each once. */
export function nameClashes(plan: DagPlan): NameClash[] {
  const clashes: Clashes = { found: new Map(), stepsLeft: MAX_PLAN_STEPS };
  collect(plan, new Map([[TRIGGER_NAME, null]]), () => false, clashes);
  return [...clashes.found.values()];
}

/** Why no run of `plan` gets past the step `id`, where a name the run fills in is the reason; it names steps by id, as a plan holds no names. */
export function whyStepFails(plan: DagPlan, id: string): string | null {
  const clash = nameClashes(plan).find((found) => found.id === id && found.effect === 'fails');
  return clash ? clashMessage(clash, (step) => step) : null;
}

/** Whether every run of `plan` its trigger starts fails, because it always reaches a step called `trigger`; false where in doubt. */
export function neverFinishes(plan: DagPlan): boolean {
  // An error lane can end a run well before it gets there.
  if (hasErrorLane(plan)) return false;
  const handled = new Set(plan.nodes.flatMap(({ guards }) => guards.map(({ source }) => failureOf(source))));
  const sure = new Set<string>();
  // Those a failure that is handled may leave out.
  const cuttable = new Set<string>();
  // A plan lists each step after the ones it follows.
  for (const { id, kind, guards } of plan.nodes) {
    if (guards.some(({ source }) => handled.has(source) || cuttable.has(source))) {
      cuttable.add(id);
      continue;
    }
    if (guards.length > 0 && !guards.some(({ source }) => sure.has(source))) continue;
    if (id === TRIGGER_NAME && FAILS.has(kind)) return true;
    if (isScopeStart(id) || (kind !== 'if' && kind !== 'switch')) sure.add(id);
  }
  return false;
}

/** Whether a step of the plan, or of one inside it, has an error lane, which ends the run once it ran. */
export const hasErrorLane = (plan: DagPlan): boolean =>
  plan.nodes.some(
    (node) => ('onErrorBranch' in node && node.onErrorBranch) || childPlans(node).some(hasErrorLane),
  );

/** What is found so far. A plan of more steps than are left can't be saved or run, so the rest of it is not read. */
interface Clashes {
  found: Map<string, NameClash>;
  stepsLeft: number;
}

/** Whether a step's output is there to read at one place of the plan. */
type Readable = (id: string) => boolean;

function collect(
  plan: DagPlan,
  filledIn: ReadonlyMap<string, string | null>,
  outside: Readable,
  clashes: Clashes,
): void {
  clashes.stepsLeft -= plan.nodes.length;
  if (clashes.stepsLeft < 0) return;
  let ancestors: ReturnType<typeof planAncestors> | undefined;
  const readableAt =
    (at: number): Readable =>
    (id) => {
      const source = plan.nodes.findIndex((node) => node.id === id && !NO_OUTPUT.has(node.kind));
      if (source < 0) return outside(id);
      ancestors ??= planAncestors(plan);
      return ancestors[at]!.has(source) || outside(id);
    };
  const add = (clash: NameClash): void => {
    if (!clashes.found.has(clash.id)) clashes.found.set(clash.id, clash);
  };

  plan.nodes.forEach((node, at) => {
    const by = filledIn.get(node.id);
    if (by !== undefined) add({ id: node.id, by, effect: FAILS.has(node.kind) ? 'fails' : 'replaces' });
    const readable = readableAt(at);
    if (node.kind === 'forEach' || node.kind === 'while') {
      const names = namesOfLoop(node);
      for (const id of names) if (readable(id)) add({ id, by: node.id, effect: 'hidden' });
      const inside = new Map([...filledIn, ...names.map((name) => [name, node.id] as const)]);
      collect(node.body, inside, readable, clashes);
    }
    if (node.kind === 'parallel') {
      for (const branch of node.branches) collect(branch, filledIn, readable, clashes);
    }
    if ('onErrorBranch' in node && node.onErrorBranch) {
      collect(node.onErrorBranch, filledIn, (id) => id === node.id || readable(id), clashes);
    }
  });
}
