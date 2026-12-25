import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { type DataSource, In, IsNull } from 'typeorm';

import type { Principal } from '../auth/principal';
import { EncryptionService } from '../common/crypto/encryption.service';
import { DomainError } from '../common/domain-error';
import { whole } from '../common/whole-json';
import { ConnectionEntity } from '../database/entities/connection.entity';
import { WorkflowEntity } from '../database/entities/workflow.entity';
import { now } from '../database/ids';
import { rawQuery } from '../database/raw-query';
import { PolicyService } from '../policy/policy.service';
import type { ConnectionWebhook } from '../triggers/activation-health';
import { TriggerSignalsService } from '../triggers/trigger-signals.service';
import { type AccountIdentity, describeAccount, storedAccount } from './account-identity';
import {
  type ConnectionSummary,
  ConnectionsService,
  NOTE_KEY_NOT_ASKED,
  NOTE_KEY_UNCHECKED,
  noteKeyLimited,
  toSummary,
} from './connections.service';
import { holdsKey, type KeyAnswer, neverAnothers } from './key-check';

export interface KeyReplacement {
  /** The new key, in the shape a new connection takes it. */
  credential: unknown;
  /** Replace it though the app gave no clear answer about the new one. */
  unchecked?: boolean;
  /** The id of the account the person was told the new key belongs to. */
  accountId?: string;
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
  /** What the check of the new key left open; null when the app accepts it. */
  detail: string | null;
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
    const { credential } = replacement;
    if (!holdsKey(row.provider, credential)) throw new DomainError('There is no key in what was sent', 400);

    const answer = await this.connections.askApp(row, credential);
    if (answer?.verdict === 'refused') {
      throw new DomainError('The app refuses this key, so the old one stays', 422, { code: 'KEY_REFUSED' });
    }
    if (answer?.verdict === 'unknown' && !replacement.unchecked) {
      throw new DomainError('The app gave no clear answer about this key, so the old one stays', 409, {
        code: 'KEY_UNCHECKED',
      });
    }
    if (answer?.account) await this.mustBeTold(row, answer.account, replacement.accountId);

    const replaced = await this.store(row, credential, answer);
    return {
      connection: toSummary(replaced),
      detail: replaced.statusReason ?? (answer ? null : NOTE_KEY_NOT_ASKED),
      webhooks: await this.setUpAgain(principal, row),
    };
  }

  // Steps and webhooks go on as whoever the key belongs to, so a person hears of another account before anything is saved.
  private async mustBeTold(
    row: ConnectionEntity,
    account: AccountIdentity,
    toldId: string | undefined,
  ): Promise<void> {
    const stored = storedAccount(row.account);
    const was = stored?.id ? stored : await this.accountOfOldKey(row);
    if (was?.id === account.id) return;
    if (was && neverAnothers(row.provider, was)) {
      throw new DomainError(
        `This key belongs to ${describeAccount(account)}, and this connection to ${describeAccount(was)} — connect it as a new one instead`,
        422,
        { code: 'OTHER_ACCOUNT', account, was },
      );
    }
    if (toldId === account.id) return;
    const instead = was ? `, not to ${describeAccount(was)}` : '';
    throw new DomainError(`This key belongs to ${describeAccount(account)}${instead}`, 409, {
      code: 'CONFIRM_ACCOUNT',
      account,
      was,
    });
  }

  private async accountOfOldKey(row: ConnectionEntity): Promise<AccountIdentity | null> {
    if (row.status !== 'active') return null;
    const key = this.connections.storedKey(row);
    return key === undefined ? null : ((await this.connections.askApp(row, key))?.account ?? null);
  }

  // Only over the key it was judged beside: another replacement, or the connection's end, may have come first.
  private async store(
    row: ConnectionEntity,
    credential: unknown,
    answer: KeyAnswer | null,
  ): Promise<ConnectionEntity> {
    const em = this.dataSource.manager;
    const ts = now();
    const heard = answer !== null && answer.verdict !== 'unknown';
    const { affected } = await em.update(
      ConnectionEntity,
      { id: row.id, credential: row.credential },
      {
        credential: this.encryption.encryptToken(JSON.stringify(credential)),
        keyRevision: () => 'key_revision + 1',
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
      throw new DomainError('The key of this connection was replaced a moment ago — look at it again', 409, {
        code: 'KEY_CHANGED',
      });
    }
    return replaced;
  }

  // None of the apps says whether a webhook outlives the key that made it, so each is registered again.
  private async setUpAgain(
    principal: Principal,
    { id, status: before }: ConnectionEntity,
  ): Promise<KeyReplaced['webhooks']> {
    const waitedFor = await this.workflowsWithWebhooks(id);
    // What else listens as it was held only while it didn't count as working (#11).
    const held = before === 'active' ? [] : await this.connections.listeningAs(id);
    for (const workflowId of held)
      if (!waitedFor.includes(workflowId)) await this.signals.enqueue(workflowId);
    const settled = await this.signals.settleAll(waitedFor);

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

function told(
  { workflow_id, environment }: ConnectionWebhook,
  names: ReadonlyMap<string, string>,
  reason: string | null,
): WebhookAfterKey[] {
  const workflow_name = names.get(workflow_id);
  return workflow_name === undefined ? [] : [{ workflow_id, workflow_name, environment, reason }];
}
