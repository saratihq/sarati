import { Injectable, Logger } from '@nestjs/common';

import { ANSWER_TOO_LARGE } from '../common/capped-text';
import { DomainError } from '../common/domain-error';
import { errorMessage } from '../common/error-message';
import { refusalDetails } from '../common/refusal-details';
import { type AccountIdentity } from '../connections/account-identity';
import { ComposioExecutionProvider } from '../connections/composio-execution.provider';
import { ConnectionsService, type ManagedConnectionRef } from '../connections/connections.service';
import {
  actionStep,
  connectionIdOf,
  isInlineCredential,
  lostAccountMessage,
  resolveRunAs,
} from '../connections/run-as-account';
import { isComposioDirectApp } from '../connections/managed-app-rails';
import { credentialRefusal } from '../connections/refused-key';
import { accountRefText, isAccountRefField } from '../runtime/account-ref';
import { holdsAccountsBack } from '../runtime/dry-run';
import { beforeSending, havingSent } from '../runtime/what-was-sent';
import { accountProbeFor, type AccountTarget, identityFrom } from './account-probes';
import {
  composioTriggerSpec,
  POLL_CURSOR_KEY,
  pollNotServedMessage,
  type ComposioTriggerSpec,
} from './composio-trigger.registry';
import { pollThroughComposio } from './composio-polling';
import { withheldAccount, withheldManagedStep } from './dry-run-marker';
import { alignComposioOutput } from './composio-output-shape';
import {
  actionNeedsAccount,
  actionNeedsManagedAccount,
  composioToolFor,
  isRoutableActionType,
  validatedAppSlug,
} from './sdk-actions.registry';
import { SdkActionsProvider } from './sdk-actions.provider';
import { refusedKeyError } from './sdk-auth';
import { monthlyLimitOf } from '../platform/composio-usage.service';
import { PlatformKeysService, type PlatformKeyScope } from '../platform/platform-keys.service';
import { stepIs } from '../tracing/load';
import type {
  ManagedIntegrationProvider,
  RunActionInput,
  RunActionResult,
  PolledEvents,
  TriggerInput,
} from './managed-integration-provider';

/** Picks each action's rail in the static order marked in `route`; only a MANAGED connection takes Composio. */
@Injectable()
export class ActionRouterProvider implements ManagedIntegrationProvider {
  readonly key = 'router';
  private readonly logger = new Logger(ActionRouterProvider.name);

  constructor(
    private readonly orchestrActions: SdkActionsProvider,
    private readonly composio: ComposioExecutionProvider,
    private readonly connections: ConnectionsService,
    private readonly platformKeys: PlatformKeysService,
  ) {}

  /** Whose key this run uses: `scopeFor` is the ONE rule, so a personal-org id resolves to the user. */
  private scopeOf(input: { externalUserId: string; orgId?: string | null }): Promise<PlatformKeyScope> {
    return this.platformKeys.scopeFor(input.externalUserId, input.orgId ?? null);
  }

  async runAction(input: RunActionInput): Promise<RunActionResult> {
    const ready = await beforeSending(() => this.readyToRun(input));
    return ready ? this.route(ready) : { output: withheldAccount() };
  }

  /** The step as it runs, its account decided and its fields filled; null for one a dry run may not look up an account for. */
  private async readyToRun(input: RunActionInput): Promise<RunActionInput | null> {
    // The commit check's own gate, before any connection lookup or provider call: commit-reject ⟺ run-400.
    const appSlug = this.routableAppSlug(input.actionId);
    stepIs('action', input.actionId);
    // Asked before an account is looked up, so nothing about the person's accounts is read, not even that there is one.
    if (holdsAccountsBack(input.dryRun) && actionNeedsAccount(input.actionId)) return null;
    // The account is decided BEFORE routing, so every rail runs as the same one (#18).
    const decided = await this.runAs(input, appSlug);
    // Only now is the connection the step runs as decided, so only now can `{{$account…}}` be filled (#17).
    return this.fillAccount(decided);
  }

  /** Ask the app which account a connection is, on the rail its actions run on; null when it has no way to say. */
  async probeAccount(target: AccountTarget): Promise<AccountIdentity | null> {
    const probe = accountProbeFor(target.provider);
    if (!probe) return null;
    const { output } = await this.route({
      externalUserId: target.ownerUserId,
      actionId: probe.actionId,
      props: { ...probe.props },
      auth: { connectionId: target.connectionId },
      orgId: target.orgId,
    });
    return identityFrom(output, probe);
  }

  /** Ask, and store the answer on the connection; a provider that errors stores nothing, so a good answer survives. */
  async refreshAccount(target: AccountTarget): Promise<AccountIdentity | null> {
    if (!accountProbeFor(target.provider)) return null;
    const revisions = await this.connections.keyRevisionsOf([target.connectionId]);
    const account = await this.probeAccount(target);
    const keyRevision = revisions.get(target.connectionId)?.key ?? 0;
    await this.connections.recordAccount(target.connectionId, account, { keyRevision });
    return account;
  }

  /** Fill each `{{$account…}}` the step's own fields write from the account it runs as, never one in its data — failing the step when unknown. */
  private async fillAccount(input: RunActionInput): Promise<RunActionInput> {
    const { accountRefs } = input;
    const [field] = accountRefs?.fields ?? [];
    if (!accountRefs || field === undefined) return input;
    const connectionId = connectionIdOf(input.auth);
    if (!connectionId) {
      throw new DomainError(
        `Step "${actionStep(input).name}" uses no account, so ${accountRefText(field)} has no value — it is filled only on a step that runs as one`,
      );
    }
    const stored = await this.connections.accountOf(input.externalUserId, connectionId);
    if (!stored) throw await this.lost('removed', input);
    const account =
      stored.account ??
      (await this.refreshAccount({
        connectionId,
        ownerUserId: input.externalUserId,
        provider: stored.provider,
        orgId: input.orgId ?? null,
      }).catch(async (err: unknown) => {
        const refused = await this.refusedKey(err, connectionId, input);
        if (refused) throw refused;
        const limit = monthlyLimitOf(err);
        const tooLarge = refusalDetails(err, ANSWER_TOO_LARGE);
        const reason = tooLarge ? 'its answer is too large to read' : errorMessage(err);
        throw new DomainError(
          `Sarati couldn't ask ${stored.provider} which account this step runs as: ${reason}`,
          limit ? 429 : 400,
          limit?.details ?? tooLarge ?? undefined,
        );
      }));
    return { ...input, props: accountRefs.fill((name) => accountValue(account, name, stored.provider)) };
  }

  /** Pick the rail for one action, in the order marked (a0)/(a)/(b). */
  private async route(input: RunActionInput): Promise<RunActionResult> {
    const appSlug = this.routableAppSlug(input.actionId);
    // (a0) COMPOSIO-DIRECT apps: a managed connection runs via Composio (Google rejects the SDK's proxy leg).
    if (isComposioDirectApp(appSlug)) {
      const ref = await this.managedRefOf(input.externalUserId, input.auth);
      if (ref?.authType === 'managed') return this.runViaComposio(appSlug, input, ref);
    }
    // (a) OUR action wins whenever one exists for this public type.
    if (this.orchestrActions.has(input.actionId)) {
      this.logger.log(`Routing ${input.actionId} through our own action`);
      return this.orchestrActions.runAction(input);
    }
    // (b) UNIVERSAL FALLBACK — every other routable type is a Composio catalog action.
    return this.runViaComposio(appSlug, input);
  }

  private async runAs(input: RunActionInput, app: string): Promise<RunActionInput> {
    if (!actionNeedsAccount(input.actionId)) return { ...input, auth: undefined };
    if (isInlineCredential(input.auth)) return input;
    const step = {
      name: actionStep(input).name,
      app,
      connectionId: connectionIdOf(input.auth),
      managedOnly: actionNeedsManagedAccount(input.actionId),
    };
    const account = await resolveRunAs(step, input, this.connections);
    // The identity moves with it: every credential lookup downstream is scoped to the account's owner.
    return { ...input, auth: { connectionId: account.id }, externalUserId: account.ownerUserId };
  }

  private async runViaComposio(
    appSlug: string,
    input: RunActionInput,
    resolvedRef?: ManagedConnectionRef,
  ): Promise<RunActionResult> {
    // Composio typed execution runs on their side and can't be partially simulated — a dry run returns a stub.
    if (input.dryRun) {
      return { output: withheldManagedStep() };
    }
    const { scope, ref } = await beforeSending(() => this.composioAccount(appSlug, input, resolvedRef));
    this.logger.log(
      `Routing ${appSlug}.${this.actionNameOf(input.actionId)} through the Composio fallback rail`,
    );
    // `input.idempotencyKey` is DELIBERATELY not forwarded: Composio's typed execute API has no
    // idempotency parameter, so this rail is an accepted at-least-once exception and must never error for lacking a key.
    const result = await this.composio
      .execute({
        scope,
        appSlug,
        actionName: this.actionNameOf(input.actionId),
        props: input.props,
        connectedAccountId: ref.connectedAccountId,
        userId: input.externalUserId,
        // The EXACT tool this action was built from, so execution routes by slug rather than re-deriving it from the name.
        tool: composioToolFor(input.actionId),
      })
      .catch((err: unknown) => {
        // A failure that came back from Composio never says whether the app did it; one of our own limit was never sent.
        throw monthlyLimitOf(err) ? havingSent(err, 'nothing') : err;
      });
    // One output shape per action whichever rail ran it — the catalog documents our SDK action's,
    // so a step's `{{refs}}` must not depend on how the user happened to connect.
    return { ...result, output: alignComposioOutput(input.actionId, result.output, input.props) };
  }

  private async composioAccount(
    appSlug: string,
    input: RunActionInput,
    resolvedRef?: ManagedConnectionRef,
  ): Promise<{ scope: PlatformKeyScope; ref: ManagedConnectionRef & { connectedAccountId: string } }> {
    const connectionId = connectionIdOf(input.auth);
    if (!connectionId) {
      throw new DomainError(
        `"${appSlug}" runs on a managed connection — add one and reference it on this step`,
      );
    }
    const ref = resolvedRef ?? (await this.connections.managedRef(input.externalUserId, connectionId));
    if (!ref) throw await this.lost('removed', input);
    if (ref.authType !== 'managed' || !ref.connectedAccountId) {
      // A BYO/direct connection can't take the fallback — Composio has no custody of its auth.
      throw new DomainError(
        `"${appSlug}" needs a managed connection to run — a bring-your-own connection can't execute this app`,
      );
    }
    if (ref.status !== 'active') throw await this.lost('inactive', input);
    const scope = await this.scopeOf(input);
    if (!(await this.composio.isConfigured(scope))) {
      throw new DomainError(
        `"${appSlug}" runs through a managed connection, but no Composio API key is set for this workspace`,
      );
    }
    return { scope, ref: { ...ref, connectedAccountId: ref.connectedAccountId } };
  }

  // ─── Triggers: a MANAGED connection with a Composio-poll registry spec; anything else is unsupported. ───

  async enableTrigger(input: TriggerInput): Promise<void> {
    const route = await this.composioTriggerRoute(input);
    if (!route) throw this.unsupportedTrigger(input.triggerId);
    // Seed the cursor at "now" so only post-enable items fire.
    await input.store.put(POLL_CURSOR_KEY, Date.now());
  }

  async pollTrigger(input: TriggerInput): Promise<PolledEvents> {
    const route = await this.composioTriggerRoute(input);
    if (!route) throw this.unsupportedTrigger(input.triggerId);
    return this.pollViaComposio(route.spec, input, route.ref);
  }

  async disableTrigger(_input: TriggerInput): Promise<void> {
    // Composio polling holds no subscription, so there is nothing to tear down.
    return Promise.resolve();
  }

  /** The Composio poll route, or null → unsupported: needs BOTH a registry spec and a MANAGED connection; refused where the instance provides its own Composio account. */
  private async composioTriggerRoute(
    input: TriggerInput,
  ): Promise<{ spec: ComposioTriggerSpec; ref: ManagedConnectionRef } | null> {
    const spec = composioTriggerSpec(input.triggerId);
    if (!spec) return null;
    if (this.platformKeys.composioManagedByInstance()) throw new DomainError(pollNotServedMessage(spec), 422);
    const ref = await this.managedRefOf(input.externalUserId, input.auth);
    return ref?.authType === 'managed' ? { spec, ref } : null;
  }

  /** Neither of the two rails can enable/poll this trigger. */
  private unsupportedTrigger(triggerId: string): DomainError {
    if (composioTriggerSpec(triggerId)) {
      return new DomainError(
        `The ${triggerId} trigger needs a managed connection to poll — connect one and retry`,
        428,
      );
    }
    return new DomainError(`Trigger "${triggerId}" is no longer supported`, 400);
  }

  /** One poll through the account's connection, or the reason it has none to poll through. */
  private async pollViaComposio(
    spec: ComposioTriggerSpec,
    input: TriggerInput,
    ref: ManagedConnectionRef,
  ): Promise<PolledEvents> {
    const triggerType = input.triggerId;
    if (ref.status !== 'active' || !ref.connectedAccountId) {
      throw new DomainError(
        `The ${triggerType} trigger's connection is not active — complete the connect flow, then retry`,
      );
    }
    const scope = await this.scopeOf(input);
    if (!(await this.composio.isConfigured(scope))) {
      throw new DomainError(
        `${triggerType} polls through a managed connection, but no Composio API key is set for this workspace`,
      );
    }
    const { connectedAccountId } = ref;
    return pollThroughComposio(spec, input.props, input.store, (args) =>
      this.composio.executeBySlug(scope, spec.toolSlug, {
        connectedAccountId,
        userId: input.externalUserId,
        arguments: args,
      }),
    );
  }

  // The account decided for the step went before its rail ran: worded as the decision would, where the run is.
  private async lost(lost: 'removed' | 'inactive', input: RunActionInput): Promise<DomainError> {
    const message = await lostAccountMessage(lost, actionStep(input), input, this.connections);
    return new DomainError(message, lost === 'removed' ? 404 : 422);
  }

  // Asked with the key the connection has now, as only a run after a replacement knows no account yet.
  private async refusedKey(
    err: unknown,
    connectionId: string,
    input: RunActionInput,
  ): Promise<DomainError | null> {
    const ref =
      credentialRefusal(err) === null
        ? null
        : await this.connections.managedRef(input.externalUserId, connectionId);
    const key = ref?.authType === 'token' ? { connectionId, revision: ref.keyRevision } : null;
    return refusedKeyError(err, key, { step: actionStep(input), where: input }, this.connections);
  }

  /** The step/trigger connection's managed ref, or null (no/foreign connection). */
  private async managedRefOf(externalUserId: string, auth: unknown): Promise<ManagedConnectionRef | null> {
    const connectionId = connectionIdOf(auth);
    if (!connectionId) return null;
    return this.connections.managedRef(externalUserId, connectionId);
  }

  /** The action name of an action id (the part after `<slug>.`). */
  private actionNameOf(actionId: string): string {
    const dot = actionId.indexOf('.');
    return dot >= 0 ? actionId.slice(dot + 1) : actionId;
  }

  private routableAppSlug(actionId: string): string {
    const appSlug = validatedAppSlug(actionId);
    if (!appSlug || !isRoutableActionType(actionId)) throw this.unknownAction(actionId);
    return appSlug;
  }

  private unknownAction(actionId: string): DomainError {
    const slug = validatedAppSlug(actionId);
    return new DomainError(
      slug
        ? `No installed rail can run "${actionId}" — it is neither an SDK action nor in the managed (Composio) catalog`
        : `Malformed action id "${actionId}" — expected "<app>.<action>"`,
      400,
    );
  }
}

/** One field of the account a step runs as, or the reason it has none. */
function accountValue(account: AccountIdentity | null, field: string, provider: string): string {
  const ref = accountRefText(field);
  if (!isAccountRefField(field)) {
    throw new DomainError(
      `${ref} isn't something Sarati knows about an account — use email, handle, id or name`,
    );
  }
  if (!account) {
    throw new DomainError(
      `Sarati can't tell which ${provider} account this step runs as, so ${ref} has no value`,
    );
  }
  if (account.subject !== 'user') {
    throw new DomainError(
      `${provider} tells Sarati which workspace this connection is in, not who it signs in as, so ${ref} has no value`,
    );
  }
  const value = account[field];
  if (value === null)
    throw new DomainError(`${provider} doesn't share this account's ${field}, so ${ref} has no value`);
  return value;
}
