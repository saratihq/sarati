import type { EntityManager } from 'typeorm';

import { DomainError } from '../common/domain-error';
import type { RunSource } from '../database/entities/runtime-run.entity';
import { rawQuery } from '../database/raw-query';

/** The `code` of every refusal to run a workflow because it is switched off. */
const WORKFLOW_OFF = 'workflow_off';

/** What starts a workflow without a person at it: its trigger, or a call from outside. A run by hand, a dry run and a branch test go on while it is off, and a call from another workflow is asked where it is made. */
const HELD_BY_THE_SWITCH: ReadonlySet<RunSource> = new Set<RunSource>(['trigger', 'webhook', 'mcp']);

/** The refusal of a workflow that is switched off, to whoever may know its name. */
export function switchedOff(name: string): DomainError {
  return new DomainError(
    `Workflow "${name}" is switched off, so nothing starts it until somebody switches it on again.`,
    409,
    { code: WORKFLOW_OFF },
  );
}

/** {@link switchedOff} for a webhook's or a chat's caller, who knows only its address: 404, as a sender that hears 409 or 5xx sends the same again. */
export function switchedOffAtTheDoor(): DomainError {
  return new DomainError('This workflow is switched off.', 404, { code: WORKFLOW_OFF });
}

/** Whether `err` refuses a run because its workflow is switched off. */
export function isSwitchedOff(err: unknown): err is DomainError {
  return err instanceof DomainError && err.details?.code === WORKFLOW_OFF;
}

/** Refuses runs being recorded in `tx` where the switch holds back what started them, or they run a failed one again, and their workflow is off, so none starts once it is, whatever its door read before (constitution row 37). */
export async function assertSwitchedOn(
  tx: EntityManager,
  runs: ReadonlyArray<{ workflowId?: string | null; source?: RunSource | null; againOf?: string | null }>,
): Promise<void> {
  const asked = runs.flatMap(({ workflowId, source, againOf }) =>
    workflowId && (againOf || (source && HELD_BY_THE_SWITCH.has(source))) ? [workflowId] : [],
  );
  if (asked.length === 0) return;
  const [off] = await rawQuery<{ name: string }>(
    tx,
    `SELECT name FROM workflows WHERE id = ANY($1::uuid[]) AND switched_off_at IS NOT NULL LIMIT 1`,
    [asked],
  );
  if (off) throw switchedOff(off.name);
}
