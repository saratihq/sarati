import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { type DataSource, type EntityManager, In, IsNull } from 'typeorm';

import type { Principal } from '../auth/principal';
import { EncryptionService } from '../common/crypto/encryption.service';
import { DomainError } from '../common/domain-error';
import { whole } from '../common/whole-json';
import { ConnectionEntity } from '../database/entities/connection.entity';
import { WorkflowEntity } from '../database/entities/workflow.entity';
import { now } from '../database/ids';
import { rawQuery } from '../database/raw-query';
import { EventsService } from '../events/events.service';
import { deepEqual } from '../ir/models';
import { PolicyService } from '../policy/policy.service';
import type { ConnectionWebhook } from '../triggers/activation-health';
import { TriggerSignalsService } from '../triggers/trigger-signals.service';
import { type AccountIdentity, accountLabel, namedApart, storedAccount } from './account-identity';
import { appName } from './app-name';
import {
  type ConnectionSummary,
  ConnectionsService,
  NOTE_KEY_NOT_ASKED,
  NOTE_KEY_UNCHECKED,
  noteKeyLimited,
  toSummary,
} from './connections.service';
import { holdsKey, type KeyAnswer, type KeyMode, keyMode, neverAnothers } from './key-check';

export interface KeyReplacement {
  /** The new key, in the shape a new connection takes it. */
  credential: unknown;
  /** The {@link KeyQuestion.confirm} of the question the person said yes to. */
  confirmed?: string;
}

/** What a new key changes beside itself. */
interface KeyChange {
  account: AccountIdentity | null;
  was: AccountIdentity | null;
  /** Whether it is known to be the same account's. */
  same: boolean;
  /** Set where one key is for an app's test data and the other for its live data. */
  mode: { was: KeyMode; now: KeyMode } | null;
}

/** What a person must say yes to before a key is replaced: that it isn't known to work, or that it isn't known to be the same account's. */
export interface KeyQuestion extends Pick<KeyChange, 'account' | 'was' | 'mode'> {
  code: 'KEY_UNCHECKED' | 'CONFIRM_ACCOUNT' | 'KEY_MODE' | 'ACCOUNT_UNKNOWN';
  /** Sent back as `confirmed`, it answers this question and no other. */
  confirm: string;
}

/** A webhook that starts no runs with the new key, named only where the person may open its workflow. */
export interface WebhookAfterKey {
  workflow_id: string;
  workflow_name: string;
  environment: string;
  /** Why, in the app's own words; null while it is still being set up. */
  reason: string | null;
}

export interface KeyReplaced {
  connection: ConnectionSummary;
  /** How often its key was replaced, this time included: a refusal of an earlier one is over. */
  key_revision: number;
  /** What the check of the new key left open; null when the app accepts it. */
  detail: string | null;
  /** Whether the new key is known to belong to the same account as the old one. */
  same_account: boolean;
  /** What becomes of its triggers' events: those since the old key stopped working come in now, or, as another account, what waited is dropped and they start from now; null where neither applies. */
  events: 'catching_up' | 'from_now' | null;
  webhooks: {
    /** Registered again with the new key. */
    listening: number;
    failed: WebhookAfterKey[];
    /** Failed ones in workflows the person can't open. */
    failed_unlisted: number;
    setting_up: WebhookAfterKey[];
    setting_up_unlisted: number;
  };
}

const NOT_FOUND = 'Connection not found';

/** Puts a new pasted key in the place of a connection's old one: its id, and all that names it, stays. */
@Injectable()
export class KeyReplacementService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly encryption: EncryptionService,
    private readonly connections: ConnectionsService,
    private readonly signals: TriggerSignalsService,
    private readonly policy: PolicyService,
    private readonly events: EventsService,
  ) {}

  /** Asks the app about the new key first; whatever it throws has changed nothing. */
  async replace(principal: Principal, id: string, replacement: KeyReplacement): Promise<KeyReplaced> {
    const row = await this.dataSource.manager.findOne(ConnectionEntity, {
      where: { id, userId: principal.user.id, orgId: IsNull() },
    });
    if (!row) throw new DomainError(NOT_FOUND, 404);
    if (row.authType !== 'token') {
      throw new DomainError(
        'This connection was made by signing in, so it has no key to replace — reconnect it instead',
        400,
        { code: 'NO_KEY' },
      );
    }
    const { credential, confirmed } = replacement;
    if (!holdsKey(row.provider, credential)) throw new DomainError('There is no key in what was sent', 400);

    const answer = await this.connections.askApp(row, credential);
    if (answer?.verdict === 'refused') {
      throw new DomainError('The app refuses this key, so the old one stays', 422, { code: 'KEY_REFUSED' });
    }
    const change = await this.changeOf(row, credential, answer);
    const question = questionOf(row.provider, answer, change);
    if (question && question.confirm !== confirmed) {
      const { text, ...asked } = question;
      throw new DomainError(text, 409, { ...asked });
    }

    const replaced = await this.store(principal, row, credential, answer, change.same);
    return {
      connection: toSummary(replaced),
      key_revision: replaced.keyRevision,
      detail: replaced.statusReason ?? (answer ? null : NOTE_KEY_NOT_ASKED),
      same_account: change.same,
      events: await this.eventsAfter(row, change.same),
      webhooks: await this.setUpAgain(principal, row, change.same),
    };
  }

  // Steps and triggers go on as whoever the key belongs to.
  private async changeOf(
    row: ConnectionEntity,
    credential: unknown,
    answer: KeyAnswer | null,
  ): Promise<KeyChange> {
    const old = this.connections.storedKey(row);
    const account = answer?.account ?? null;
    const stored = storedAccount(row.account);
    const was = stored?.id ? stored : account && (await this.accountOfOldKey(row, old));
    if (account && was && was.id !== account.id && neverAnothers(row.provider, was)) {
      const [its, ours] = namedApart(account, was);
      throw new DomainError(
        `This key belongs to ${its}, and this connection to ${ours} — connect it as a new one instead`,
        422,
        { code: 'OTHER_ACCOUNT', account, was },
      );
    }
    const [wasMode, mode] = [keyMode(row.provider, old), keyMode(row.provider, credential)];
    return {
      account,
      was,
      same: deepEqual(old, credential) || (account !== null && was?.id === account.id),
      mode: wasMode && mode && wasMode !== mode ? { was: wasMode, now: mode } : null,
    };
  }

  private async accountOfOldKey(row: ConnectionEntity, key: unknown): Promise<AccountIdentity | null> {
    if (row.status !== 'active' || key === undefined) return null;
    return (await this.connections.askApp(row, key))?.account ?? null;
  }

  // Only over the key it was judged beside: another replacement, or the connection's end, may have come first.
  private async store(
    principal: Principal,
    row: ConnectionEntity,
    credential: unknown,
    answer: KeyAnswer | null,
    same: boolean,
  ): Promise<ConnectionEntity> {
    const ts = now();
    const heard = answer !== null && answer.verdict !== 'unknown';
    return this.dataSource.transaction(async (em) => {
      await this.tellWorkspaces(em, principal, row, same);
      const { affected } = await em.update(
        ConnectionEntity,
        { id: row.id, userId: row.userId, credential: row.credential },
        {
          credential: this.encryption.encryptToken(JSON.stringify(credential)),
          keyRevision: () => 'key_revision + 1',
          ...(same ? {} : { accountRevision: () => 'key_revision + 1' }),
          status: 'active',
          statusReason: reasonAfter(row.provider, answer),
          lastCheckedAt: heard ? ts : null,
          account: whole(answer?.account ?? null),
          accountCheckedAt: answer?.account ? ts : null,
        },
      );
      const replaced = await em.findOne(ConnectionEntity, { where: { id: row.id } });
      if (!replaced) throw new DomainError(NOT_FOUND, 404);
      if (affected !== 1) {
        throw new DomainError(
          'The key of this connection was replaced a moment ago — look at it again',
          409,
          {
            code: 'KEY_CHANGED',
          },
        );
      }
      return replaced;
    });
  }

  // An environment runs as this connection for a whole workspace, whose admins had no part in this.
  private async tellWorkspaces(
    em: EntityManager,
    principal: Principal,
    { id, provider }: ConnectionEntity,
    same: boolean,
  ): Promise<void> {
    const rows = await rawQuery<{ org_id: string; environments: string[] }>(
      em,
      `SELECT e.org_id, array_agg(DISTINCT e.name::text ORDER BY e.name::text) AS environments
         FROM environment_connections ec JOIN environments e ON e.id = ec.environment_id
        WHERE ec.connection_id = $1 GROUP BY e.org_id ORDER BY e.org_id`,
      [id],
    );
    for (const { org_id: orgId, environments } of rows) {
      await this.events.emit(em, {
        orgId,
        by: principal,
        type: 'connection.key_replaced',
        subjectType: 'connection',
        subjectId: id,
        payload: { app: provider, environments, same_account: same },
      });
    }
  }

  // A trigger that checks its app goes on from where it stopped as the same account, and any starts from now as another (#11, #23).
  private async eventsAfter(row: ConnectionEntity, same: boolean): Promise<KeyReplaced['events']> {
    if (same && row.status === 'active') return null;
    const [found] = await rawQuery<{ any: boolean }>(
      this.dataSource.manager,
      `SELECT EXISTS (SELECT 1 FROM runtime_trigger_activations
                       WHERE connection_id = $1 AND NOT paused AND (kind = 'polling' OR NOT $2::boolean)) AS any`,
      [row.id, same],
    );
    if (!found?.any) return null;
    return same ? 'catching_up' : 'from_now';
  }

  // None of the apps says whether a webhook outlives the key that made it, so each is registered again.
  private async setUpAgain(
    principal: Principal,
    { id, status: before }: ConnectionEntity,
    same: boolean,
  ): Promise<KeyReplaced['webhooks']> {
    const waitedFor = await this.workflowsWithWebhooks(id);
    // What else listens as it goes on by itself, unless it was held while the key didn't work or starts anew as another account (#11).
    const others = same && before === 'active' ? [] : await this.connections.listeningAs(id);
    for (const workflowId of others)
      if (!waitedFor.includes(workflowId)) await this.signals.enqueue(workflowId);
    const settled = await this.signals.settleEach(waitedFor);

    const webhooks = await this.signals.webhooksOf(id);
    const silent = webhooks.filter(({ listening }) => !listening);
    const failed = silent.filter((w) => settled.has(w.workflow_id) && w.last_error !== null);
    const settingUp = silent.filter((w) => !failed.includes(w));
    const names = await this.openable(principal, silent);
    const named = failed.flatMap((w) => told(w, names, w.last_error));
    const waiting = settingUp.flatMap((w) => told(w, names, null));
    return {
      listening: webhooks.length - silent.length,
      failed: named,
      failed_unlisted: failed.length - named.length,
      setting_up: waiting,
      setting_up_unlisted: settingUp.length - waiting.length,
    };
  }

  // One held back for want of a working account, too: the new key may be what it waited for.
  private async workflowsWithWebhooks(id: string): Promise<string[]> {
    const rows = await rawQuery<{ workflow_id: string }>(
      this.dataSource.manager,
      `SELECT DISTINCT workflow_id FROM runtime_trigger_activations
        WHERE kind = 'registered_webhook'
          AND (connection_id = $1 OR (connection_id IS NULL AND environment_id IN
                (SELECT environment_id FROM environment_connections WHERE connection_id = $1)))`,
      [id],
    );
    return rows.map((row) => row.workflow_id);
  }

  private async openable(
    principal: Principal,
    webhooks: readonly ConnectionWebhook[],
  ): Promise<ReadonlyMap<string, string>> {
    const ids = [...new Set(webhooks.map((w) => w.workflow_id))];
    if (ids.length === 0) return new Map();
    const rows = await this.dataSource.manager.find(WorkflowEntity, {
      where: { id: In(ids) },
      select: { id: true, name: true, orgId: true, userId: true },
    });
    const names = new Map<string, string>();
    for (const { id, name, orgId, userId } of rows) {
      if (await this.policy.can(principal, 'read', { orgId, ownerUserId: userId })) names.set(id, name);
    }
    return names;
  }
}

function reasonAfter(provider: string, answer: KeyAnswer | null): string | null {
  if (answer?.verdict === 'limited') return noteKeyLimited(provider);
  return answer?.verdict === 'unknown' ? NOTE_KEY_UNCHECKED : null;
}

// One question answers all that is open: a key the app says nothing clear about is nobody's known one either.
function questionOf(
  provider: string,
  answer: KeyAnswer | null,
  { account, was, same, mode }: KeyChange,
): (KeyQuestion & { text: string }) | null {
  const ask = (code: KeyQuestion['code'], text: string): KeyQuestion & { text: string } => ({
    code,
    confirm: [code, account?.id, mode?.now].filter(Boolean).join(':'),
    account,
    was,
    mode,
    text,
  });
  if (answer?.verdict === 'unknown') {
    return ask('KEY_UNCHECKED', 'The app gave no clear answer about this key, so the old one stays');
  }
  if (same) return null;
  if (account) {
    const whose = was ? namedApart(account, was).join(', not to ') : accountLabel(account);
    return ask('CONFIRM_ACCOUNT', `This key belongs to ${whose}`);
  }
  if (mode) return ask('KEY_MODE', `This is a ${mode.now} key, and the old one a ${mode.was} key`);
  return ask('ACCOUNT_UNKNOWN', `${appName(provider)} doesn't say which account this key belongs to`);
}

function told(
  { workflow_id, environment }: ConnectionWebhook,
  names: ReadonlyMap<string, string>,
  reason: string | null,
): WebhookAfterKey[] {
  const workflow_name = names.get(workflow_id);
  return workflow_name === undefined ? [] : [{ workflow_id, workflow_name, environment, reason }];
}
