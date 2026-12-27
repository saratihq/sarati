import { setTimeout as after } from 'node:timers/promises';

import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { ActionError, type FetchLike } from '@sarati/actions-sdk';
import { ILike, In, IsNull } from 'typeorm';
import type { DataSource, EntityManager, FindOptionsWhere } from 'typeorm';

import { EncryptionService } from '../common/crypto/encryption.service';
import { DomainError } from '../common/domain-error';
import { utcMinute } from '../common/utc-minute';
import { errorMessage } from '../common/error-message';
import { whole } from '../common/whole-json';
import { ConnectionEntity } from '../database/entities/connection.entity';
import { isIdShape, newId, now } from '../database/ids';
import { rawMutateReturning, rawQuery } from '../database/raw-query';
import { type AccountIdentity, storedAccount } from './account-identity';
import { ComposioProvider, ComposioUpstreamError } from './composio.provider';
import { environmentPlace, type EnvironmentPlace } from './environment-place';
import { askAboutKey, checkable, type KeyAnswer, keyCheckOf, neverChecked } from './key-check';
import { OAuthExchangeError, refreshAccessToken, type OAuthTokenSet } from './oauth-token';
import {
  pastedKeyIn,
  REASON_KEY_REFUSED,
  REASON_KEY_UNREADABLE,
  type RefusedKey,
  type RefusedKeyMark,
  refusedKeyMark,
  refusedKeysToldTo,
} from './refused-key';
import {
  AccountInactiveError,
  type OwnAccount,
  providersServing,
  type RunAsAccounts,
  type ServingAccount,
  type SlotAccount,
} from './run-as-account';
import { lockConnectionsForDelete, lockOrgForWrite } from '../orgs/org-row-lock';
import type { PlatformKeyScope } from '../platform/platform-keys.service';
import { isAppSlug } from '../runtime/app-slug';
import { TriggerSignalsService } from '../triggers/trigger-signals.service';
import {
  type ByoOAuthClient,
  byoClientToConfig,
  OAuthProvidersService,
  type OAuthProviderConfig,
  parseByoClient,
} from './oauth-providers';

/** Refresh when the access token expires within this window (or already has). */
const REFRESH_SKEW_MS = 60_000;

/** How long a renewed credential the database refuses is offered to it again, and how far apart. */
const STORE_FOR_MS = 2_000;
const STORE_AGAIN_AFTER_MS = 500;

/** Health reasons stored on the row and shown VERBATIM by the client — product copy, never raw provider errors. */
const REASON_EXPIRED_NO_REFRESH =
  'Access has expired and cannot be renewed automatically — reconnect this account.';
const REASON_REFRESH_DECLINED = 'The provider declined to renew access — reconnect this account.';
const REASON_PROVIDER_EXPIRED = 'The provider reports this connection as expired — reconnect this account.';
const REASON_BROKEN = 'This connection stopped working — reconnect this account.';
const REASON_UNREADABLE =
  'The stored credential can no longer be read — remove this connection and connect again.';

/** What an active connection says of a key its app didn't confirm. */
export const NOTE_KEY_UNCHECKED =
  "This key couldn't be checked, because the app gave no clear answer — test it again later.";
/** What a test says of a key whose app has no read to ask about it. */
export const NOTE_KEY_NOT_ASKED = "We can't check this key. The first run will show whether it works.";

export const noteKeyLimited = (provider: string): string => {
  const reads = keyCheckOf(provider)?.reads ?? 'the account it belongs to';
  return `The app knows this key, but it may not read ${reads} — steps that need a right it lacks will fail.`;
};

/** Test-only fetch in place of the SDK's SSRF-guarded one, for asking an app about a pasted key. */
export const KEY_CHECK_FETCH = Symbol('KEY_CHECK_FETCH');

/** Deliberately-unusable placeholder a managed row resolves to — Composio masks the real token, so none can leak. */
export const MANAGED_TOKEN_PREFIX = '__ORCHESTR_MANAGED__:';

/** Public (secret-free) view of a connection. */
/** Which of a connection's pasted keys it has now, and since which it is the account it is; 0 is the one it was made with. */
export interface KeyRevisions {
  key: number;
  account: number;
}

export interface ConnectionSummary {
  id: string;
  provider: string;
  display_name: string | null;
  auth_type: string;
  created_at: string | null;
  /** `pending` | `active` | `expired` | `failed` — flips both ways as renewals/health checks succeed or fail. */
  status: string;
  /** Plain-language reason when status is expired/failed; of an active one, what its last check left open, if anything. */
  status_reason: string | null;
  /** ISO time health was last verified (test probe, poll flip, or run-time renewal). */
  last_checked_at: string | null;
  /** Which account the provider says this is; null until it has answered. */
  account: AccountIdentity | null;
  /** False where a test would learn nothing: a pasted key of an app that can't be asked about it. */
  checkable: boolean;
  /** True of a pasted key that a test could ask about and none has yet. */
  never_checked: boolean;
  /** In the owner's list, of one made through their own OAuth app: that app, or `{}` when it can't be read. */
  oauth_client?: Partial<OwnOAuthApp>;
}

/** A person's own OAuth app as they entered it, all but its secret. */
export interface OwnOAuthApp {
  client_id: string;
  auth_url: string;
  token_url: string;
  scopes: string[];
  use_pkce: boolean;
}

/** A connection that has just become usable — what the account behind it can be asked of. */
export interface ActivatedConnection {
  id: string;
  ownerUserId: string;
  provider: string;
  /** The org whose Composio project brokered it, when one did. */
  orgId: string | null;
}

/** The account a connection was last said to be, for its owner. */
export interface StoredAccount {
  provider: string;
  account: AccountIdentity | null;
  /** Null until the provider has been asked. */
  checkedAt: Date | null;
}

/** A health transition the service can persist (pending is owned by the connect poll). */
export type ConnectionHealthStatus = 'active' | 'expired' | 'failed';

/** Outcome of the liveness probe (POST /api/connections/:id/test). */
export interface ConnectionTestResult {
  /** Set where nobody could be asked about it, so `ok` is false though nothing is known to be wrong. */
  unchecked?: true;
  /** Nothing was found wrong or left open; false beside an `active` status when the check didn't settle it. */
  ok: boolean;
  /** The connection's (possibly updated) status after the probe. */
  status: string;
  /** Plain language: what broke, or how deep the check actually went. */
  detail: string;
}

/**
 * A connection as an AUTHORING reference — the id a node carries as `connectionId`, plus the few facts
 * that pick the right one. Deliberately id-and-status only: no display name, no owner, no credential material.
 */
export interface ConnectionChoice {
  id: string;
  /** The app this account is for, as stored. */
  provider: string;
  /** The addressable `<app>` half of an action id, or null when the stored provider is not a public slug. */
  app_slug: string | null;
  /** `managed` = broker-held auth (Composio); `byo` = a credential of the user's own. */
  kind: 'managed' | 'byo';
  status: string;
  /** The instance a BYO OAuth connection authorizes against — the disambiguator for self-hosted apps. */
  host?: string;
  /** What its person named it, where asked for; absent when they didn't, or named it by an email address. */
  label?: string;
}

/** One page of {@link ConnectionChoice}s. */
export interface ConnectionChoicePage {
  items: ConnectionChoice[];
  hasMore: boolean;
}

/** A managed row's lifecycle handle (status endpoint + delete cascade). */
export interface ManagedConnectionRef {
  id: string;
  authType: string;
  status: string;
  /** Composio connected-account id; null for non-managed rows. */
  connectedAccountId: string | null;
  /** Which of its keys the connection has now; 0 of one never replaced. */
  keyRevision: number;
}

/** Connections a transaction deleted, with what to run once it commits. */
export interface ConnectionRemoval {
  deleted: number;
  /** Revokes their Composio accounts, then reconciles every workflow listening as them, read once the delete commits; logs a failure, never throws. */
  afterCommit: () => Promise<void>;
}

const NOTHING_REMOVED: ConnectionRemoval = { deleted: 0, afterCommit: () => Promise.resolve() };

export interface CreateConnectionInput {
  /** The app this account is for — the public slug, e.g. `slack`. */
  provider: string;
  /** The credential the action's auth seam expects — a token string or an object. */
  credential: unknown;
  displayName?: string;
}

type OAuthCredential = Record<string, unknown>;

/** The provider refused to renew `sent`, a stored credential as the row held it. */
class RenewalRefused extends Error {
  constructor(
    readonly sent: string,
    refusal: OAuthExchangeError,
  ) {
    super(refusal.message);
    this.name = 'RenewalRefused';
  }
}

/** Stores a provider credential (`token` or `oauth2`) Fernet-encrypted at rest and resolves it for the action auth seam. */
/**
 * The scope whose Composio key manages this account: the owning ORG when the row is an org's,
 * otherwise the owning user. Null only for a row with neither, which cannot be managed.
 */
export function scopeOfConnection(row: ConnectionEntity): PlatformKeyScope | null {
  if (row.orgId) return { kind: 'org', orgId: row.orgId };
  return row.userId ? { kind: 'user', userId: row.userId } : null;
}

@Injectable()
export class ConnectionsService implements RunAsAccounts {
  private readonly logger = new Logger(ConnectionsService.name);

  /** Renewals under way, by connection. */
  private readonly renewals = new Map<string, Promise<OAuthCredential | null>>();

  private activationListener: ((connection: ActivatedConnection) => Promise<void>) | null = null;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly encryption: EncryptionService,
    private readonly triggerSignals: TriggerSignalsService,
    // Absent → oauth2 credentials are returned as stored (no refresh possible).
    @Optional() private readonly oauthProviders?: OAuthProvidersService,
    // Absent → deleting a managed row skips the (best-effort anyway) Composio account cleanup.
    @Optional() private readonly composio?: ComposioProvider,
    @Optional() @Inject(KEY_CHECK_FETCH) private readonly keyCheckFetch?: FetchLike,
  ) {}

  /** Whether the managed rail (Composio) is configured for this scope — the client's managed-first vs BYO-only signal. */
  async managedConfigured(scope: PlatformKeyScope): Promise<boolean> {
    return (await this.composio?.isConfigured(scope)) ?? false;
  }

  async createToken(userId: string, input: CreateConnectionInput): Promise<ConnectionSummary> {
    const entity = new ConnectionEntity();
    entity.id = newId();
    entity.userId = userId;
    entity.provider = input.provider;
    entity.displayName = input.displayName ?? null;
    entity.authType = 'token';
    entity.credential = this.encryption.encryptToken(JSON.stringify(input.credential));
    entity.createdAt = now();
    entity.status = 'active';
    await this.dataSource.manager.save(ConnectionEntity, entity);
    return this.activated(entity);
  }

  /** A managed (Composio-brokered) connection, created PENDING; stores only the connected-account reference, no secret. */
  async createManaged(
    userId: string,
    provider: string,
    connectedAccountId: string,
  ): Promise<ConnectionSummary> {
    const entity = new ConnectionEntity();
    entity.id = newId();
    entity.userId = userId;
    entity.provider = provider;
    entity.displayName = null;
    entity.authType = 'managed';
    entity.credential = this.encryption.encryptToken(
      JSON.stringify({ connected_account_id: connectedAccountId }),
    );
    entity.createdAt = now();
    entity.status = 'pending';
    await this.dataSource.manager.save(ConnectionEntity, entity);
    return toSummary(entity);
  }

  /** The lifecycle handle for the status endpoint; null when not the user's row. */
  async managedRef(userId: string, id: string): Promise<ManagedConnectionRef | null> {
    const row = await this.dataSource.manager.findOne(ConnectionEntity, { where: { id, userId } });
    if (!row) return null;
    return {
      id: row.id,
      authType: row.authType,
      status: row.status,
      connectedAccountId: row.authType === 'managed' ? this.connectedAccountIdOf(row) : null,
      keyRevision: row.keyRevision,
    };
  }

  /** Persist a health transition; false when nothing was written: the connection is gone, a check that `asked` later than this one has written (one dated ahead of now doesn't count), or its stored credential is no longer the `credential` this was learned of. */
  async setStatus(
    id: string,
    status: ConnectionHealthStatus,
    reason: string | null = null,
    { asked = null, credential = null }: { asked?: Date | null; credential?: string | null } = {},
  ): Promise<boolean> {
    // One statement reads the status it replaces under the row lock, so a concurrent change is never missed.
    const [written] = await rawMutateReturning<{ before: string }>(
      this.dataSource.manager,
      `UPDATE connections c
          SET status = $2, status_reason = $3, last_checked_at = $4
         FROM (SELECT id, status FROM connections
                WHERE id = $1
                  AND ($5::timestamptz IS NULL OR last_checked_at IS NULL OR last_checked_at <= $5 OR last_checked_at > $7)
                  AND ($6::text IS NULL OR credential = $6)
                  FOR NO KEY UPDATE) old
        WHERE c.id = old.id
       RETURNING old.status AS before`,
      [id, status, reason, asked ?? now(), asked, credential, now()],
    );
    if (written && written.before !== status) await this.reconcileTriggers(await this.listeningAs(id));
    return written !== undefined;
  }

  /** Which of its keys each of `ids` has now, and since which it is the account it is; a gone one is left out. */
  async keyRevisionsOf(ids: readonly string[]): Promise<Map<string, KeyRevisions>> {
    if (ids.length === 0) return new Map();
    const rows = await rawQuery<{ id: string; key_revision: number; account_revision: number }>(
      this.dataSource.manager,
      `SELECT id, key_revision, account_revision FROM connections WHERE id = ANY($1::uuid[])`,
      [[...new Set(ids)]],
    );
    return new Map(rows.map((row) => [row.id, { key: row.key_revision, account: row.account_revision }]));
  }

  /** The mark of the pasted key connection `id` has now, with what its app answered to it; null of an account made by signing in, or a gone one. */
  async markRefused(id: string, answer: string): Promise<(RefusedKeyMark & { provider: string }) | null> {
    const row = await this.dataSource.manager.findOne(ConnectionEntity, {
      where: { id, authType: 'token' },
      select: { id: true, provider: true, keyRevision: true },
    });
    return row && { ...refusedKeyMark(row.id, row.keyRevision, 'refused', answer), provider: row.provider };
  }

  /** Each of `marks` as `viewer` is told of it (see {@link refusedKeysToldTo}). */
  refusedKeysTold(
    viewer: string | null,
    marks: ReadonlyArray<RefusedKeyMark | null>,
  ): Promise<Array<RefusedKey | null>> {
    return refusedKeysToldTo(this.dataSource.manager, viewer, marks);
  }

  /** Every workflow a change to connection `id` can move the triggers of. */
  async listeningAs(id: string): Promise<string[]> {
    const em = this.dataSource.manager;
    return this.listenersOf(em, [id], await this.slotEnvironmentsOf(em, [id]));
  }

  private async slotEnvironmentsOf(em: EntityManager, connectionIds: readonly string[]): Promise<string[]> {
    const rows = await rawQuery<{ environment_id: string }>(
      em,
      `SELECT DISTINCT environment_id FROM environment_connections WHERE connection_id = ANY($1::uuid[])`,
      [connectionIds],
    );
    return rows.map((row) => row.environment_id);
  }

  // A trigger listens as its slot's account, and a webhook is deleted with it, only while it is active (#11): the workflows a change to these accounts, whose slots are in `environments`, can move.
  private async listenersOf(
    em: EntityManager,
    connectionIds: readonly string[],
    environments: readonly string[],
  ): Promise<string[]> {
    const rows = await rawQuery<{ workflow_id: string }>(
      em,
      `SELECT workflow_id FROM workflow_env_pointers WHERE environment_id = ANY($2::uuid[])
       UNION
       SELECT workflow_id FROM runtime_trigger_activations WHERE connection_id = ANY($1::uuid[])
       UNION
       SELECT workflow_id FROM trigger_retired_webhooks
        WHERE webhook -> 'connection' ->> 'connectionId' = ANY($1::uuid[]::text[])`,
      [connectionIds, environments],
    );
    return rows.map((row) => row.workflow_id);
  }

  private async reconcileTriggers(workflowIds: readonly string[]): Promise<void> {
    for (const workflowId of workflowIds) await this.triggerSignals.enqueue(workflowId);
  }

  /** THE env-scoped resolver for `(environment_id, app)`: the slot's account and its owner, whom the step runs AS; null on an empty slot. */
  resolveSlotConnection(environmentId: string, app: string): Promise<SlotAccount | null> {
    return slotAccount(this.dataSource.manager, environmentId, app);
  }

  /** LEGACY resolution by `(org, env name, app)` for rows carrying an env NAME but no environment_id; new fires use `resolveSlotConnection`. */
  resolveClusterConnection(
    orgId: string,
    environment: string,
    provider: string,
  ): Promise<SlotAccount | null> {
    return clusterAccount(this.dataSource.manager, orgId, environment, provider);
  }

  /** An environment as a message names it; null when there is no such environment. */
  environmentPlaceOf(environmentId: string): Promise<EnvironmentPlace | null> {
    return environmentPlace(this.dataSource.manager, environmentId);
  }

  /** Those of `ids` that are `userId`'s connections, in one `(id, owner)` read — the lookup a run makes. */
  ownConnections(userId: string, ids: readonly string[]): Promise<ReadonlyMap<string, OwnAccount>> {
    return ownAccounts(this.dataSource.manager, userId, ids);
  }

  /** The user's personal accounts serving any of `apps`, newest first, in one read. */
  accountsServing(userId: string, apps: readonly string[]): Promise<ServingAccount[]> {
    return servingAccounts(this.dataSource.manager, userId, apps);
  }

  /** The same reads on `em`, so a check inside a transaction stays on its connection. */
  accountsOn(em: EntityManager): RunAsAccounts {
    return {
      resolveSlotConnection: (environmentId, app) => slotAccount(em, environmentId, app),
      resolveClusterConnection: (orgId, environment, app) => clusterAccount(em, orgId, environment, app),
      environmentPlaceOf: (environmentId) => environmentPlace(em, environmentId),
      ownConnections: (userId, ids) => ownAccounts(em, userId, ids),
      accountsServing: (userId, apps) => servingAccounts(em, userId, apps),
    };
  }

  /** Store a completed OAuth2 flow's tokens under the standard OAuth field names the auth seam reads. */
  async createOAuth2(
    userId: string,
    provider: string,
    tokens: OAuthTokenSet,
    displayName?: string,
    /** BYO OAuth: the already-encrypted own-client blob to retain for refresh. */
    oauthClientEnc?: string | null,
  ): Promise<ConnectionSummary> {
    const credential: Record<string, unknown> = {
      access_token: tokens.access_token,
      token_type: tokens.token_type ?? 'Bearer',
    };
    if (tokens.refresh_token) credential.refresh_token = tokens.refresh_token;
    if (tokens.scope) credential.scope = tokens.scope;
    if (typeof tokens.expires_in === 'number') {
      credential.expires_at = new Date(Date.now() + tokens.expires_in * 1000).toISOString();
    }

    const entity = new ConnectionEntity();
    entity.id = newId();
    entity.userId = userId;
    entity.provider = provider;
    entity.displayName = displayName ?? null;
    entity.authType = 'oauth2';
    entity.credential = this.encryption.encryptToken(JSON.stringify(credential));
    entity.oauthClient = oauthClientEnc ?? null;
    entity.createdAt = now();
    entity.status = 'active';
    await this.dataSource.manager.save(ConnectionEntity, entity);
    return this.activated(entity);
  }

  /** Called once a connection is usable — registered from the providers side, which imports this module. */
  onActivated(listener: (connection: ActivatedConnection) => Promise<void>): void {
    this.activationListener = listener;
  }

  /** Tell the listener a connection just became usable, under the org whose Composio project brokered it; never throws. */
  async announceActivated(id: string, orgId: string | null): Promise<void> {
    if (!this.activationListener) return;
    const row = await this.dataSource.manager.findOne(ConnectionEntity, {
      where: { id },
      select: { id: true, userId: true, provider: true },
    });
    if (row) await this.activationListener({ id, ownerUserId: row.userId, provider: row.provider, orgId });
  }

  /** The account a connection was last said to be — for its owner only, null when it is not theirs. */
  async accountOf(userId: string, id: string): Promise<StoredAccount | null> {
    const row = await this.dataSource.manager.findOne(ConnectionEntity, {
      where: { id, userId },
      select: { id: true, provider: true, account: true, accountCheckedAt: true },
    });
    if (!row) return null;
    return { provider: row.provider, account: storedAccount(row.account), checkedAt: row.accountCheckedAt };
  }

  /** Store what the provider said, null recording that it was asked and named no account; only while the key it was asked with is still the stored one. */
  async recordAccount(
    id: string,
    account: AccountIdentity | null,
    askedWith: { credential: string } | { keyRevision: number },
  ): Promise<void> {
    await this.dataSource.manager.update(
      ConnectionEntity,
      { id, ...askedWith },
      { account: whole(account), accountCheckedAt: now() },
    );
  }

  /** Announce a just-saved, usable row, then return it as it now stands — the account included. */
  private async activated(entity: ConnectionEntity): Promise<ConnectionSummary> {
    await this.announceActivated(entity.id, null);
    const saved = await this.dataSource.manager.findOne(ConnectionEntity, { where: { id: entity.id } });
    return toSummary(saved ?? entity);
  }

  /**
   * The OAuth config used to REFRESH a row's token: a BYO row's own encrypted client, else the env-configured provider.
   * A corrupt stored client degrades to null ("not configured") rather than throwing into a run.
   */
  private oauthCfgForRow(row: ConnectionEntity): OAuthProviderConfig | null {
    if (!row.oauthClient) return this.oauthProviders?.get(row.provider) ?? null;
    const byo = this.ownClient(row);
    return byo && byoClientToConfig(row.provider, byo, this.oauthProviders?.redirectUri ?? '');
  }

  /** The person's own OAuth app a row was made through; null without one, or when it can't be read. */
  private ownClient(row: ConnectionEntity): ByoOAuthClient | null {
    if (!row.oauthClient) return null;
    let why = 'it is not a complete client';
    try {
      const byo = parseByoClient(this.encryption.decryptToken(row.oauthClient));
      if (byo) return byo;
    } catch (err) {
      why = errorMessage(err);
    }
    this.logger.warn(`Connection ${row.id} (${row.provider}): stored BYO OAuth client is unreadable: ${why}`);
    return null;
  }

  /** The app to sign in through again for one of the user's own connections; null means the operator's. */
  async clientToSignInAgain(userId: string, id: string, provider: string): Promise<ByoOAuthClient | null> {
    const row = await this.dataSource.manager.findOne(ConnectionEntity, {
      where: { id, userId, provider, orgId: IsNull() },
    });
    if (!row) throw new DomainError('Connection not found', 404);
    if (row.authType !== 'oauth2') {
      throw new DomainError("This connection wasn't made by signing in, so it has no app to use again.", 400);
    }
    const byo = this.ownClient(row);
    if (row.oauthClient && !byo) {
      throw new DomainError(
        'The details of your own OAuth app can no longer be read — enter them again.',
        409,
      );
    }
    return byo;
  }

  /** Rename a PERSONAL connection (null/empty clears back to the provider name). */
  async rename(id: string, userId: string, displayName: string | null): Promise<ConnectionSummary | null> {
    const em = this.dataSource.manager;
    // The name alone: a renewal under way may be storing a new credential.
    await em.update(ConnectionEntity, { id, userId, orgId: IsNull() }, { displayName });
    const row = await em.findOne(ConnectionEntity, { where: { id, userId, orgId: IsNull() } });
    return row && toSummary(row);
  }

  /** The user's PERSONAL connections; with `app`, only those that serve it. */
  async list(userId: string, app?: string): Promise<ConnectionSummary[]> {
    // PERSONAL only — org cluster rows (orgId set) must not leak into the personal surface.
    const rows = await this.dataSource.manager.find(ConnectionEntity, {
      where: { userId, orgId: IsNull(), ...(app ? { provider: In(providersServing(app)) } : {}) },
      order: { createdAt: 'DESC' },
    });
    return rows.map((row) => ({
      ...toSummary(row),
      ...(row.oauthClient ? { oauth_client: withoutSecret(this.ownClient(row)) } : {}),
    }));
  }

  /**
   * One page of the caller's OWN connections as authoring references — never another user's
   * rows, and never credential material. `query` matches the provider; ordering is stable so offset paging is too.
   */
  async listChoices(
    userId: string,
    opts: { query?: string; limit: number; offset: number; labelled?: boolean },
  ): Promise<ConnectionChoicePage> {
    const query = opts.query?.trim();
    const rows = await this.dataSource.manager.find(ConnectionEntity, {
      where: {
        userId,
        orgId: IsNull(),
        ...(query ? { provider: ILike(`%${query}%`) } : {}),
      },
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: opts.offset,
      take: opts.limit + 1,
    });
    return {
      items: rows.slice(0, opts.limit).map((row) => ({
        ...this.toChoice(row),
        ...(opts.labelled && row.displayName && !row.displayName.includes('@')
          ? { label: row.displayName }
          : {}),
      })),
      hasMore: rows.length > opts.limit,
    };
  }

  private toChoice(row: ConnectionEntity): ConnectionChoice {
    const host = this.byoHost(row);
    return {
      id: row.id,
      provider: row.provider,
      app_slug: isAppSlug(row.provider) ? row.provider : null,
      kind: row.authType === 'managed' ? 'managed' : 'byo',
      status: row.status || 'active',
      ...(host ? { host } : {}),
    };
  }

  /** The BYO OAuth client's authorize HOST and nothing else; an unreadable blob costs a hostname, never the listing. */
  private byoHost(row: ConnectionEntity): string | undefined {
    const byo = this.ownClient(row);
    return (byo && URL.parse(byo.authUrl)?.hostname) || undefined;
  }

  async delete(userId: string, id: string): Promise<boolean> {
    // Personal-scoped: a cluster row (orgId set) is removable only via deleteCluster, which enforces owner/admin.
    return this.deleteAndRevoke({ id, userId, orgId: IsNull() });
  }

  private async deleteAndRevoke(
    where: FindOptionsWhere<ConnectionEntity>,
    lockFirst?: (em: EntityManager) => Promise<void>,
  ): Promise<boolean> {
    const removal = await this.dataSource.transaction(async (em) => {
      await lockFirst?.(em);
      return this.deleteWithSlots(em, where);
    });
    await removal.afterCommit();
    return removal.deleted > 0;
  }

  private async deleteWithSlots(
    em: EntityManager,
    where: FindOptionsWhere<ConnectionEntity>,
  ): Promise<ConnectionRemoval> {
    const found = (await em.find(ConnectionEntity, { where, select: { id: true } })).map(({ id }) => id);
    if (found.length === 0) return NOTHING_REMOVED;
    return this.deleteLocked(em, await lockConnectionsForDelete(em, found));
  }

  /** Deletes connections `ids`, which the caller's transaction holds FOR UPDATE, and their slots, reading first the environments those slots are in; `afterCommit` revokes with the keys their scopes have now, since an org's delete takes the org's key with it, then reconciles what listens as them. */
  async deleteLocked(em: EntityManager, ids: string[]): Promise<ConnectionRemoval> {
    if (ids.length === 0) return NOTHING_REMOVED;
    const revokes: Array<() => Promise<void>> = [];
    for (const row of await em.find(ConnectionEntity, { where: { id: In(ids) } })) {
      revokes.push(await this.revocation(em, row));
    }
    const environments = await this.slotEnvironmentsOf(em, ids);
    const { affected } = await em.delete(ConnectionEntity, { id: In(ids) });
    return {
      deleted: affected ?? 0,
      afterCommit: async () => {
        for (const revoke of revokes) await revoke();
        await this.reconcileRemoved(ids, environments);
      },
    };
  }

  // Read once the delete commits, so a pointer moved into `environments` meanwhile is listed here or its own reconcile reads the slot empty; fail-open, since the delete has committed.
  private async reconcileRemoved(ids: readonly string[], environments: readonly string[]): Promise<void> {
    try {
      await this.reconcileTriggers(await this.listenersOf(this.dataSource.manager, ids, environments));
    } catch (err) {
      this.logger.warn(
        `Connections ${ids.join(', ')}: what listens as them could not be read, so their removal reconciled nothing: ${errorMessage(err)}`,
      );
    }
  }

  /** Every ORG CLUSTER connection (env + its owner) — for the owner UI. */
  async listClusters(
    orgId: string,
  ): Promise<
    Array<ConnectionSummary & { environment: string | null; owner: { id: string; name: string | null } }>
  > {
    const rows: Array<{
      id: string;
      provider: string;
      display_name: string | null;
      auth_type: string;
      created_at: Date | null;
      status: string;
      status_reason: string | null;
      last_checked_at: Date | null;
      account: unknown;
      environment: string | null;
      owner_id: string;
      owner_name: string | null;
    }> = await this.dataSource.query(
      `SELECT c.id, c.provider, c.display_name, c.auth_type, c.created_at, c.status,
              c.status_reason, c.last_checked_at, c.account, c.environment,
              c.user_id AS owner_id, u.name AS owner_name
         FROM connections c LEFT JOIN users u ON u.id = c.user_id
        WHERE c.org_id = $1
        ORDER BY c.environment ASC, c.created_at DESC`,
      [orgId],
    );
    return rows.map((r) => ({
      id: r.id,
      provider: r.provider,
      display_name: r.display_name,
      auth_type: r.auth_type,
      created_at: r.created_at ? new Date(r.created_at).toISOString() : null,
      status: r.status,
      status_reason: r.status_reason,
      last_checked_at: r.last_checked_at ? new Date(r.last_checked_at).toISOString() : null,
      account: storedAccount(r.account),
      checkable: checkable(r.provider, r.auth_type),
      never_checked: neverChecked({ ...r, authType: r.auth_type, lastCheckedAt: r.last_checked_at }),
      environment: r.environment,
      owner: { id: r.owner_id, name: r.owner_name },
    }));
  }

  /** Delete a cluster connection (ORG-scoped, not user-scoped) + revoke its Composio account. */
  async deleteCluster(orgId: string, id: string): Promise<boolean> {
    return this.deleteAndRevoke({ id, orgId }, (em) => lockOrgForWrite(em, orgId));
  }

  /** Best-effort cascade revoking the row's Composio account with its scope's key as it is now; a failure must not resurrect the row — log and move on. */
  private async revocation(em: EntityManager, row: ConnectionEntity): Promise<() => Promise<void>> {
    const scope = scopeOfConnection(row);
    const accountId = row.authType === 'managed' ? this.connectedAccountIdOf(row) : null;
    if (!scope || !accountId) return () => Promise.resolve();
    const unrevoked = (err: unknown): void => {
      this.logger.warn(
        `Connection ${row.id}: Composio account ${accountId} could not be deleted: ${errorMessage(err)}`,
      );
    };
    const deleteAccount = await this.composio?.accountDeleter(scope, em).catch(unrevoked);
    if (!deleteAccount) return () => Promise.resolve();
    return () => deleteAccount(accountId).catch(unrevoked);
  }

  /**
   * The decrypted credential for the auth seam (null when not the user's row) — resolved at run time so the
   * secret never lands in a checkpoint; oauth2 refreshes near expiry, managed rows resolve to MANAGED_TOKEN_PREFIX.
   */
  async getCredential(userId: string, id: string): Promise<unknown> {
    const row = await this.dataSource.manager.findOne(ConnectionEntity, { where: { id, userId } });
    if (!row) return null;
    if (row.authType === 'managed') return await this.managedCredential(row);
    const credential = parsedCredential(this.encryption.decryptToken(row.credential));
    if (row.authType !== 'oauth2' || credential === null || typeof credential !== 'object') {
      return credential;
    }
    return this.freshOAuthCredential(row, credential as OAuthCredential);
  }

  /**
   * A managed row's sentinel credential: `access_token`/`secret_text` are never real tokens, `data` holds
   * non-secret account metadata. Not-yet-active rows throw; metadata enrichment degrades to the bare sentinel.
   */
  private async managedCredential(row: ConnectionEntity): Promise<Record<string, unknown>> {
    if (row.status !== 'active') {
      throw new Error(
        `Connection ${row.id} (${row.provider}) is not active yet — complete the connect flow, then retry`,
      );
    }
    const accountId = this.connectedAccountIdOf(row);
    if (!accountId) {
      throw new Error(`Connection ${row.id} (${row.provider}) has no Composio account reference`);
    }
    const sentinel = `${MANAGED_TOKEN_PREFIX}${accountId}`;
    const credential: Record<string, unknown> = { access_token: sentinel, secret_text: sentinel };

    const composio = this.composio;
    const scope = scopeOfConnection(row);
    if (composio && scope && (await composio.isConfigured(scope))) {
      try {
        const data = await composio.getAccountMetadata(scope, accountId);
        if (Object.keys(data).length > 0) credential.data = data;
      } catch (err) {
        const message = errorMessage(err);
        this.logger.warn(
          `Connection ${row.id} (${row.provider}): could not fetch account metadata: ${message}`,
        );
      }
    }
    return credential;
  }

  /** The Composio connected-account id stored in a managed row's credential blob. */
  /** Every Composio connected account this install holds a connection for — the only ones its triggers sit on. */
  async heldComposioAccounts(): Promise<Set<string>> {
    const rows = await this.dataSource.manager.find(ConnectionEntity, { where: { authType: 'managed' } });
    const held = new Set<string>();
    for (const row of rows) {
      const id = this.connectedAccountIdOf(row);
      if (id) held.add(id);
    }
    return held;
  }

  private connectedAccountIdOf(row: ConnectionEntity): string | null {
    try {
      const parsed: unknown = JSON.parse(this.encryption.decryptToken(row.credential));
      if (parsed !== null && typeof parsed === 'object') {
        const id = (parsed as Record<string, unknown>).connected_account_id;
        if (typeof id === 'string' && id) return id;
      }
    } catch {
      // fall through — a corrupt blob reads as "no reference"
    }
    return null;
  }

  /**
   * The oauth2 credential with a live access token, renewed within REFRESH_SKEW_MS of expiry; null once the connection is gone.
   * An EXPIRED token that cannot be renewed throws AND flips the row to `expired`; a still-valid one degrades to stored.
   */
  private async freshOAuthCredential(row: ConnectionEntity, credential: OAuthCredential): Promise<unknown> {
    if (!isDue(credential)) return credential;

    const expired = oauthExpiryOf(credential) <= Date.now();
    const cfg = this.oauthCfgForRow(row);
    if (!refreshTokenOf(credential) || !cfg) {
      const why = !refreshTokenOf(credential)
        ? 'no refresh_token was granted'
        : `provider "${row.provider}" is not configured`;
      if (expired) {
        await this.setStatus(row.id, 'expired', REASON_EXPIRED_NO_REFRESH);
        throw this.ended(row, `access token expired and ${why}`);
      }
      this.logger.warn(`Connection ${row.id} (${row.provider}) expires soon but ${why}`);
      return credential;
    }

    try {
      return await this.renew(row.id, cfg, isDue);
    } catch (err) {
      const message = errorMessage(err);
      if (expired) {
        // Only a refused grant means the refresh token is dead; an outage or a broken connection says nothing about it.
        if (err instanceof RenewalRefused) {
          if (!(await this.markDeclined(row.id, err))) return this.getCredential(row.userId, row.id);
          throw this.ended(row, `token refresh failed: ${message}`);
        }
        throw new Error(`Connection ${row.id} (${row.provider}): token refresh failed: ${message}`);
      }
      this.logger.warn(
        `Connection ${row.id} (${row.provider}): early refresh failed, using stored token: ${message}`,
      );
      return credential;
    }
  }

  // Its status already says so; the cause, in the provider's words, is for the operator.
  private ended({ id, provider }: ConnectionEntity, cause: string): AccountInactiveError {
    this.logger.warn(`Connection ${id} (${provider}): ${cause}`);
    return new AccountInactiveError(provider);
  }

  /** Renew the stored credential of `id` if it is `due`, null once it is gone: one renewal at a time, whose outcome whoever asks meanwhile shares, since a provider may take each refresh token only once. */
  private renew(
    id: string,
    cfg: OAuthProviderConfig,
    due: (credential: OAuthCredential) => boolean,
  ): Promise<OAuthCredential | null> {
    const underWay = this.renewals.get(id);
    if (underWay) return underWay;
    const renewal = this.refreshAndPersist(id, cfg, due).finally(() => this.renewals.delete(id));
    this.renewals.set(id, renewal);
    return renewal;
  }

  /** Redeem the refresh token stored now, persist the rotated set, and mark the row `active` — a successful grant IS a verification. */
  private async refreshAndPersist(
    id: string,
    cfg: OAuthProviderConfig,
    due: (credential: OAuthCredential) => boolean,
  ): Promise<OAuthCredential | null> {
    const row = await this.dataSource.manager.findOne(ConnectionEntity, { where: { id } });
    if (!row) return null;
    const credential = JSON.parse(this.encryption.decryptToken(row.credential)) as OAuthCredential;
    const refreshToken = refreshTokenOf(credential);
    if (!refreshToken || !due(credential)) return credential;

    const tokens = await refreshAccessToken(cfg, refreshToken).catch((err: unknown) => {
      throw err instanceof OAuthExchangeError ? new RenewalRefused(row.credential, err) : err;
    });
    const updated: OAuthCredential = {
      ...credential,
      access_token: tokens.access_token,
      token_type: tokens.token_type ?? credential.token_type ?? 'Bearer',
    };
    if (tokens.refresh_token) updated.refresh_token = tokens.refresh_token; // rotation
    if (tokens.scope) updated.scope = tokens.scope;
    if (typeof tokens.expires_in === 'number') {
      updated.expires_at = new Date(Date.now() + tokens.expires_in * 1000).toISOString();
    } else {
      // No expiry reported — drop the stale one so we don't refresh on every resolution.
      delete updated.expires_at;
    }
    await this.storeRenewed(id, this.encryption.encryptToken(JSON.stringify(updated)));
    await this.setStatus(id, 'active');
    return updated;
  }

  // The provider may take the old refresh token no more, so a new one the database refuses at first is offered again.
  private async storeRenewed(id: string, credential: string): Promise<void> {
    const until = Date.now() + STORE_FOR_MS;
    for (;;) {
      try {
        await this.dataSource.manager.update(ConnectionEntity, { id }, { credential });
        return;
      } catch (err) {
        if (Date.now() + STORE_AGAIN_AFTER_MS > until) throw err;
        this.logger.warn(`Connection ${id}: its renewed credential isn't stored yet: ${errorMessage(err)}`);
        await after(STORE_AGAIN_AFTER_MS);
      }
    }
  }

  /** Records that the provider declined to renew `id`; false when the credential it refused is no longer the stored one. */
  private markDeclined(id: string, { sent }: RenewalRefused): Promise<boolean> {
    return this.setStatus(id, 'expired', REASON_REFRESH_DECLINED, { credential: sent });
  }

  // ─── Health probe (POST /api/connections/:id/test) ───

  /**
   * A cheap liveness probe whose depth varies by auth type and is stated honestly in `detail`; null when not the user's row.
   * Indeterminate outcomes (provider/Composio unreachable) persist nothing — we learned nothing about the grant.
   */
  async test(userId: string, id: string): Promise<ConnectionTestResult | null> {
    const asked = now();
    const row = await this.dataSource.manager.findOne(ConnectionEntity, { where: { id, userId } });
    if (!row) return null;
    if (row.authType === 'managed') return this.probeManaged(row, asked);
    if (row.authType === 'oauth2') return this.probeOAuth2(row, asked);
    return this.probeStored(row, asked);
  }

  /** Managed rows: ask Composio for the connected account's current status. */
  private async probeManaged(row: ConnectionEntity, asked: Date): Promise<ConnectionTestResult | null> {
    const composio = this.composio;
    const scope = scopeOfConnection(row);
    if (!composio || !scope || !(await composio.isConfigured(scope))) {
      return {
        ok: false,
        status: row.status,
        detail: 'Managed connections are not configured for this account, so it cannot be checked.',
      };
    }
    const accountId = this.connectedAccountIdOf(row);
    if (!accountId) return this.found(row, asked, 'failed', REASON_UNREADABLE);
    let account: 'pending' | 'active' | 'expired' | 'failed';
    try {
      account = await composio.getAccountStatus(scope, accountId);
    } catch (err) {
      // 5xx/network and 4xx alike tell us nothing reliable about the grant, so the row keeps its status.
      const kind = err instanceof ComposioUpstreamError ? 'unreachable' : 'rejected the check';
      this.logger.warn(`Connection ${row.id} (${row.provider}): Composio ${kind}: ${errorMessage(err)}`);
      return {
        ok: false,
        status: row.status,
        detail: 'The connection service could not be reached — try again shortly.',
      };
    }
    if (account === 'active') {
      return this.found(row, asked, 'active', null, 'The provider reports this connection as active.');
    }
    if (account === 'pending') {
      return {
        ok: false,
        status: row.status,
        detail: 'The sign-in was never finished — reconnect to complete it.',
      };
    }
    const reason = account === 'expired' ? REASON_PROVIDER_EXPIRED : REASON_BROKEN;
    return this.found(row, asked, account, reason);
  }

  /** oauth2 rows: a forced refresh when possible, else an expiry check on the stored token. */
  private async probeOAuth2(row: ConnectionEntity, asked: Date): Promise<ConnectionTestResult | null> {
    let credential: OAuthCredential;
    try {
      const parsed: unknown = JSON.parse(this.encryption.decryptToken(row.credential));
      if (parsed === null || typeof parsed !== 'object') throw new Error('credential is not an object');
      credential = parsed as OAuthCredential;
    } catch {
      await this.setStatus(row.id, 'failed', REASON_UNREADABLE);
      return { ok: false, status: 'failed', detail: REASON_UNREADABLE };
    }

    const cfg = this.oauthCfgForRow(row);
    if (refreshTokenOf(credential) && cfg) {
      try {
        const renewed = await this.renew(row.id, cfg, () => true);
        return renewed && { ok: true, status: 'active', detail: 'Access was renewed with the provider.' };
      } catch (err) {
        const message = errorMessage(err);
        this.logger.warn(`Connection ${row.id} (${row.provider}): test refresh failed: ${message}`);
        if (err instanceof RenewalRefused) {
          // The provider SAW the grant and said no — the refresh token is dead, unless a newer one is stored by now.
          if (!(await this.markDeclined(row.id, err))) return this.standing(row.id);
          return { ok: false, status: 'expired', detail: REASON_REFRESH_DECLINED };
        }
        // Indeterminate: keep the current status, and say why when trying again cannot help.
        return {
          ok: false,
          status: row.status,
          detail:
            err instanceof ActionError && !err.retryable
              ? err.message
              : 'The provider could not be reached — try again shortly.',
        };
      }
    }

    // No refresh path: the stored token's expiry is all that can be checked.
    const expiresAt = oauthExpiryOf(credential);
    if (!Number.isNaN(expiresAt) && expiresAt <= Date.now()) {
      await this.setStatus(row.id, 'expired', REASON_EXPIRED_NO_REFRESH);
      return { ok: false, status: 'expired', detail: REASON_EXPIRED_NO_REFRESH };
    }
    const until = Number.isNaN(expiresAt)
      ? ''
      : `It is good until ${utcMinute(new Date(expiresAt))} at most. `;
    return this.notAsked(
      row,
      asked,
      `We can't check this sign-in, because the app gave no way to renew it. ${until}The next run will show whether it works.`,
    );
  }

  /** token/API-key rows: the app is asked where it has a read for that, else shape only. Honest about the depth. */
  private async probeStored(row: ConnectionEntity, asked: Date): Promise<ConnectionTestResult | null> {
    const credential = this.storedKey(row);
    if (credential === undefined) return this.found(row, asked, 'failed', REASON_KEY_UNREADABLE);
    const answer = await this.askApp(row, credential);
    if (answer === null) return this.notAsked(row, asked, NOTE_KEY_NOT_ASKED);
    const { verdict, account } = answer;
    if (account) await this.recordAccount(row.id, account, { credential: row.credential });
    if (verdict === 'refused') return this.found(row, asked, 'failed', REASON_KEY_REFUSED);
    if (verdict === 'limited') return this.found(row, asked, 'active', noteKeyLimited(row.provider));
    if (verdict === 'unknown') {
      await this.noteUnchecked(row, asked);
      const standing = await this.standing(row.id);
      return standing && { ok: false, status: standing.status, detail: NOTE_KEY_UNCHECKED };
    }
    return this.found(row, asked, 'active', null, 'The app accepts this key.');
  }

  /** Answers for a connection whose app can't be asked: it can be read, so it counts as connected, and no check is noted on it. */
  private async notAsked(
    row: ConnectionEntity,
    asked: Date,
    detail: string,
  ): Promise<ConnectionTestResult | null> {
    if (row.status !== 'active') {
      await this.setStatus(row.id, 'active', null, { asked, credential: row.credential });
    }
    const standing = await this.standing(row.id);
    return standing && { unchecked: true, ok: false, status: standing.status, detail };
  }

  /** The pasted key a row holds; undefined when it can no longer be read. */
  storedKey(row: ConnectionEntity): unknown {
    try {
      const decrypted = this.encryption.decryptToken(row.credential);
      return decrypted ? parsedCredential(decrypted) : undefined;
    } catch {
      return undefined;
    }
  }

  /** What `row`'s app says of `credential`, stored on it or not; null where it can't be asked. */
  async askApp(row: ConnectionEntity, credential: unknown): Promise<KeyAnswer | null> {
    try {
      return await askAboutKey(row.provider, credential, this.keyCheckFetch);
    } catch (err) {
      // Its name only: what broke may quote the key.
      const what = err instanceof Error ? err.name : typeof err;
      this.logger.warn(`Connection ${row.id} (${row.provider}): the check of its key broke off with ${what}`);
      return { verdict: 'unknown', account: null };
    }
  }

  /** Records what a check found and answers with it, or with what a later one has written; null once the connection is gone. */
  private async found(
    row: ConnectionEntity,
    asked: Date,
    status: ConnectionHealthStatus,
    reason: string | null,
    detail = reason ?? '',
  ): Promise<ConnectionTestResult | null> {
    if (await this.setStatus(row.id, status, reason, { asked, credential: row.credential })) {
      return { ok: status === 'active' && reason === null, status, detail };
    }
    return this.standing(row.id);
  }

  private async standing(id: string): Promise<ConnectionTestResult | null> {
    const row = await this.dataSource.manager.findOne(ConnectionEntity, { where: { id } });
    if (!row) return null;
    const { status, statusReason } = row;
    const ok = status === 'active' && !statusReason;
    return { ok, status, detail: statusReason ?? 'A check made since found it working.' };
  }

  // Nothing was learned, so an active connection only says that, unless its last check left something to say or one that asked later has written; any other keeps its status and reason.
  private async noteUnchecked({ id, credential }: ConnectionEntity, asked: Date): Promise<void> {
    await rawQuery(
      this.dataSource.manager,
      `UPDATE connections SET status_reason = $2
        WHERE id = $1 AND status = 'active' AND status_reason IS NULL AND credential = $5
          AND (last_checked_at IS NULL OR last_checked_at <= $3 OR last_checked_at > $4)`,
      [id, NOTE_KEY_UNCHECKED, asked, now(), credential],
    );
  }
}

/** A stored credential as its rail takes it: an object, or a bare token. */
function parsedCredential(decrypted: string): unknown {
  try {
    return JSON.parse(decrypted) as unknown;
  } catch {
    return decrypted;
  }
}

/** The credential's absolute expiry in epoch ms, or NaN when absent/unparseable. */
function oauthExpiryOf(credential: OAuthCredential): number {
  return typeof credential.expires_at === 'string' ? Date.parse(credential.expires_at) : NaN;
}

function isDue(credential: OAuthCredential): boolean {
  return oauthExpiryOf(credential) - Date.now() <= REFRESH_SKEW_MS;
}

function refreshTokenOf(credential: OAuthCredential): string | null {
  return typeof credential.refresh_token === 'string' ? credential.refresh_token : null;
}

function withoutSecret(byo: ByoOAuthClient | null): Partial<OwnOAuthApp> {
  if (!byo) return {};
  return {
    client_id: byo.clientId,
    auth_url: byo.authUrl,
    token_url: byo.tokenUrl,
    scopes: byo.scopes,
    use_pkce: byo.usePkce,
  };
}

/** A connection as its owner is told of it. */
export function toSummary(e: ConnectionEntity): ConnectionSummary {
  return {
    id: e.id,
    provider: e.provider,
    display_name: e.displayName,
    auth_type: e.authType,
    created_at: e.createdAt ? e.createdAt.toISOString() : null,
    status: e.status || 'active',
    status_reason: e.statusReason ?? null,
    last_checked_at: e.lastCheckedAt ? e.lastCheckedAt.toISOString() : null,
    account: storedAccount(e.account),
    checkable: checkable(e.provider, e.authType),
    never_checked: neverChecked(e),
  };
}

const ACCOUNT_COLUMNS = 'c.id, c.user_id, c.status, c.status_reason, c.provider, c.auth_type, c.key_revision';

interface AccountRow {
  id: string;
  user_id: string;
  status: string;
  status_reason: string | null;
  provider: string;
  auth_type: string;
  key_revision: number;
}

function accountIn(row: AccountRow): OwnAccount {
  const key = pastedKeyIn(row);
  return {
    provider: row.provider,
    status: row.status,
    managed: row.auth_type === 'managed',
    ...(key ? { key } : {}),
  };
}

const slotAccountIn = (row: AccountRow | undefined): SlotAccount | null =>
  row ? { id: row.id, ownerUserId: row.user_id, ...accountIn(row) } : null;

async function slotAccount(
  em: EntityManager,
  environmentId: string,
  app: string,
): Promise<SlotAccount | null> {
  const rows = await rawQuery<AccountRow>(
    em,
    `SELECT ${ACCOUNT_COLUMNS}
       FROM environment_connections ec
       JOIN connections c ON c.id = ec.connection_id
      WHERE ec.environment_id = $1 AND ec.app = $2`,
    [environmentId, app],
  );
  return slotAccountIn(rows[0]);
}

async function clusterAccount(
  em: EntityManager,
  orgId: string,
  environment: string,
  provider: string,
): Promise<SlotAccount | null> {
  const rows = await rawQuery<AccountRow>(
    em,
    `SELECT ${ACCOUNT_COLUMNS} FROM connections c
      WHERE c.org_id = $1 AND c.environment = $2 AND c.provider = $3 LIMIT 1`,
    [orgId, environment, provider],
  );
  return slotAccountIn(rows[0]);
}

async function ownAccounts(
  em: EntityManager,
  userId: string,
  ids: readonly string[],
): Promise<Map<string, OwnAccount>> {
  const shaped = ids.filter(isIdShape);
  if (shaped.length === 0) return new Map();
  const rows = await rawQuery<AccountRow>(
    em,
    `SELECT ${ACCOUNT_COLUMNS} FROM connections c WHERE c.user_id = $1 AND c.id = ANY($2::uuid[])`,
    [userId, shaped],
  );
  const byId = new Map(rows.map((row) => [row.id.toLowerCase(), accountIn(row)]));
  return new Map(
    shaped.flatMap((id) => {
      const own = byId.get(id.toLowerCase());
      return own ? [[id, own] as const] : [];
    }),
  );
}

async function servingAccounts(
  em: EntityManager,
  userId: string,
  apps: readonly string[],
): Promise<ServingAccount[]> {
  const providers = [...new Set(apps.flatMap(providersServing))];
  if (providers.length === 0) return [];
  const rows = await rawQuery<AccountRow>(
    em,
    `SELECT ${ACCOUNT_COLUMNS} FROM connections c
      WHERE c.user_id = $1 AND c.org_id IS NULL AND c.provider = ANY($2::text[])
        AND (c.status = 'active' OR c.auth_type = 'token')
      ORDER BY c.created_at DESC, c.id DESC`,
    [userId, providers],
  );
  return rows.map((row) => {
    const { provider, managed, key } = accountIn(row);
    return { id: row.id, provider, managed, ...(key ? { key } : {}) };
  });
}
