import { createHash } from 'node:crypto';

import { DomainError } from '../common/domain-error';
import type { RuntimeStepKind } from '../database/entities/runtime-run.entity';
import { type EventWait, ForwardingDurableStep, type ParkHooks, type Pause } from '../providers/durable-step';
import type { DurableStep } from '../providers/durable-step';
import { PARK_DELAY_ABOVE_MS } from './timer-wait';
import { heldVariables, withVariables } from './run-names';
import type { VariableValue } from './variable-rules';
import type { Sent } from './what-was-sent';

/** What a step's op came to: what it returned, or the failure the run went on from, `sent` absent where some of what it sent may have worked. */
export type TakenOp =
  | { output: unknown }
  | { error: { message: string; status?: number; details?: Record<string, unknown>; sent?: Sent } };

/** A step an earlier run left unfinished, as the run that goes on from there runs it again. */
export interface BegunBefore {
  kind: RuntimeStepKind;
  /** What is known of what every run before this one sent for it; null where some of it may have worked. */
  sent: Sent | null;
  /** The key its first request went out with, and what it was filled in with: the same request goes out with the same key. */
  request?: { key: string; fields: string };
}

/** A failure an earlier run went on from. */
export interface FailureOver {
  /** What is known of what every run sent for the step; null where some of it may have worked. */
  sent: Sent | null;
  /** What it failed with, where that was before it did anything, so that none of its ops can say it. */
  said?: string;
}

/** A step an earlier run finished. */
export interface StepOver {
  kind: RuntimeStepKind;
  /** Set where it failed and the run went on. */
  failed?: FailureOver;
}

/** What a run takes over from the run it goes on from; plain data, kept in the run's durable arguments. */
export interface TakenOver {
  /** The run it goes on from, and before it each one that one went on from. */
  runs: string[];
  /** What each op came to, by its step's key, an agent's turn or call included, or by {@link waitOp} or {@link delayOp}. A call of an agent that is over holds what the agent was given. */
  ops: Record<string, TakenOp>;
  /** The output each If and Switch left by, and whether each round of a While was followed by another (0) or the last (1), by key. */
  routes: Record<string, number>;
  /** The Ifs and Switches decided anew that have steps taken over behind them: the output those stand behind, and the router's name. */
  held?: Record<string, { port: number; name: string }>;
  /** The variables the loops over items made their lists with, by key as a place in `vars`: a loop that had begun goes over the same list. */
  loops?: Record<string, number>;
  vars?: Array<Record<string, VariableValue>>;
  /** The steps that are over, by key. */
  steps: Record<string, StepOver>;
  /** The steps that had begun and run again, by key. */
  begun: Record<string, BegunBefore>;
  /** What each of those steps is called that the run's own version doesn't have, by id. */
  names?: Record<string, string>;
}

/** The op an event a wait took is kept under. */
export const waitOp = (stepKey: string): string => `wait|${stepKey}`;

/** The op the time a delay ended is kept under. */
export const delayOp = (stepKey: string): string => `deadline|${stepKey}`;

/** What a request to an app is made of, as one short text: the same for the same action, fields and account. */
export function fieldsOf(actionId: string, props: unknown, auth: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify([actionId, props ?? null, auth ?? null]) ?? '')
    .digest('hex');
}

const own = <T>(kept: Record<string, T> | undefined, key: string): T | undefined =>
  kept !== undefined && Object.hasOwn(kept, key) ? kept[key] : undefined;

/** What `taken` holds of the router or the While round `key`. */
export const routeTaken = (taken: TakenOver | undefined, key: string): number | undefined =>
  own(taken?.routes, key);

/** Whether an earlier run has the answer of the op `key`, so that nothing is asked for it again. */
export const hasAnswer = (taken: TakenOver | undefined, key: string): boolean =>
  own(taken?.ops, key) !== undefined;

/** What the op `key` returned in an earlier run; null where it failed there, or never was. */
export function outputTaken(taken: TakenOver | undefined, key: string): { value: unknown } | null {
  const op = own(taken?.ops, key);
  return op && 'output' in op ? { value: op.output } : null;
}

/** The step `key` as an earlier run finished it. */
export const stepOver = (taken: TakenOver | undefined, key: string): StepOver | undefined =>
  own(taken?.steps, key);

/** How many turns the AI Agent `key` had in an earlier run, the closing one it has once they are used up left out. */
export function turnsTaken(taken: TakenOver | undefined, key: string): number {
  let turns = 0;
  while (hasAnswer(taken, `${key}#${turns}:model`)) turns += 1;
  return turns;
}

/** What the step `key` failed with before it did anything, in an earlier run that went on from there. */
export const failedBefore = (taken: TakenOver | undefined, key: string): string | undefined =>
  stepOver(taken, key)?.failed?.said;

/** The output `key` has to leave by for the steps taken over behind it, where it is decided anew. */
export const routeHeld = (
  taken: TakenOver | undefined,
  key: string,
): { port: number; name: string } | undefined => own(taken?.held, key);

/** What the loop `key` makes its list with: `scope`, with the variables of the run it began in. */
export function listScope(
  taken: TakenOver | undefined,
  key: string,
  scope: Record<string, unknown>,
): Record<string, unknown> {
  const at = own(taken?.loops, key);
  const vars = at === undefined ? undefined : taken?.vars?.[at];
  return vars ? withVariables(scope, vars) : scope;
}

/** The loops of one run as the next takes them over, each set of variables kept once. */
export class LoopsBegun {
  readonly loops: Record<string, number> = {};
  readonly vars: Array<Record<string, VariableValue>> = [];

  /** The loop `key` made its list with the variables `scope` holds. */
  add(key: string, scope: Record<string, unknown>): void {
    const vars = heldVariables(scope);
    if (Object.keys(vars).length === 0) return;
    this.keep(key, vars);
  }

  /** The loops `taken` holds that this run never came to begin as they had. */
  carry(taken: TakenOver | undefined): void {
    for (const [key, at] of Object.entries(taken?.loops ?? {})) {
      const vars = taken?.vars?.[at];
      if (vars && !Object.hasOwn(this.loops, key)) this.keep(key, vars);
    }
  }

  private keep(key: string, vars: Record<string, VariableValue>): void {
    const at = this.vars.indexOf(vars);
    this.loops[key] = at < 0 ? this.vars.push(vars) - 1 : at;
  }
}

/** The key a request for the step goes out with: the one an earlier run sent, where that one got no answer and this one is the same. */
export function requestKey(
  taken: TakenOver | undefined,
  stepKey: string,
  fresh: string,
  fields: () => string,
): string {
  const before = own(taken?.begun, stepKey);
  if (before?.sent !== 'unanswered' || !before.request) return fresh;
  return before.request.fields === fields() ? before.request.key : fresh;
}

/** A run's substrate that answers what an earlier run already did from what it took over: nothing is run, charged or recorded again. */
export class TakenOverDurableStep extends ForwardingDurableStep {
  constructor(
    inner: DurableStep,
    private readonly planId: string,
    private readonly taken: TakenOver,
  ) {
    super(inner);
  }

  override run<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const done = own(this.taken.ops, name.slice(this.planId.length + 1));
    if (done === undefined) return this.inner.run(name, fn);
    return 'error' in done ? Promise.reject(failureOf(done.error)) : Promise.resolve(done.output as T);
  }

  override delay(pause: Pause, hooks: ParkHooks): Promise<Date | null> {
    const done = own(this.taken.ops, delayOp(pause.stepKey));
    if (done === undefined || 'error' in done) return this.inner.delay(pause, hooks);
    return Promise.resolve(pause.ms > PARK_DELAY_ABOVE_MS ? new Date(done.output as number) : null);
  }

  override waitForEvent<T = unknown>(wait: EventWait, hooks: ParkHooks): Promise<T | null> {
    const done = own(this.taken.ops, waitOp(wait.stepKey));
    if (done === undefined || 'error' in done) return this.inner.waitForEvent<T>(wait, hooks);
    return Promise.resolve((done.output ?? null) as T | null);
  }
}

function failureOf({
  message,
  status,
  details,
}: {
  message: string;
  status?: number;
  details?: Record<string, unknown>;
}): Error {
  return typeof status === 'number' ? new DomainError(message, status, details) : new Error(message);
}
