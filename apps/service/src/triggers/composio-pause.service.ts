import { Injectable, Logger } from '@nestjs/common';

import { runBounded } from '../common/bounded';
import { errorMessage } from '../common/error-message';
import { appName } from '../connections/app-name';
import type { ListedTriggerInstance } from '../connections/composio.provider';
import { ConnectionsService } from '../connections/connections.service';
import type { RuntimeTriggerActivationEntity } from '../database/entities/runtime-trigger-activation.entity';
import { appSlugOf } from '../providers/sdk-actions.registry';
import { type ActivationOutcome, failedAt, faultOf, pauseEnded } from './activation-fault';
import { actualOf } from './canvas/activation-row';
import { applyFinished } from './canvas/trigger-activation';

/** What Composio's list says of a trigger: it runs; it is paused and its account has ended; or it is paused though its account works, and a renewal didn't change that. */
export type PauseFinding = 'running' | 'account_ended' | 'still_paused';

type AccountState = 'works' | 'ended' | 'unknown';

const ACCOUNTS_ASKED_AT_ONCE = 5;

/** Notices that Composio paused a trigger, which it tells nobody. */
@Injectable()
export class ComposioPauseService {
  private readonly logger = new Logger(ComposioPauseService.name);
  /** By Composio project: what the look before this one found paused though its account works. */
  private readonly pausedBefore = new Map<string, ReadonlySet<string>>();

  constructor(private readonly connections: ConnectionsService) {}

  /** What `listed`, all of `project`'s triggers, says of `rows`, by activation; one that nothing is known of yet is left out. An account that has ended is recorded as its Test records it; once `signal` aborts no other is asked for. */
  async findings(
    project: string,
    listed: readonly ListedTriggerInstance[],
    rows: readonly RuntimeTriggerActivationEntity[],
    signal?: AbortSignal,
  ): Promise<Map<string, PauseFinding>> {
    const instances = new Map(listed.map((instance) => [instance.id, instance]));
    const before = this.pausedBefore.get(project) ?? new Set<string>();
    const paused = new Set<string>();
    const accounts = new Map<string, Promise<AccountState>>();
    const found = new Map<string, PauseFinding>();
    await runBounded(rows, ACCOUNTS_ASKED_AT_ONCE, async (row) => {
      const instance = instances.get(row.composioTriggerInstanceId ?? '');
      if (!instance) return;
      if (!instance.pause) {
        found.set(row.id, 'running');
        return;
      }
      const account = signal?.aborted ? 'unknown' : await this.askedOnce(accounts, row, instance);
      if (account === 'ended') found.set(row.id, 'account_ended');
      if (account === 'works' && before.has(instance.id)) found.set(row.id, 'still_paused');
      if (account === 'works' || (account === 'unknown' && before.has(instance.id))) paused.add(instance.id);
    });
    this.pausedBefore.set(project, paused);
    return found;
  }

  private askedOnce(
    accounts: Map<string, Promise<AccountState>>,
    row: RuntimeTriggerActivationEntity,
    { connectedAccountId }: ListedTriggerInstance,
  ): Promise<AccountState> {
    const { connectionId, connectionOwnerUserId: owner } = row;
    if (!connectionId || !owner || !connectedAccountId) return Promise.resolve('unknown');
    const key = `${connectionId} ${connectedAccountId}`;
    const asked =
      accounts.get(key) ??
      this.stateOf(owner, connectionId, connectedAccountId).catch((err: unknown): AccountState => {
        this.logger.warn(`connection ${connectionId}: its account was not looked at: ${errorMessage(err)}`);
        return 'unknown';
      });
    accounts.set(key, asked);
    return asked;
  }

  private async stateOf(
    owner: string,
    connectionId: string,
    connectedAccountId: string,
  ): Promise<AccountState> {
    const ref = await this.connections.managedRef(owner, connectionId);
    if (ref?.connectedAccountId !== connectedAccountId || ref.status === 'pending') return 'unknown';
    if (ref.status !== 'active') return 'ended';
    const tested = await this.connections.test(owner, connectionId);
    if (tested?.ok) return 'works';
    return tested?.status === 'expired' || tested?.status === 'failed' ? 'ended' : 'unknown';
  }
}

/** What an activation, `heldBack` by its slot or not, holds once `finding` is known of the list read at `listedAt`; null when that is what it holds already. */
export function afterFinding(
  row: RuntimeTriggerActivationEntity,
  finding: PauseFinding,
  listedAt: Date,
  heldBack: boolean,
): ActivationOutcome | null {
  const known = faultOf(row)?.during === 'pause';
  if (finding === 'running') return known ? pauseEnded(row) : null;
  const heardSince = row.lastPolledAt !== null && row.lastPolledAt > listedAt;
  if (known || heardSince || !applyFinished(actualOf(row))) return null;
  if (row.held && row.lastError !== null)
    return failedAt(row, { during: 'pause', cause: 'account', reason: row.lastError });
  if (finding === 'account_ended' || heldBack) return null;
  const app = appName(appSlugOf(row.triggerType));
  const reason = `${app} no longer sends events for this trigger, so it starts no runs.`;
  return failedAt(row, { during: 'pause', cause: 'refused', reason });
}
