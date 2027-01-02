import type { EntityManager } from 'typeorm';

import { DomainError } from '../common/domain-error';
import { appName } from '../connections/app-name';
import type { EnvironmentEntity } from '../database/entities/environment.entity';
import { appNeedsOf } from './env-slot-preflight';
import { documentsOf, liveVersionsOf } from './live-versions';

/** A workflow whose version live in an environment runs something as the account set there for `app`; one that is switched off too, since it does once it is on again. */
export interface AccountUser {
  environmentId: string;
  app: string;
  workflowId: string;
  workflowName: string;
}

/** THE answer to who runs as the accounts of these environments of `orgId`, by the workflows' names. */
export async function accountUsersOf(
  em: EntityManager,
  orgId: string,
  environmentIds: readonly string[],
): Promise<AccountUser[]> {
  const live = (await liveVersionsOf(em, orgId)).filter((row) => environmentIds.includes(row.environmentId));
  const appsByVersion = new Map<string | null, string[]>();
  for (const { id, document } of await documentsOf(em, live)) {
    const needs = await appNeedsOf(document);
    appsByVersion.set(
      id,
      needs.map(({ app }) => app),
    );
  }
  return live.flatMap(({ environmentId, workflowId, workflowName, versionId }) =>
    (appsByVersion.get(versionId) ?? []).map((app) => ({ environmentId, app, workflowId, workflowName })),
  );
}

/** How many workflows besides `workflowId` run as the account `env` has for an app, by app. */
export async function othersUsing(
  em: EntityManager,
  env: EnvironmentEntity,
  workflowId: string,
): Promise<ReadonlyMap<string, number>> {
  const users = new Map<string, number>();
  for (const user of await accountUsersOf(em, env.orgId, [env.id])) {
    if (user.workflowId !== workflowId) users.set(user.app, (users.get(user.app) ?? 0) + 1);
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
