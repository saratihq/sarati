import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource, EntityManager } from 'typeorm';

import { type Principal, principalScopes, reachesOrg } from '../auth/principal';
import { scopeSatisfied } from '../auth/scopes';
import { DomainError } from '../common/domain-error';
import { errorMessage } from '../common/error-message';
import { accountLabel, storedAccount } from '../connections/account-identity';
import { appName } from '../connections/app-name';
import {
  type AccountProblem,
  accountRemedy,
  anAccount,
  endedAccount,
} from '../connections/environment-account-texts';
import { environmentPlace, type EnvironmentPlace } from '../connections/environment-place';
import { checkable, neverChecked } from '../connections/key-check';
import { pastedKeyIn } from '../connections/refused-key';
import { providersServing } from '../connections/run-as-account';
import { isIdShape } from '../database/ids';
import { isUniqueViolation } from '../database/pg-errors';
import { rawMutate, rawMutateReturning, rawQuery } from '../database/raw-query';
import { ConnectionEntity } from '../database/entities/connection.entity';
import { EnvironmentEntity } from '../database/entities/environment.entity';
import { EventsService } from '../events/events.service';
import { holdMember, lockOrgForWrite } from '../orgs/org-row-lock';
import { validatedAppSlug } from '../providers/sdk-actions.registry';
import { WEBHOOK_REGISTRATION_KEY } from '../providers/sdk-webhook.provider';
import { TriggerSignalsService } from '../triggers/trigger-signals.service';
import { lockDeletable } from '../triggers/trigger-release';
import { runBounded } from '../common/bounded';
import { chatPathFor, webhookPathFor } from '../triggers/canvas/webhook-url';
import { INCOMING_CHAT_PUBLIC, INCOMING_WEBHOOK_PUBLIC } from '../triggers/trigger-catalog.service';
import type { WorkflowIR } from '../ir/models';
import { type EnvironmentLock, findEnvironmentByName } from './env-lookup';
import { admitEnvName, PROD_ENV, UAT_ENV } from './env-name';
import { type AccountUser, accountUsersOf } from './shared-accounts';
import { assertManages } from './workspace-caller';
import { shownEmailSql } from '../accounts/deleted-user';

/** One slot as the environments surface renders it. */
export interface SlotView {
  app: string;
  connection_id: string;
  /** The connection's display identity: its display name and the account the provider named, whichever there is, else its provider. */
  account_label: string;
  owner_user_id: string;
  /** Whose account fills this slot — the owning user's email (human-readable). */
  owner_label: string;
  /** The connection's H4 health status (`active`/`pending`/`expired`/`failed`). */
  status: string;
  /** Why it isn't active, or what its last check left open: one of the service's own sentences. */
  status_reason: string | null;
  /** As the connection list's: false where nobody can say whether it works. */
  checkable: boolean;
  /** As the connection list's: true where a test could tell and none has been made. */
  never_checked: boolean;
  /** Made with a pasted key, which its owner replaces where it is. */
  pasted_key: boolean;
  connected_at: string | null;
}

export interface EnvironmentView {
  id: string;
  name: string;
  is_prod: boolean;
  slots: SlotView[];
  pointer_count: number;
  trigger_count: number;
}

/** An incoming-webhook or chat trigger whose URL a rename moves; a sender was given it by hand. */
export interface UrlChange {
  workflow_id: string;
  workflow_name: string;
  trigger: 'webhook' | 'chat';
  /** The service-relative intake path before the rename. */
  from: string;
  /** The service-relative intake path after it. */
  to: string;
}

/** A trigger whose `url_changes` entry the caller saw and confirmed moving. */
export type ConfirmedUrlChange = Pick<UrlChange, 'workflow_id' | 'trigger' | 'from' | 'to'>;

/** A webhook registered with an app for this environment that a rename can't move: the account it was registered with isn't active. */
export interface HeldWebhook {
  workflow_id: string;
  workflow_name: string;
  /** The trigger node's id, as a preflight's `triggers` entry names it. */
  node_id: string;
  /** The trigger node's name, as a preflight's `triggers` entry names it. */
  node_name: string;
  /** The app the webhook is registered with. */
  app: string;
  /** The account it was registered with. */
  connection_id: string;
  /** That account's display identity, as its slot shows it. */
  account_label: string;
}

const DRAIN_CONCURRENCY = 5;

const HAND_GIVEN_URLS = [
  { trigger: 'chat', nodeType: INCOMING_CHAT_PUBLIC, pathFor: chatPathFor },
  { trigger: 'webhook', nodeType: INCOMING_WEBHOOK_PUBLIC, pathFor: webhookPathFor },
] as const;

/** One environment referencing a connection (the delete-warning payload). */
export interface ConnectionReference {
  environment_id: string;
  environment: string;
  /** The workspace the environment is in; `Personal` for a person's own. */
  workspace: string;
  /** Distinct workflows with a pointer on that env — the blast radius. */
  workflows_affected: number;
}

/** An account a release sets in its environment; `replaces` is what its person was shown there, null for none. */
export interface SlotChange {
  app: string;
  connectionId: string;
  replaces: string | null;
}

/** A slot a release changed; `took_working` where the account it held before still worked. */
export interface FilledSlot {
  app: string;
  took_working: boolean;
}

/** What refers to a connection, as far as the caller may know it. */
export interface ConnectionReferences {
  references: ConnectionReference[];
  /** How many more there are in workspaces the caller's key doesn't reach. */
  unlisted: number;
}

/** What refers to a connection, with the workflows whose live version there has a step or trigger of its app; without them for a key that may not read workflows. */
export interface ConnectionUse {
  references: Array<ConnectionReference & { workflows?: Array<{ id: string; name: string }> }>;
  unlisted: number;
}

/**
 * Named environments: org-scoped SLOTS — (env, app) → one pool connection, by reference.
 * A missing slot fails honestly and NEVER falls back to the Default pool; names are stored lowercase.
 */
@Injectable()
export class EnvironmentsService {
  private readonly logger = new Logger(EnvironmentsService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly events: EventsService,
    private readonly triggerSignals: TriggerSignalsService,
  ) {}

  /** The org's environments (prod first), with slots and pointer/trigger counts. */
  async list(orgId: string): Promise<EnvironmentView[]> {
    const em = this.dataSource.manager;
    const envs = await rawQuery<{
      id: string;
      name: string;
      is_prod: boolean;
      pointer_count: number;
      trigger_count: number;
    }>(
      em,
      `SELECT e.id, e.name, e.is_prod,
              (SELECT COUNT(*) FROM workflow_env_pointers p WHERE p.environment_id = e.id)::int AS pointer_count,
              (SELECT COUNT(*) FROM runtime_trigger_activations a WHERE a.environment_id = e.id)::int AS trigger_count
         FROM environments e
        WHERE e.org_id = $1
        ORDER BY e.is_prod DESC, e.name`,
      [orgId],
    );
    const slots = await this.slotsOf(em, orgId);
    return envs.map((e) => ({
      id: e.id,
      name: e.name,
      is_prod: e.is_prod,
      slots: slots.get(e.id) ?? [],
      pointer_count: e.pointer_count,
      trigger_count: e.trigger_count,
    }));
  }

  /** What each environment of the org has set, by the environment's id. */
  async slotsOf(em: EntityManager, orgId: string): Promise<Map<string, SlotView[]>> {
    const rows = await rawQuery<{
      environment_id: string;
      app: string;
      connection_id: string;
      display_name: string | null;
      provider: string;
      auth_type: string;
      account: unknown;
      owner_user_id: string;
      owner_email: string | null;
      status: string;
      status_reason: string | null;
      last_checked_at: Date | null;
      created_at: Date | null;
    }>(
      em,
      `SELECT ec.environment_id, ec.app, ec.connection_id, c.display_name, c.provider, c.auth_type,
              c.account, c.user_id AS owner_user_id, ${shownEmailSql('u')} AS owner_email, c.status,
              c.status_reason, c.last_checked_at, c.created_at
         FROM environment_connections ec
         JOIN environments e ON e.id = ec.environment_id
         JOIN connections c ON c.id = ec.connection_id
         LEFT JOIN users u ON u.id = c.user_id
        WHERE e.org_id = $1
        ORDER BY ec.app`,
      [orgId],
    );
    const views = new Map<string, SlotView[]>();
    for (const s of rows) {
      const its = views.get(s.environment_id) ?? [];
      its.push({
        app: s.app,
        connection_id: s.connection_id,
        account_label: labelOf(s),
        owner_user_id: s.owner_user_id,
        owner_label: s.owner_email ?? s.owner_user_id,
        status: s.status,
        status_reason: s.status_reason,
        checkable: checkable(s.provider, s.auth_type),
        never_checked: neverChecked({ ...s, authType: s.auth_type, lastCheckedAt: s.last_checked_at }),
        pasted_key: s.auth_type === 'token',
        connected_at: s.created_at?.toISOString() ?? null,
      });
      views.set(s.environment_id, its);
    }
    return views;
  }

  async create(orgId: string, rawName: string, actor: Principal): Promise<{ id: string; name: string }> {
    const name = this.validName(rawName);
    return this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, orgId);
      const rows = await rawQuery<{ id: string }>(
        em,
        `INSERT INTO environments (org_id, name, is_prod) VALUES ($1, $2, $3)
         ON CONFLICT (org_id, lower(name)) DO NOTHING
         RETURNING id`,
        [orgId, name, name === PROD_ENV],
      );
      const row = rows[0];
      if (!row) throw new DomainError(`An environment named '${name}' already exists`, 409);
      await this.events.emit(em, {
        orgId,
        by: actor,
        type: 'environment.created',
        subjectType: 'environment',
        subjectId: row.id,
        payload: { name },
      });
      return { id: row.id, name };
    });
  }

  /** Rename; registered webhooks move to the new URL, 409 while one's account isn't active (`held_webhooks`), and each hand-given URL it moves must be in `confirmed` (409 lists them). 409 on is_prod. */
  async rename(
    orgId: string,
    envId: string,
    rawName: string,
    actor: Principal,
    confirmed: ConfirmedUrlChange[] | null = null,
  ): Promise<{ id: string; name: string }> {
    const name = this.validName(rawName);
    const renamed = await this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, orgId);
      const env = await this.byIdForOrg(em, orgId, envId, 'for_no_key_update');
      if (env.isProd)
        throw new DomainError(`'${env.name}' is the production anchor — it cannot be renamed`, 409);
      if (env.name === UAT_ENV)
        throw new DomainError(`'uat' is a predefined environment — it cannot be renamed`, 409);
      if (env.name === name) return { id: env.id, name };
      const taken = await findEnvironmentByName(em, orgId, name);
      if (taken && taken.id !== env.id) {
        throw new DomainError(`An environment named '${name}' already exists`, 409);
      }
      await this.assertWebhooksCanMove(em, env);
      await this.assertUrlChangesConfirmed(em, env, name, confirmed);
      await em
        .query(`UPDATE environments SET name = $2 WHERE id = $1`, [env.id, name])
        .catch((err: unknown) => {
          // Another transaction took the name after the check above.
          throw isUniqueViolation(err)
            ? new DomainError(`An environment named '${name}' already exists`, 409)
            : err;
        });
      // Dual-write the legacy pointer name string, or a pre-006 reader resolves the old name.
      await em.query(`UPDATE workflow_env_pointers SET environment = $2 WHERE environment_id = $1`, [
        env.id,
        name,
      ]);
      await this.events.emit(em, {
        orgId,
        by: actor,
        type: 'environment.renamed',
        subjectType: 'environment',
        subjectId: env.id,
        payload: { from: env.name, to: name },
      });
      return { id: env.id, name };
    });
    // The env's intake URLs carry its name, so its registered webhooks must be pointed at the new one.
    await this.enqueueEnvWorkflows(envId);
    return renamed;
  }

  /** Delete an env: unpromote its workflows, tear its triggers down, then drop it and its slots; 409 on is_prod. */
  async remove(
    orgId: string,
    envId: string,
    actor: Principal,
  ): Promise<{ removed_pointers: number; unbound_triggers: number }> {
    const { env, removedPointers, holders } = await this.unpromoteAll(orgId, envId, actor);
    // With the pointers gone each reconcile tears this env's activations down at their providers.
    await runBounded([...new Set(holders)], DRAIN_CONCURRENCY, (workflowId) =>
      this.triggerSignals.reconcileNow(workflowId),
    );
    return this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, orgId);
      await lockDeletable(em, { environmentId: env.id }, `'${env.name}'`);
      await em.query(`DELETE FROM environments WHERE id = $1`, [env.id]);
      const receipt = { removed_pointers: removedPointers, unbound_triggers: holders.length };
      await this.events.emit(em, {
        orgId,
        by: actor,
        type: 'environment.deleted',
        subjectType: 'environment',
        subjectId: env.id,
        payload: { name: env.name, ...receipt },
      });
      return receipt;
    });
  }

  // `holders` has one entry per activation in the env, so its length is the receipt's unbound count.
  private unpromoteAll(
    orgId: string,
    envId: string,
    actor: Principal,
  ): Promise<{ env: EnvironmentEntity; removedPointers: number; holders: string[] }> {
    return this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, orgId);
      const env = await this.byIdForOrg(em, orgId, envId, 'for_no_key_update');
      if (env.isProd)
        throw new DomainError(`'${env.name}' is the production anchor — it cannot be deleted`, 409);
      if (env.name === UAT_ENV)
        throw new DomainError(`'uat' is a predefined environment — it cannot be deleted`, 409);
      // Also match legacy name-only rows, or the delete leaves a same-named ghost binding behind.
      const removed = await rawMutateReturning<{ workflow_id: string }>(
        em,
        `DELETE FROM workflow_env_pointers p
          USING workflows w
         WHERE w.id = p.workflow_id
           AND (p.environment_id = $1
                OR (p.environment_id IS NULL AND lower(p.environment) = $2 AND w.org_id = $3))
        RETURNING p.workflow_id`,
        [env.id, env.name, orgId],
      );
      // Read once the pointers are gone, so an activation insert that held one has committed and is listed (constitution row 11).
      const activations = await rawQuery<{ workflow_id: string }>(
        em,
        `SELECT workflow_id FROM runtime_trigger_activations WHERE environment_id = $1`,
        [env.id],
      );
      for (const { workflow_id } of removed) {
        await this.events.emit(em, {
          orgId,
          by: actor,
          type: 'workflow.unpromoted',
          subjectType: 'workflow',
          subjectId: workflow_id,
          payload: { environment: env.name },
        });
      }
      return { env, removedPointers: removed.length, holders: activations.map((a) => a.workflow_id) };
    });
  }

  /** Assign/replace a slot: (env, app) → a pool connection the caller owns; returns what it replaced and co-served envs. */
  async assignSlot(
    orgId: string,
    envId: string,
    app: string,
    connectionId: string,
    callerUserId: string,
  ): Promise<{ replaced_connection_id: string | null; also_in_environments: string[] }> {
    const result = await this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, orgId);
      assertManages(await holdMember(em, orgId, callerUserId), 'environments');
      const env = await this.byIdForOrg(em, orgId, envId, 'for_key_share');
      const conn = await this.ownAccountFor(em, app, connectionId, callerUserId);

      const replaced = await heldBy(em, env.id, app);
      await em.query(
        `INSERT INTO environment_connections (environment_id, app, connection_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (environment_id, app)
         DO UPDATE SET connection_id = EXCLUDED.connection_id, created_at = now()`,
        [env.id, app, conn.id],
      );
      const also = await rawQuery<{ name: string }>(
        em,
        `SELECT DISTINCT e.name
           FROM environment_connections ec
           JOIN environments e ON e.id = ec.environment_id
          WHERE ec.connection_id = $1 AND e.org_id = $2 AND ec.environment_id <> $3
          ORDER BY e.name`,
        [conn.id, orgId, env.id],
      );
      return {
        replaced_connection_id: replaced === conn.id ? null : replaced,
        also_in_environments: also.map((r) => r.name),
      };
    });
    // A slot swap changes what a promoted activation runs AS — reconcile this env's workflows.
    await this.enqueueEnvWorkflows(envId);
    return result;
  }

  /** Sets the accounts a release brings, in its transaction, which holds the org and `env` (#20): each fills an empty slot, or one in `replaceable` that still holds what it `replaces`; one set as asked already stays, and any other refuses them all (409). Answers the slots that changed, and whether what each held still worked. */
  async fillSlots(
    em: EntityManager,
    env: EnvironmentEntity,
    changes: readonly SlotChange[],
    callerUserId: string,
    replaceable: ReadonlySet<string>,
  ): Promise<FilledSlot[]> {
    for (const { app, connectionId } of inOrder(changes, (change) => change.connectionId)) {
      await this.ownAccountFor(em, app, connectionId, callerUserId);
    }
    const filled: FilledSlot[] = [];
    for (const change of inOrder(changes, ({ app }) => app)) {
      const slot = replaceable.has(change.app) ? await fillSlot(em, env.id, change) : null;
      if (slot) {
        filled.push(slot);
        continue;
      }
      const held = await heldBy(em, env.id, change.app);
      if (held === change.connectionId) continue;
      const works = held !== null && held === change.replaces && !replaceable.has(change.app);
      throw works ? accountWorks(env, change.app) : accountChanged(env, change.app);
    }
    return filled;
  }

  // The caller's own connection for `app`, held FOR KEY SHARE until commit, so its delete waits.
  private async ownAccountFor(
    em: EntityManager,
    app: string,
    connectionId: string,
    callerUserId: string,
  ): Promise<ConnectionEntity> {
    // Visibility = ownership: a foreign or malformed-id connection is an indistinguishable 404.
    const notFound = new DomainError('Connection not found', 404);
    if (!isIdShape(connectionId)) throw notFound;
    const conn = await em.findOne(ConnectionEntity, {
      where: { id: connectionId },
      lock: { mode: 'for_key_share' },
    });
    if (!conn || conn.userId !== callerUserId) throw notFound;
    if (!providersServing(app).includes(conn.provider)) {
      throw new DomainError(
        `That account is for ${appName(conn.provider)}, not ${appName(app)} — pick one for ${appName(app)}`,
        422,
      );
    }
    return conn;
  }

  /** Empty a slot — "<env> runs will fail on <app> until reassigned" (honest skip). */
  async emptySlot(orgId: string, envId: string, app: string): Promise<void> {
    await this.dataSource.transaction(async (em) => {
      await lockOrgForWrite(em, orgId);
      const env = await this.byIdForOrg(em, orgId, envId);
      const removed = await rawMutate(
        em,
        `DELETE FROM environment_connections WHERE environment_id = $1 AND app = $2`,
        [env.id, app],
      );
      if (removed === 0) {
        throw new DomainError(`${env.name} has no ${appName(app)} account to remove`, 404);
      }
    });
    // Emptying a slot can strand a connection-needing activation — reconcile.
    await this.enqueueEnvWorkflows(envId);
  }

  // A registered webhook moves only by its delete and a new registration, both made with the account it was registered with (#11).
  private async assertWebhooksCanMove(em: EntityManager, env: EnvironmentEntity): Promise<void> {
    const rows = await rawQuery<{
      workflow_id: string;
      workflow_name: string;
      trigger_node_id: string;
      trigger_type: string;
      workflow_ir: WorkflowIR | null;
      connection_id: string;
      display_name: string | null;
      account: unknown;
      provider: string;
      auth_type: string;
      status: string;
      status_reason: string | null;
      key_revision: number;
    }>(
      em,
      `SELECT a.workflow_id, w.name AS workflow_name, a.trigger_node_id, a.trigger_type, v.workflow_ir,
              c.id AS connection_id, c.display_name, c.account, c.provider, c.auth_type, c.status,
              c.status_reason, c.key_revision
         FROM runtime_trigger_activations a
         JOIN runtime_activation_store s ON s.activation_id = a.id AND s.key = $2
         JOIN connections c ON c.id::text = COALESCE(s.value -> 'connection' ->> 'connectionId', a.connection_id::text)
         JOIN workflows w ON w.id = a.workflow_id
         LEFT JOIN workflow_versions v ON v.id = a.version_id
        WHERE a.environment_id = $1 AND c.status <> 'active'
        ORDER BY w.name, a.workflow_id, a.trigger_node_id`,
      [env.id, WEBHOOK_REGISTRATION_KEY],
    );
    if (rows.length === 0) return;
    const held: HeldWebhook[] = rows.map((r) => ({
      workflow_id: r.workflow_id,
      workflow_name: r.workflow_name,
      node_id: r.trigger_node_id,
      node_name: r.workflow_ir?.nodes.find((n) => n.id === r.trigger_node_id)?.name || r.trigger_node_id,
      app: validatedAppSlug(r.trigger_type) ?? r.provider,
      connection_id: r.connection_id,
      account_label: labelOf(r),
    }));
    const place = (await environmentPlace(em, env.id)) ?? { name: env.name, personal: false };
    const why = rows.map((r, i) => endedAccount(appName(held[i]!.app), pastedKeyIn(r)));
    throw new DomainError(heldWebhooksMessage(place, held, why), 409, { held_webhooks: held });
  }

  private async assertUrlChangesConfirmed(
    em: EntityManager,
    env: EnvironmentEntity,
    name: string,
    confirmed: ConfirmedUrlChange[] | null,
  ): Promise<void> {
    const changes = await this.urlChangesOf(em, env, name);
    const seen = (c: UrlChange): boolean =>
      confirmed?.some(
        (k) =>
          k.workflow_id === c.workflow_id && k.trigger === c.trigger && k.from === c.from && k.to === c.to,
      ) ?? false;
    if (changes.every(seen)) return;
    const count =
      changes.length === 1
        ? 'an incoming webhook or chat trigger'
        : `${changes.length} incoming webhook and chat triggers`;
    throw new DomainError(
      confirmed?.length
        ? `Renaming '${env.name}' now changes URLs you didn't confirm — check the list and confirm the rename again`
        : `Renaming '${env.name}' to '${name}' changes the URL of ${count}, so anything still sending to the old URL gets a 404 — confirm the rename to go ahead`,
      409,
      { url_changes: changes },
    );
  }

  // Read from what serves the URL — the pointer's pinned version — held still by the env row lock every pointer write takes first (constitution row 11).
  private async urlChangesOf(em: EntityManager, env: EnvironmentEntity, name: string): Promise<UrlChange[]> {
    const pointers = await rawQuery<{
      workflow_id: string;
      workflow_name: string;
      workflow_ir: WorkflowIR | null;
    }>(
      em,
      `SELECT p.workflow_id, w.name AS workflow_name, v.workflow_ir
         FROM workflow_env_pointers p
         JOIN workflows w ON w.id = p.workflow_id
         JOIN workflow_versions v ON v.id = p.version_id
        WHERE p.environment_id = $1
        ORDER BY w.name, p.workflow_id`,
      [env.id],
    );
    return pointers.flatMap((p) =>
      HAND_GIVEN_URLS.filter(({ nodeType }) =>
        p.workflow_ir?.nodes.some((n) => n.node_type === nodeType),
      ).map(({ trigger, pathFor }) => ({
        workflow_id: p.workflow_id,
        workflow_name: p.workflow_name,
        trigger,
        from: pathFor(p.workflow_id, env.name),
        to: pathFor(p.workflow_id, name),
      })),
    );
  }

  /** Enqueue a trigger-activation reconcile for every workflow promoted to this env. Never throws: what it follows is committed. */
  async enqueueEnvWorkflows(envId: string): Promise<void> {
    try {
      const rows = await rawQuery<{ workflow_id: string }>(
        this.dataSource.manager,
        `SELECT DISTINCT workflow_id FROM workflow_env_pointers WHERE environment_id = $1`,
        [envId],
      );
      for (const { workflow_id } of rows) await this.triggerSignals.enqueue(workflow_id);
    } catch (err) {
      this.logger.error(`the triggers of environment ${envId} were not set up anew: ${errorMessage(err)}`);
    }
  }

  /** Every environment whose slots reference this connection (delete warning), by name only where `principal` reaches its workspace. */
  async referencesOf(connectionId: string, principal: Principal): Promise<ConnectionReferences> {
    const rows = await rawQuery<ConnectionReference & { org_id: string }>(
      this.dataSource.manager,
      `SELECT e.org_id, e.id AS environment_id, e.name AS environment,
                CASE WHEN o.is_personal THEN 'Personal' ELSE o.name END AS workspace,
                (SELECT COUNT(DISTINCT p.workflow_id)
                   FROM workflow_env_pointers p WHERE p.environment_id = e.id)::int AS workflows_affected
           FROM environment_connections ec
           JOIN environments e ON e.id = ec.environment_id
           JOIN organizations o ON o.id = e.org_id
          WHERE ec.connection_id = $1
          GROUP BY e.id, e.name, e.is_prod, o.is_personal, o.name
          ORDER BY e.is_prod DESC, e.name, workspace`,
      [connectionId],
    );
    const references = rows
      .filter(({ org_id }) => reachesOrg(principal, org_id))
      .map(({ org_id: _, ...reference }) => reference);
    return { references, unlisted: rows.length - references.length };
  }

  /** {@link referencesOf} with the workflows that use the connection in each environment. */
  async useOf(connectionId: string, principal: Principal): Promise<ConnectionUse> {
    const { references, unlisted } = await this.referencesOf(connectionId, principal);
    if (!scopeSatisfied(principalScopes(principal), 'workflow:read')) return { references, unlisted };
    const em = this.dataSource.manager;
    const held = await rawQuery<{ org_id: string; environment_id: string; app: string }>(
      em,
      `SELECT e.org_id, ec.environment_id, ec.app
         FROM environment_connections ec JOIN environments e ON e.id = ec.environment_id
        WHERE ec.connection_id = $1 AND ec.environment_id = ANY($2::uuid[])`,
      [connectionId, references.map((reference) => reference.environment_id)],
    );
    const users: AccountUser[] = [];
    for (const orgId of new Set(held.map(({ org_id }) => org_id))) {
      const its = held.filter(({ org_id }) => org_id === orgId);
      const live = await accountUsersOf(
        em,
        orgId,
        its.map(({ environment_id }) => environment_id),
      );
      users.push(
        ...live.filter((user) =>
          its.some((slot) => slot.environment_id === user.environmentId && slot.app === user.app),
        ),
      );
    }
    return {
      references: references.map((reference) => {
        const there = users.filter((user) => user.environmentId === reference.environment_id);
        const names = new Map(there.map(({ workflowId, workflowName }) => [workflowId, workflowName]));
        return { ...reference, workflows: [...names].map(([id, name]) => ({ id, name })) };
      }),
      unlisted,
    };
  }

  /** The org's env row by canonicalized NAME, or null; never creates one. `lock` holds it FOR SHARE until the caller commits. */
  findByNameForOrg(
    em: EntityManager,
    orgId: string,
    rawName: string,
    lock = false,
  ): Promise<EnvironmentEntity | null> {
    return findEnvironmentByName(em, orgId, rawName, lock ? 'pessimistic_read' : undefined);
  }

  /** The org's env row by id — a foreign/unknown/malformed id is an indistinguishable 404. */
  async byIdForOrg(
    em: EntityManager,
    orgId: string,
    envId: string,
    lock?: EnvironmentLock,
  ): Promise<EnvironmentEntity> {
    const notFound = new DomainError('Environment not found', 404);
    if (!isIdShape(envId)) throw notFound;
    const env = await em.findOne(EnvironmentEntity, {
      where: { id: envId, orgId },
      ...(lock ? { lock: { mode: lock } } : {}),
    });
    if (!env) throw notFound;
    return env;
  }

  private validName(rawName: string): string {
    const admitted = admitEnvName(rawName);
    if ('refusal' in admitted) throw new DomainError(admitted.refusal, 400);
    return admitted.name;
  }
}

// The account stands beside a name of the person's own, which stays when a key of another account takes the place of the old one.
function labelOf(connection: { display_name: string | null; account: unknown; provider: string }): string {
  const account = storedAccount(connection.account);
  const label = account && accountLabel(account);
  const name = connection.display_name;
  return name && label && name !== label ? `${name} · ${label}` : (name ?? label ?? connection.provider);
}

function heldWebhooksMessage(place: EnvironmentPlace, held: HeldWebhook[], why: AccountProblem[]): string {
  return `${heldWebhooksFact(place.name, held)}. ${accountRemedy(place, byKind(why))} Then it can be renamed.`;
}

// One problem of each kind, of every app that has it.
function byKind(problems: AccountProblem[]): AccountProblem[] {
  const kinds = new Map<string, AccountProblem>();
  for (const problem of problems) {
    const apps = [...(kinds.get(problem.kind)?.apps ?? []), ...problem.apps];
    kinds.set(problem.kind, { ...problem, apps: [...new Set(apps)] });
  }
  return [...kinds.values()];
}

function heldWebhooksFact(environment: string, held: HeldWebhook[]): string {
  const [only] = held;
  if (held.length === 1 && only) {
    return `Renaming '${environment}' would leave "${only.node_name}" in "${only.workflow_name}" registered at its old URL, which serves nothing, because the ${appName(only.app)} account it was registered with (${only.account_label}) no longer works`;
  }
  const leaves = `Renaming '${environment}' would leave ${held.length} webhooks registered at their old URLs, which serve nothing`;
  if (only && held.every((w) => w.connection_id === only.connection_id)) {
    const named = held.map((w) => `"${w.node_name}" in "${w.workflow_name}"`);
    return `${leaves}, because the ${appName(only.app)} account they were registered with (${only.account_label}) no longer works: ${named.join(', ')}`;
  }
  const named = held.map(
    (w) => `"${w.node_name}" in "${w.workflow_name}" (${appName(w.app)} account ${w.account_label})`,
  );
  return `${leaves}, because the accounts they were registered with no longer work: ${named.join(', ')}`;
}

const lookAgain = (env: EnvironmentEntity): string =>
  `Look again, then ${env.isProd ? 'publish' : 'promote'}.`;

function accountChanged(env: EnvironmentEntity, app: string): DomainError {
  return new DomainError(`Somebody just changed the ${appName(app)} account. ${lookAgain(env)}`, 409, {
    code: 'environment_account_changed',
    app,
  });
}

// The one its caller was shown, which by now runs the version, or did all along.
function accountWorks(env: EnvironmentEntity, app: string): DomainError {
  return new DomainError(
    `${env.name} already has ${anAccount(appName(app))} that works, so nothing was changed. ${lookAgain(env)}`,
    409,
    { code: 'environment_account_works', app },
  );
}

// By code unit, one order for every release, so two never wait for each other.
function inOrder<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  return [...items].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1));
}

// False where the slot no longer holds what the change replaces: another release or assignment came first.
async function fillSlot(em: EntityManager, envId: string, change: SlotChange): Promise<FilledSlot | null> {
  const { app, connectionId, replaces } = change;
  const [written] =
    replaces === null
      ? await rawQuery<FilledSlot>(
          em,
          `INSERT INTO environment_connections (environment_id, app, connection_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (environment_id, app) DO NOTHING
           RETURNING app, false AS took_working`,
          [envId, app, connectionId],
        )
      : await rawMutateReturning<FilledSlot>(
          em,
          `UPDATE environment_connections ec SET connection_id = $3, created_at = now()
             FROM connections before
            WHERE ec.environment_id = $1 AND ec.app = $2 AND ec.connection_id = $4 AND before.id = ec.connection_id
           RETURNING ec.app, before.status = 'active' AS took_working`,
          [envId, app, connectionId, replaces],
        );
  return written ?? null;
}

async function heldBy(em: EntityManager, envId: string, app: string): Promise<string | null> {
  const [slot] = await rawQuery<{ connection_id: string }>(
    em,
    `SELECT connection_id FROM environment_connections WHERE environment_id = $1 AND app = $2`,
    [envId, app],
  );
  return slot?.connection_id ?? null;
}
