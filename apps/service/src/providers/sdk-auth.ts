import {
  type AuthHandle,
  type AuthScheme,
  createAuth,
  createDirectAuth,
  type FetchLike,
  type Transport,
} from '@sarati/actions-sdk';

import { DomainError } from '../common/domain-error';
import type { ConnectionsService } from '../connections/connections.service';
import {
  AccountInactiveError,
  connectionIdOf,
  type LostAccount,
  type RefusedAnswer,
  lostAccountMessage,
  type RunAsStep,
  type RunAsWhere,
} from '../connections/run-as-account';
import { credentialRefusal, refusedKeyMark } from '../connections/refused-key';
import { credentialGap, toDirectCredential } from './direct-credential';

/** Opens the managed (Composio) transport for a connected account, each request charged to `personId`; null when no Composio key serves the run. */
export type ManagedTransportOpener = (
  connectedAccountId: string,
  personId: string,
) => Promise<Transport | null>;

/**
 * The ONE credential-resolution path shared by every in-process SDK rail (actions AND the agent model call) —
 * a second copy would drift from the opaque-auth seam.
 */
export interface SdkAuthContext {
  /** The tenant the connection belongs to. */
  externalUserId: string;
  /** The step's connection reference (`{ connectionId }`) or an inline credential. */
  auth: unknown;
  /** The connection store; absent only in `new`-without-DI unit tests. */
  connections?: ConnectionsService;
  /** How a managed connection reaches its app; absent where no Composio client is wired. */
  managedTransport?: ManagedTransportOpener;
  /** Test-only fetch in place of a direct credential's network hop: the SDK's SSRF-guarded one. */
  fetchImpl?: FetchLike;
  /** The step the run-as rule decided this account for, and where it runs; absent where no step runs, e.g. an options picker. */
  decided?: DecidedStep;
  /** Told which pasted key the handle signs in with, if any. */
  signsInWith?: (key: UsedKey) => void;
}

/** A step the run-as rule gave an account, and where it runs. */
export interface DecidedStep {
  step: Pick<RunAsStep, 'name' | 'app' | 'label'>;
  where: RunAsWhere;
}

/** A connection's pasted key as a rail read it, which a replacement may have changed by the time its app answers. */
export interface UsedKey {
  connectionId: string;
  revision: number;
}

const LOST = {
  removed: "The account chosen here no longer exists or isn't yours — pick another one on the step",
  inactive: "The account this step runs as isn't active — pick another one",
};

// An account that failed after the decision is worded as the decision would, where the run is.
async function lostAccount(
  ctx: SdkAuthContext,
  lost: Exclude<LostAccount, RefusedAnswer>,
): Promise<DomainError> {
  const message =
    ctx.decided && ctx.connections
      ? await lostAccountMessage(lost, ctx.decided.step, ctx.decided.where, ctx.connections)
      : typeof lost === 'object'
        ? `This account ${lost.lacks} — reconnect it with ${lost.needs}, or pick another one`
        : LOST[lost];
  return new DomainError(message, lost === 'removed' ? 404 : 422);
}

/** What a decided step fails with when its app refused the pasted key it signed in with, marked for the key's owner; null for any other failure. */
export async function refusedKeyError(
  err: unknown,
  key: UsedKey | null,
  { step, where }: DecidedStep,
  connections: Pick<ConnectionsService, 'environmentPlaceOf'>,
): Promise<DomainError | null> {
  const refused = key && credentialRefusal(err);
  if (!key || refused === null) return null;
  const message = await lostAccountMessage({ refused }, step, where, connections);
  return new DomainError(message, 422, {
    refused_key: refusedKeyMark(key.connectionId, key.revision, 'refused', refused),
  });
}

/** The AuthHandle an SDK primitive runs on; a missing or ill-fitting account fails as the run-as decision words it, else with `needsConnectionMessage`. */
export async function resolveSdkAuthHandle(
  scheme: AuthScheme,
  ctx: SdkAuthContext,
  needsConnectionMessage: string,
): Promise<AuthHandle> {
  const fetchOptions: { fetchImpl?: FetchLike } = ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {};

  if (scheme.type === 'none') {
    return createDirectAuth(scheme, { type: 'none' }, fetchOptions);
  }

  const connectionId = connectionIdOf(ctx.auth);
  if (connectionId) {
    if (!ctx.connections) {
      throw new Error('Step references a connection, but the connections store is unavailable');
    }
    const ref = await ctx.connections.managedRef(ctx.externalUserId, connectionId);
    if (!ref) throw await lostAccount(ctx, 'removed');

    if (ref.authType === 'managed') {
      // A not-yet-runnable managed connection is a step precondition (422), not a 500.
      if (ref.status !== 'active') throw await lostAccount(ctx, 'inactive');
      if (!ref.connectedAccountId) {
        throw new DomainError(
          'The account this step runs as lost its link to the app — pick another one',
          422,
        );
      }
      // The person charged is the connection's owner, whom managedRef has just proved it belongs to.
      const transport = await ctx.managedTransport?.(ref.connectedAccountId, ctx.externalUserId);
      if (!transport) {
        throw new DomainError(
          'This step runs on a managed connection, but managed connections are not configured',
          422,
        );
      }
      return createAuth(scheme, transport);
    }

    // BYO/direct connection: decrypt and shape into an SDK DirectCredential.
    const credential = await ctx.connections
      .getCredential(ctx.externalUserId, connectionId)
      .catch(async (err: unknown) => {
        throw err instanceof AccountInactiveError ? await lostAccount(ctx, 'inactive') : err;
      });
    const direct = toDirectCredential(scheme, credential);
    if (!direct) throw await lostAccount(ctx, credential === null ? 'removed' : credentialGap(scheme));
    if (ref.authType === 'token') ctx.signsInWith?.({ connectionId, revision: ref.keyRevision });
    return createDirectAuth(scheme, direct, fetchOptions);
  }

  // No connection referenced: accept an inline credential, else a structured 422 naming what to attach.
  const inline = toDirectCredential(scheme, ctx.auth);
  if (!inline) throw new DomainError(needsConnectionMessage, 422);
  return createDirectAuth(scheme, inline, fetchOptions);
}
