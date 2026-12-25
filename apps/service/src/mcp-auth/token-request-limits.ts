import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { secretHash } from '../auth/stored-secret';
import { Allowance } from '../common/allowance';
import { RecentMap } from '../common/recent-map';
import type { TokenAnswer } from './agent-grants.service';
import { OAuthError } from './oauth-error';

/** Tokens one connected agent may ask for a minute. */
export const TOKENS_PER_AGENT_PER_MINUTE = 10;

/** Token requests one address may have refused a minute. */
export const REFUSED_TOKEN_REQUESTS_PER_MINUTE = 60;

/** How many agents' latest refresh tokens are remembered, by hash; a forgotten one is counted by address until it is answered. */
const REMEMBERED_AGENTS = 10_000;

/** The token endpoint's limits: each connected agent by itself, whatever address its vendor sends it from, and refusals by address. */
@Injectable()
export class TokenRequestLimits {
  private readonly agents = new RecentMap<string>(REMEMBERED_AGENTS);
  private readonly perAgent = new Allowance(TOKENS_PER_AGENT_PER_MINUTE);
  private readonly refusals = new Allowance(REFUSED_TOKEN_REQUESTS_PER_MINUTE);

  /** Answers a token request from `address` that presents the refresh token `presented`; a limit refuses it before the token is spent. */
  async count(address: string, presented: unknown, answer: () => Promise<TokenAnswer>): Promise<TokenAnswer> {
    const spent = typeof presented === 'string' ? secretHash(presented) : '';
    const agent = this.agents.get(spent);
    const place = agent ? this.perAgent.take(agent) : this.refusals.take(address);
    try {
      const answered = await answer();
      if (!agent) place.giveBack();
      this.agents.set(secretHash(answered.refresh_token), agent ?? randomUUID());
      return answered;
    } catch (err) {
      if (err instanceof OAuthError) this.agents.delete(spent);
      else place.giveBack();
      throw err;
    }
  }
}
