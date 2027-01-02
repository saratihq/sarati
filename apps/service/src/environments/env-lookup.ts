import type { EntityManager } from 'typeorm';

import { DomainError } from '../common/domain-error';
import { EnvironmentEntity } from '../database/entities/environment.entity';
import { admitEnvName, canonicalEnvName } from './env-name';

/** How an environment row is held until its caller commits: FOR SHARE where what it runs moves, FOR NO KEY UPDATE where that must stand still. */
export type EnvironmentLock = 'pessimistic_read' | 'for_no_key_update' | 'for_key_share';

/** The org's environment by canonicalized name, or null. */
export function findEnvironmentByName(
  em: EntityManager,
  orgId: string,
  rawName: string,
  lock?: EnvironmentLock,
): Promise<EnvironmentEntity | null> {
  const query = em
    .createQueryBuilder(EnvironmentEntity, 'e')
    .where('e.org_id = :orgId', { orgId })
    .andWhere('lower(e.name) = :name', { name: canonicalEnvName(rawName) });
  return (lock ? query.setLock(lock) : query).getOne();
}

/** {@link findEnvironmentByName}, refusing 404 when the workspace has no environment of that name (a reserved name says why); never creates one. */
export async function environmentByName(
  em: EntityManager,
  orgId: string,
  rawName: string,
  lock?: EnvironmentLock,
): Promise<EnvironmentEntity> {
  const env = await findEnvironmentByName(em, orgId, rawName, lock);
  if (env) return env;
  const name = canonicalEnvName(rawName);
  const admitted = admitEnvName(name);
  throw new DomainError(
    'refusal' in admitted
      ? admitted.refusal
      : `This workspace has no environment named '${name}' — create it under Integrations → Environments first`,
    404,
    { code: 'environment_not_found' },
  );
}
