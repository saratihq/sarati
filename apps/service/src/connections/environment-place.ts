import type { EntityManager } from 'typeorm';

/** An environment as a message names it; in a personal workspace its reader is the only one who can put it right. */
export interface EnvironmentPlace {
  name: string;
  personal: boolean;
}

/** The environment as a message names it; null when there is no such environment. */
export async function environmentPlace(
  em: EntityManager,
  environmentId: string,
): Promise<EnvironmentPlace | null> {
  const rows: EnvironmentPlace[] = await em.query(
    `SELECT e.name, o.is_personal AS personal
       FROM environments e
       JOIN organizations o ON o.id = e.org_id
      WHERE e.id = $1`,
    [environmentId],
  );
  return rows[0] ?? null;
}
