import type { EntityManager } from 'typeorm';

import { rawMutate } from '../database/raw-query';

/** The event that records a change of a variable's value in one environment, or the variable's deletion. */
export const VALUE_CHANGED = 'environment.value_changed';

/** Takes the old and new values out of the records of a workspace's variables, `name`'s or all of them; who changed what, and when, stays. */
export async function forgetRecordedValues(em: EntityManager, orgId: string, name?: string): Promise<void> {
  await rawMutate(
    em,
    `UPDATE domain_events SET payload = (payload::jsonb - 'from' - 'to')::json
      WHERE org_id = $1 AND type = $2 AND ($3::text IS NULL OR subject_id = $3)`,
    [orgId, VALUE_CHANGED, name ?? null],
  );
}
