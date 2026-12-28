import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  actions,
  type AuthHandle,
  type DropdownResult,
  type FetchLike,
  type NormalizedResponse,
  type WebhookRegistration,
  type WebhookRequest,
  type WebhookTrigger,
} from '@sarati/actions-sdk';

import { errorMessage } from '../common/error-message';
import { ConnectionsService } from '../connections/connections.service';
import type { ProviderStore } from './provider-store';
import {
  buildDirectAuth,
  buildLazyDirectAuth,
  buildObservedDirectAuth,
  ConnectionGoneError,
  loadTriggerOptions,
  resolveTriggerCredential,
  sdkStore,
  triggerCatalogEntry,
} from './sdk-trigger-auth';

/** Test-only fetch for the SDK triggers; unset in production → the SDK's SSRF-guarded hop, which any value here skips. */
export const SDK_WEBHOOK_FETCH = Symbol('SDK_WEBHOOK_FETCH');

/** The per-trigger secret WE generated — SINGLE definition site (reconciler writes, intake reads). */
export const WEBHOOK_SECRET_KEY = 'webhook.secret';
/** The record of what `onEnable` registered; its {@link WebhookRegistration} handle carries any PROVIDER-minted signing secret. */
export const WEBHOOK_REGISTRATION_KEY = 'webhook.registration';

/** A webhook delete the app rejects the credential of: only another key can perform it. */
export class WebhookCredentialError extends Error {}

/** A webhook delete nothing can perform any more: no account is recorded for it, or its connection is gone. */
export class WebhookAccountGoneError extends Error {}

/** Common shape the three lifecycle entrypoints share (one trigger row's context). */
interface SdkWebhookContext {
  externalUserId: string;
  /** The trigger's PUBLIC type, e.g. `github.new_push`. */
  type: string;
  props: Record<string, unknown>;
  /** Connection reference (`{connectionId}`) or an inline credential; never a raw secret in the row otherwise. */
  auth: Record<string, unknown> | null;
  /** The trigger's persistent KV (dedup cursor + our subscription/secret keys). */
  store: ProviderStore;
  /** The public intake URL GitHub/Stripe should call for this trigger. */
  webhookUrl: string;
  /** The per-trigger signing secret we registered the subscription with. */
  secret: string;
}

/** PUBLIC type → SDK trigger. Only registered-webhook (onEnable) triggers belong here. */
const WEBHOOK_TRIGGERS = new Map<string, WebhookTrigger<never, unknown>>([
  [actions.github.NEW_PUSH_TYPE, actions.github.newPush as unknown as WebhookTrigger<never, unknown>],
  [actions.github.NEW_ISSUE_TYPE, actions.github.newIssue as unknown as WebhookTrigger<never, unknown>],
  [
    actions.github.NEW_PULL_REQUEST_TYPE,
    actions.github.newPullRequest as unknown as WebhookTrigger<never, unknown>,
  ],
  [
    actions.stripe.PAYMENT_SUCCEEDED_TYPE,
    actions.stripe.paymentSucceeded as unknown as WebhookTrigger<never, unknown>,
  ],
  [actions.stripe.NEW_CUSTOMER_TYPE, actions.stripe.newCustomer as unknown as WebhookTrigger<never, unknown>],
  [
    actions.typeform.NEW_RESPONSE_TYPE,
    actions.typeform.newResponse as unknown as WebhookTrigger<never, unknown>,
  ],
  [
    actions.calendly.NEW_INVITEE_TYPE,
    actions.calendly.newInvitee as unknown as WebhookTrigger<never, unknown>,
  ],
  [actions.linear.NEW_ISSUE_TYPE, actions.linear.newIssue as unknown as WebhookTrigger<never, unknown>],
  [actions.clickup.NEW_TASK_TYPE, actions.clickup.newTask as unknown as WebhookTrigger<never, unknown>],
]);

/** Whether `type` is an SDK registered-webhook trigger. */
export function isSdkWebhookTrigger(type: string): boolean {
  return WEBHOOK_TRIGGERS.has(type);
}

/**
 * Runs the SDK's REGISTERED-webhook triggers IN-PROCESS (the intake must answer a signature check per request).
 * Owns credential resolution and the SDK glue — auth-handle construction, the store adapter, request shaping.
 */
@Injectable()
export class SdkWebhookProvider {
  private readonly logger = new Logger(SdkWebhookProvider.name);

  private readonly registry = WEBHOOK_TRIGGERS;

  constructor(
    @Optional() private readonly connections?: ConnectionsService,
    @Optional() @Inject(SDK_WEBHOOK_FETCH) private readonly fetchImpl?: FetchLike,
  ) {}

  /** Whether `type` is an SDK registered-webhook trigger (drives the triggers-service branch). */
  isRegisteredWebhook(type: string): boolean {
    return isSdkWebhookTrigger(type);
  }

  /** The key the trigger dedupes an event of its delivery by, or null when it keeps none. */
  eventKey(type: string, event: unknown): string | null {
    return this.require(type).dedupeKey?.(event) ?? null;
  }

  /** Catalog entries for the trigger picker — same wire shape the other trigger entries use, plus `sample`. */
  catalog(): Array<Record<string, unknown>> {
    return [...this.registry.values()].map((trigger) =>
      triggerCatalogEntry(trigger.toManifest(), trigger.sampleData, trigger.auth),
    );
  }

  /** Live options for a dropdown prop on a registered-webhook trigger — see {@link loadTriggerOptions}. */
  loadOptions(
    type: string,
    prop: string,
    opts: { externalUserId: string; connectionId?: string; search?: string },
  ): Promise<DropdownResult<unknown>> {
    return loadTriggerOptions(this.require(type), prop, {
      connections: this.connections,
      ...opts,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
  }

  /** Register the subscription and return the durable handle to persist; throws so a half-registered trigger is never silent. */
  async enable(ctx: SdkWebhookContext): Promise<WebhookRegistration | undefined> {
    const trigger = this.require(ctx.type);
    const auth = await this.authFor(ctx.externalUserId, ctx.auth, trigger);
    return trigger.enable({
      auth,
      props: ctx.props,
      store: sdkStore(ctx.store),
      webhookUrl: ctx.webhookUrl,
      secret: ctx.secret,
    });
  }

  /** The TRUST BOUNDARY for untrusted public-endpoint input: a bad signature throws 401 before anything fires; the account's credential is resolved only if the trigger asks its app for something, and with no account (`auth` null) none is sent. */
  async handleRequest(
    ctx: SdkWebhookContext & { request: WebhookRequest; registration?: WebhookRegistration },
  ): Promise<unknown[]> {
    const trigger = this.require(ctx.type);
    const auth =
      ctx.auth === null
        ? buildDirectAuth(trigger.auth, { type: 'none' }, this.fetchImpl)
        : buildLazyDirectAuth(
            trigger.auth,
            () => resolveTriggerCredential(this.connections, ctx.externalUserId, ctx.auth, trigger.auth),
            this.fetchImpl,
          );
    // Verify against the PROVIDER-minted secret when the handle carries one — verifying a provider-minted
    // subscription against the random secret WE generated would 401 every real delivery.
    const minted = ctx.registration?.signingSecret;
    const signingSecret = typeof minted === 'string' && minted ? minted : ctx.secret;
    return trigger.handleRequest({
      auth,
      props: ctx.props,
      store: sdkStore(ctx.store),
      request: ctx.request,
      secret: ctx.secret,
      secrets: { signingSecret },
      webhookUrl: ctx.webhookUrl,
    });
  }

  /** Delete the subscription named by `registration`, resolving whether the app itself answered that it deleted it; throws {@link WebhookCredentialError} when only another key can, {@link WebhookAccountGoneError} when nothing can. */
  async disable(ctx: SdkWebhookContext & { registration?: WebhookRegistration }): Promise<boolean> {
    const trigger = this.require(ctx.type);
    if (ctx.auth === null && trigger.auth.type !== 'none') {
      throw new WebhookAccountGoneError('no account is recorded for it');
    }
    let last: NormalizedResponse | null = null;
    try {
      const credential = await resolveTriggerCredential(
        this.connections,
        ctx.externalUserId,
        ctx.auth,
        trigger.auth,
      );
      await trigger.disable({
        auth: buildObservedDirectAuth(trigger.auth, credential, this.fetchImpl, (r) => (last = r)),
        props: ctx.props,
        store: sdkStore(ctx.store),
        webhookUrl: ctx.webhookUrl,
        secret: ctx.secret,
        ...(ctx.registration ? { registration: ctx.registration } : {}),
      });
    } catch (err) {
      if (err instanceof ConnectionGoneError) {
        throw new WebhookAccountGoneError('the connection it was registered with no longer exists', {
          cause: err,
        });
      }
      if (rejectsCredential(last)) {
        throw new WebhookCredentialError(`the app rejected its credential: ${errorMessage(err)}`, {
          cause: err,
        });
      }
      throw err;
    }
    if (ctx.type === actions.linear.NEW_ISSUE_TYPE) return linearDeleted(last);
    // A 404 an app's delete treats as already gone proves nothing: an app hides what a key may not see behind it too.
    return answeredDeleted(last);
  }

  private require(type: string): WebhookTrigger<never, unknown> {
    const trigger = this.registry.get(type);
    if (!trigger) throw new Error(`No SDK webhook trigger registered for "${type}"`);
    return trigger;
  }

  /** Build the opaque auth handle the trigger runs on — resolved credential + the (test-)injectable fetch. */
  private async authFor(
    externalUserId: string,
    auth: Record<string, unknown> | null,
    trigger: WebhookTrigger<never, unknown>,
  ): Promise<AuthHandle> {
    const credential = await resolveTriggerCredential(this.connections, externalUserId, auth, trigger.auth);
    return buildDirectAuth(trigger.auth, credential, this.fetchImpl);
  }
}

function answeredDeleted(response: NormalizedResponse | null): boolean {
  return response !== null && response.status >= 200 && response.status < 300;
}

// Linear's delete swallows every failure, and GraphQL names one in the body of a 200, so its answer is read here.
function linearDeleted(response: NormalizedResponse | null): boolean {
  if (response === null) throw new Error('Linear did not answer the delete');
  const { data, errors } = (response.data ?? {}) as LinearAnswer;
  const kinds = (errors ?? []).map(({ extensions }) => `${extensions?.type} ${extensions?.code}`).join(', ');
  const said = `Linear webhook delete failed: HTTP ${response.status} ${kinds}`.trimEnd();
  if (rejectsCredential(response) || /authentication|forbidden/i.test(kinds)) {
    throw new WebhookCredentialError(`the app rejected its credential: ${said}`);
  }
  if (/invalid.input|input_error/i.test(kinds)) return false;
  if (kinds !== '' || !answeredDeleted(response)) throw new Error(said);
  return data?.webhookDelete?.success === true;
}

interface LinearAnswer {
  data?: { webhookDelete?: { success?: boolean } | null } | null;
  errors?: Array<{ extensions?: { type?: string; code?: string } }>;
}

// A 403 that is a rate limit (GitHub answers both with it) passes, so a later retry can still succeed.
function rejectsCredential(response: NormalizedResponse | null): boolean {
  if (response?.status === 401) return true;
  if (response?.status !== 403) return false;
  const { headers, data } = response;
  const body = typeof data === 'string' ? data : JSON.stringify(data ?? '');
  return !(headers['x-ratelimit-remaining'] === '0' || 'retry-after' in headers || /rate limit/i.test(body));
}
