import type { EntityManager } from 'typeorm';

import { DomainError } from '../common/domain-error';
import { appName } from '../connections/app-name';
import type { EnvironmentEntity } from '../database/entities/environment.entity';
import { appNeedsOf } from './env-slot-preflight';
import { documentsOf, liveVersionsOf } from './live-versions';

/** How many workflows besides `workflowId` have a version live in `env` that needs an account for an app, by app; one that is switched off counts, since it runs as that account once it is on again. */
export async function othersUsing(
  em: EntityManager,
  env: EnvironmentEntity,
  workflowId: string,
): Promise<ReadonlyMap<string, number>> {
  const live = (await liveVersionsOf(em, env.orgId)).filter(
    (row) => row.environmentId === env.id && row.workflowId !== workflowId,
  );
  const documents = new Map((await documentsOf(em, live)).map(({ id, document }) => [id, document]));
  const users = new Map<string, number>();
  for (const { versionId } of live) {
    if (!versionId) continue;
    for (const { app } of await appNeedsOf(documents.get(versionId))) {
      users.set(app, (users.get(app) ?? 0) + 1);
    }
  }
  return users;
}

/** Refuses (409) a release of `workflowId` that took a working account for one of `apps` from other workflows in `env`, which its caller holds FOR NO KEY UPDATE, so none goes live there between the count and the commit. */
export async function assertNobodyElseUsed(
  em: EntityManager,
  env: EnvironmentEntity,
  workflowId: string,
  apps: readonly string[],
): Promise<void> {
  if (apps.length === 0) return;
  const users = await othersUsing(em, env, workflowId);
  const app = apps.find((one) => users.has(one));
  if (!app) return;
  const count = users.get(app)!;
  const others = count === 1 ? '1 other workflow runs' : `${count} other workflows run`;
  throw new DomainError(
    `${others} on the ${appName(app)} account ${env.name} has now, so nothing was changed. Change it under Integrations → Environments`,
    409,
    { code: 'environment_account_in_use', app, other_workflows: count },
  );
}
