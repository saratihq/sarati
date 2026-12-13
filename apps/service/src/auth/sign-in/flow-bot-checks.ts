import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';

import { ShutdownDeadline, settlesWithin } from '../../common/shutdown-deadline';
import { rawMutate, rawQuery } from '../../database/raw-query';
import {
  BOT_TOKEN_LIFETIME_MS,
  BotCheck,
  botCheckFailed,
  botCheckUnavailable,
  type BotVerdict,
} from '../bot-check';

interface KeptCheck {
  bot_token: string | null;
  bot_check_key: string | null;
  bot_verdict: BotVerdict | null;
  created_at: Date;
}

/** The bot check a Google or GitHub sign-in began with: Cloudflare is asked as the sign-in starts, while its token lives, without the start waiting, and the verdict is kept on the flow's row for a completion that would make an account. */
@Injectable()
export class FlowBotChecks implements OnModuleDestroy {
  private readonly logger = new Logger(FlowBotChecks.name);
  private readonly asking = new Map<string, Promise<BotVerdict>>();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly botCheck: BotCheck,
    private readonly deadline: ShutdownDeadline,
  ) {}

  /** Ask Cloudflare about `token` under idempotency `key` without waiting, and keep its verdict on the flow `stateHash` names. */
  begin(stateHash: string, token: string, key: string, remoteIp: string | null): void {
    const kept = this.botCheck
      .verdict(token, 'sign_up', remoteIp, key)
      .catch((err: unknown): BotVerdict => {
        this.logger.error(`A sign-in's bot check could not be asked: ${String(err)}`);
        return 'unavailable';
      })
      .then(async (verdict) => {
        await rawMutate(
          this.dataSource.manager,
          'UPDATE oidc_login_states SET bot_verdict = $2 WHERE state_hash = $1',
          [stateHash, verdict],
        ).catch((err: unknown) =>
          this.logger.error(`A sign-in's bot check verdict was not kept: ${String(err)}`),
        );
        return verdict;
      });
    this.asking.set(stateHash, kept);
    void kept.finally(() => this.asking.delete(stateHash));
  }

  /** Refuse the sign-in `stateHash` names unless Cloudflare vouched for the check it began with: the verdict kept for it, the one still on its way, or — where none came and the token still lives — Cloudflare asked again under the same key. */
  async assertVouched(stateHash: string, remoteIp: string | null): Promise<void> {
    const verdict = await this.verdictOf(stateHash, remoteIp);
    if (verdict === 'failed') throw botCheckFailed();
    if (verdict === 'unavailable') throw botCheckUnavailable();
  }

  /** Waits, within the stop's deadline, for every check still being asked; one it stops waiting for is asked again as its sign-in completes, while its token lives. */
  async onModuleDestroy(): Promise<void> {
    await settlesWithin(Promise.allSettled(this.asking.values()), this.deadline.remainingMs());
  }

  // Read after the one in flight settles, which keeps its verdict before it stops being in flight.
  private async verdictOf(stateHash: string, remoteIp: string | null): Promise<BotVerdict> {
    const inFlight = await this.asking.get(stateHash);
    const [flow] = await rawQuery<KeptCheck>(
      this.dataSource.manager,
      'SELECT bot_token, bot_check_key, bot_verdict, created_at FROM oidc_login_states WHERE state_hash = $1',
      [stateHash],
    );
    const verdict = inFlight ?? flow?.bot_verdict ?? null;
    if (verdict === 'passed' || verdict === 'failed') return verdict;
    if (!flow?.bot_token || !flow.bot_check_key) return 'failed';
    if (Date.now() - new Date(flow.created_at).getTime() >= BOT_TOKEN_LIFETIME_MS) return 'unavailable';
    return this.botCheck.verdictAgain(flow.bot_token, 'sign_up', remoteIp, flow.bot_check_key);
  }
}
