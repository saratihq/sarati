import { cut, nameSaid } from '../common/said';
import { isRecord } from '../common/json-util';
import { type DagNode, type DagPlan, failureOf, isScopeStart } from './dag-plan';
import { childPlans } from './event-wait';
import { type LoopNames, meantWithSpaces, type PathPart, readingOf, stepsOnPath } from './reference-grammar';
import { itemRound, namesOfAnyLoop, TRIGGER_NAME } from './run-names';
import { VARS_ROOT } from './variable-rules';

/** How many of a reference's alternatives a refusal names. */
const MOST_READS = 5;

/** How a step's failure is handled: by a path of its own (`path`), or by a plan inside the step (`lane`). */
type Handled = 'path' | 'lane';

/** What a step reads that failed: the step, and what of it (`''` for the whole). */
export interface FailedRead {
  step: string;
  field: string;
}

/** Why a step fails that reads what a failed one never gave. */
export interface FailedReading {
  /** The step that reads, by name. */
  by: string;
  /** What it reads, in words. */
  reads: string;
  /** The reference it reads it in, with a value to use instead. */
  withFallback: string;
  /** Whether a `??` in that reference can't be read, which saving says of the reference itself. */
  misread: boolean;
  message: string;
}

/** What one step may read of the steps whose failure a path handled. */
export interface FailureReader {
  /** What `path` reads of a failed step, when that counts as no value. */
  failedOn(path: readonly PathPart[], outputs: Record<string, unknown>, alone: boolean): FailedRead | null;
  /** Why the step fails, having read `failed` in `written` and nothing else; null where that reads as nothing: in a plan whose failures are handled inside the step, as one a live version runs by. */
  refusal(failed: readonly FailedRead[], written: string): FailedReading | null;
}

/** Whether `output` is what a run keeps for a step that failed. */
const isFailure = (output: unknown): boolean => isRecord(output) && output.__errored === true;

class PlanFailures {
  private readonly handled = new Map<string, Handled>();
  private readonly handlers = new Set<string>();
  private readonly ids = new Set<string>();
  private readonly nodeNames = new Map<string, string>();
  private readonly loops = new Set<string>();
  private readonly items = new Set<string>();
  private readonly loopNames = new Set<string>();

  constructor(plan: DagPlan) {
    this.note(plan.nodes, false);
  }

  get any(): boolean {
    return this.handled.size > 0;
  }

  private note(nodes: readonly DagNode[], afterFailure: boolean): void {
    const fromStart = new Set<string>();
    for (const node of nodes) {
      this.ids.add(node.id);
      if (node.name) this.nodeNames.set(node.id, node.name);
      if (node.kind === 'forEach' || node.kind === 'while') this.loops.add(node.id);
      if (node.kind === 'forEach')
        for (const name of Object.keys(itemRound(node.itemVar))) this.items.add(name);
      if (node.kind === 'forEach' || node.kind === 'while')
        for (const name of namesOfAnyLoop(node.kind === 'forEach' ? node.itemVar : undefined))
          this.loopNames.add(name);
      if ('onErrorBranch' in node && node.onErrorBranch) this.handled.set(node.id, 'lane');
      for (const { source } of node.guards) {
        const failed = failureOf(source);
        if (failed !== null) this.handled.set(failed, 'path');
      }
      const reached =
        node.guards.length === 0 ||
        node.guards.some(({ source }) => isScopeStart(source) || fromStart.has(source));
      if (reached) fromStart.add(node.id);
      if (afterFailure || !reached) this.handlers.add(node.id);
      for (const child of childPlans(node)) this.note(child.nodes, afterFailure || !reached);
    }
  }

  readerFor(node: { id: string; name?: string }, within: string): FailureReader {
    const names: LoopNames = { loops: this.loops, items: this.items };
    const nameOf = (id: string): string => nameSaid(this.nodeNames.get(id) ?? id);
    return {
      failedOn: (path, outputs, alone) => {
        for (const part of stepsOnPath(path, names)) {
          const handled = this.handled.get(part.name);
          const at = path.indexOf(part) + 1;
          if (!handled || !isFailure(valueAt(path.slice(0, at), outputs))) continue;
          const rest = path.slice(at).map(({ name }) => name);
          if (rest[0] === 'error') return null;
          // An agent that failed may have left a part of its answer.
          const left = rest.length === 0 ? this.handlers.has(within) : valueAt(path, outputs) !== undefined;
          if (alone && (handled === 'lane' || left)) return null;
          return { step: part.name, field: rest.join('.') };
        }
        return null;
      },
      refusal: (failed, written) => {
        if (failed.every(({ step }) => this.handled.get(step) === 'lane')) return null;
        const by = nameSaid(node.name || node.id);
        const read = cut(written);
        const reads = failed
          .slice(0, MOST_READS)
          .map(({ step, field }) =>
            field ? `"${nameSaid(field)}" from "${nameOf(step)}"` : `"${nameOf(step)}"`,
          )
          .concat(failed.length > MOST_READS ? [`${failed.length - MOST_READS} more`] : [])
          .join(' and ');
        const instead = this.whyMisread(written, node.id);
        const fallback =
          failed.length > 1
            ? 'End with a fixed value, such as ?? "none", to say what to use then.'
            : `Write {{${read} ?? ...}} to say what to use then.`;
        return {
          by,
          reads,
          withFallback: `{{${read} ?? "none"}}`,
          misread: instead !== null,
          message: `"${by}" reads ${reads}, which failed. ${instead ?? fallback}`,
        };
      },
    };
  }

  /** What to change in `written`, of the step `by`, where a `??` in it can't be read; null where each can. */
  private whyMisread(written: string, by: string): string | null {
    const isKnown = (root: string): boolean =>
      root === TRIGGER_NAME ||
      root === VARS_ROOT ||
      this.loopNames.has(root) ||
      (root !== by && this.ids.has(root));
    const spaced = meantWithSpaces(written, isKnown);
    if (spaced !== null) return `Put a space on each side of ??: {{${cut(spaced)}}}`;
    return readingOf(written).unreadable ?? null;
  }
}

const failuresIn = new WeakMap<DagPlan, PlanFailures>();

/** What `node` of `plan` may read of a step whose failure is handled, `within` being the agent it is a tool of; undefined where none is. */
export function failureReader(
  plan: DagPlan,
  node: { id: string; name?: string },
  within = node.id,
): FailureReader | undefined {
  let failures = failuresIn.get(plan);
  if (!failures) failuresIn.set(plan, (failures = new PlanFailures(plan)));
  return failures.any ? failures.readerFor(node, within) : undefined;
}

/** What `path` leads to; undefined past its end. */
export function valueAt(path: readonly PathPart[], outputs: Record<string, unknown>): unknown {
  let current: unknown = outputs;
  for (const { name } of path) {
    if (current === null || current === undefined) return undefined;
    current = (current as Record<string, unknown>)[name];
  }
  return current;
}
