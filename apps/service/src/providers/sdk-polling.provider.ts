import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  ActionError,
  actions,
  type AuthHandle,
  type DropdownResult,
  type FetchLike,
  type PollingTrigger,
  type PollResult,
} from '@sarati/actions-sdk';

import { ConnectionsService } from '../connections/connections.service';
import type { PolledEvents } from './managed-integration-provider';
import type { ProviderStore } from './provider-store';
import {
  buildDirectAuth,
  loadTriggerOptions,
  resolveTriggerCredential,
  sdkStore,
  triggerCatalogEntry,
} from './sdk-trigger-auth';

/** Test-only fetch for the polling triggers; unset in production → the SDK's SSRF-guarded hop, which any value here skips. */
export const SDK_POLLING_FETCH = Symbol('SDK_POLLING_FETCH');

/** Common shape the poll/enable entrypoints share (one activation's context). */
interface SdkPollingContext {
  /** The run-as owner — scopes a `{connectionId}` credential decryption (slack). */
  externalUserId: string;
  props: Record<string, unknown>;
  /** Connection reference (`{connectionId}`) or an inline credential; null/none for no-auth triggers. */
  auth: Record<string, unknown> | null;
  /** The activation's persistent KV — the SDK's dedup/watermark cursor lives here. */
  store: ProviderStore;
}

/** PUBLIC type → SDK polling trigger. Every polling trigger the SDK ships (`pollingTriggers`). */
const POLLING_TRIGGERS = new Map<string, PollingTrigger<never, unknown>>([
  [actions.rss.RSS_NEW_ITEM_TYPE, actions.rss.newItem as unknown as PollingTrigger<never, unknown>],
  [
    actions.hackernews.NEW_STORY_TYPE,
    actions.hackernews.newStory as unknown as PollingTrigger<never, unknown>,
  ],
  [actions.http.HTTP_NEW_ITEM_TYPE, actions.http.newItem as unknown as PollingTrigger<never, unknown>],
  [actions.slack.NEW_CHANNEL_TYPE, actions.slack.newChannel as unknown as PollingTrigger<never, unknown>],
  [
    actions.mailchimp.NEW_SUBSCRIBER_TYPE,
    actions.mailchimp.newSubscriber as unknown as PollingTrigger<never, unknown>,
  ],
  [actions.jira.NEW_ISSUE_TYPE, actions.jira.newIssue as unknown as PollingTrigger<never, unknown>],
  [actions.asana.NEW_TASK_TYPE, actions.asana.newTask as unknown as PollingTrigger<never, unknown>],
  [actions.todoist.NEW_TASK_TYPE, actions.todoist.newTask as unknown as PollingTrigger<never, unknown>],
  [actions.hubspot.NEW_CONTACT_TYPE, actions.hubspot.newContact as unknown as PollingTrigger<never, unknown>],
  [
    actions.intercom.NEW_CONVERSATION_TYPE,
    actions.intercom.newConversation as unknown as PollingTrigger<never, unknown>,
  ],
  [actions.zendesk.NEW_TICKET_TYPE, actions.zendesk.newTicket as unknown as PollingTrigger<never, unknown>],
  [
    actions.salesforce.NEW_RECORD_TYPE,
    actions.salesforce.newRecord as unknown as PollingTrigger<never, unknown>,
  ],
  [
    actions.airtable.AIRTABLE_NEW_RECORD_TYPE,
    actions.airtable.newRecord as unknown as PollingTrigger<never, unknown>,
  ],
  [actions.notion.NOTION_NEW_PAGE_TYPE, actions.notion.newPage as unknown as PollingTrigger<never, unknown>],
  [
    actions.dropbox.DROPBOX_NEW_FILE_TYPE,
    actions.dropbox.newFile as unknown as PollingTrigger<never, unknown>,
  ],
  [actions.drive.DRIVE_NEW_FILE_TYPE, actions.drive.newFile as unknown as PollingTrigger<never, unknown>],
  [actions.sheets.SHEETS_NEW_ROW_TYPE, actions.sheets.newRow as unknown as PollingTrigger<never, unknown>],
  [
    actions.zoom.ZOOM_NEW_RECORDING_TYPE,
    actions.zoom.newRecording as unknown as PollingTrigger<never, unknown>,
  ],
  [
    actions.calendar.CALENDAR_NEW_EVENT_TYPE,
    actions.calendar.newEvent as unknown as PollingTrigger<never, unknown>,
  ],
  [
    actions.outlook.OUTLOOK_NEW_EMAIL_TYPE,
    actions.outlook.newEmail as unknown as PollingTrigger<never, unknown>,
  ],
  [actions.gmail.GMAIL_NEW_EMAIL_TYPE, actions.gmail.newEmail as unknown as PollingTrigger<never, unknown>],
]);

/** The triggers whose app sends the whole list as one answer, with no smaller pages to ask for, and what helps when it is too large. */
const WHOLE_LIST_ADVICE = new Map<string, string>([
  [actions.http.HTTP_NEW_ITEM_TYPE, 'Use an address that sends a shorter list.'],
  [actions.rss.RSS_NEW_ITEM_TYPE, 'Use a shorter feed.'],
  [actions.sheets.SHEETS_NEW_ROW_TYPE, 'Use a range with fewer rows or columns.'],
]);

/** Whether `type` is an SDK polling trigger. */
export function isSdkPollingTrigger(type: string): boolean {
  return POLLING_TRIGGERS.has(type);
}

/** Whether an SDK polling trigger signs in to its app (a non-`none` scheme); one that doesn't listens as no account. */
export function sdkPollingTriggerSignsIn(type: string): boolean {
  const trigger = POLLING_TRIGGERS.get(type);
  return trigger ? trigger.auth.type !== 'none' : false;
}

/**
 * Runs the SDK's POLLING triggers (`runPoll` — the identity-deduped poll rail) IN-PROCESS, the counterpart of
 * {@link import('./sdk-webhook.provider').SdkWebhookProvider}. Always available (it never needs a Composio key);
 * owns credential resolution and the SDK glue.
 */
@Injectable()
export class SdkPollingProvider {
  private readonly registry = POLLING_TRIGGERS;

  constructor(
    @Optional() private readonly connections?: ConnectionsService,
    @Optional() @Inject(SDK_POLLING_FETCH) private readonly fetchImpl?: FetchLike,
  ) {}

  /** Whether `type` is an SDK polling trigger (drives the triggers-service + reconciler branch). */
  isPollingTrigger(type: string): boolean {
    return isSdkPollingTrigger(type);
  }

  /** Catalog entries for the trigger picker — same wire shape the other trigger entries use, plus `sample`. */
  catalog(): Array<Record<string, unknown>> {
    return [...this.registry.values()].map((trigger) =>
      triggerCatalogEntry(trigger.toManifest(), trigger.sampleData, trigger.auth),
    );
  }

  /** Live options for a dropdown prop on a polling trigger — see {@link loadTriggerOptions}. */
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

  /** A priming poll whose events are DISCARDED, seeding the dedup watermark so activation can't fire the backlog. */
  async enable(type: string, ctx: SdkPollingContext): Promise<void> {
    await this.runPoll(type, ctx);
  }

  /** One poll returning only events unseen since the stored cursor; each payload becomes a fired run's `trigger` scope. */
  async pollOne(type: string, ctx: SdkPollingContext): Promise<PolledEvents> {
    const trigger = this.require(type);
    const { events, more, leftOutAfter } = await this.runPoll(type, ctx);
    return {
      events: events.map((payload) => ({ payload, key: trigger.dedupeKey(payload as never) })),
      more,
      ...(leftOutAfter === undefined ? {} : { leftOutAfter }),
    };
  }

  /** Resolve auth, run one poll, return the SDK's fresh (deduped) events. */
  private async runPoll(type: string, ctx: SdkPollingContext): Promise<PollResult<unknown>> {
    const trigger = this.require(type);
    const auth = await this.authFor(ctx.externalUserId, ctx.auth, trigger);
    return trigger.runPoll({ auth, props: ctx.props, store: sdkStore(ctx.store) }).catch((err: unknown) => {
      throw listTooLarge(type, err) ?? err;
    });
  }

  private require(type: string): PollingTrigger<never, unknown> {
    const trigger = this.registry.get(type);
    if (!trigger) throw new Error(`No SDK polling trigger registered for "${type}"`);
    return trigger;
  }

  /** Build the opaque auth handle the trigger polls on — resolved credential + the (test-)injectable fetch. */
  private async authFor(
    externalUserId: string,
    auth: Record<string, unknown> | null,
    trigger: PollingTrigger<never, unknown>,
  ): Promise<AuthHandle> {
    const credential = await resolveTriggerCredential(this.connections, externalUserId, auth, trigger.auth);
    return buildDirectAuth(trigger.auth, credential, this.fetchImpl);
  }
}

// The SDK's advice for an answer that is too large is written for a step: a filter or smaller pages, which these triggers don't have.
function listTooLarge(type: string, err: unknown): ActionError | null {
  const advice = WHOLE_LIST_ADVICE.get(type);
  if (!advice || !(err instanceof ActionError)) return null;
  const { code, detail } = err;
  if ((detail as { code?: unknown } | undefined)?.code !== 'answer_too_large') return null;
  const message = `This list is too large for a trigger to read. ${advice}`;
  return new ActionError({ code, message, detail, retryable: false, cause: err });
}
