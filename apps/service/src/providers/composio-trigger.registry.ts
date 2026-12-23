import { Logger } from '@nestjs/common';

import { isRecord } from '../common/json-util';

import type { ConfiguredProps } from './managed-integration-provider';

/**
 * Composio-polled trigger registry: one spec per PUBLIC trigger type letting the {@link ActionRouterProvider} poll a
 * MANAGED-connection trigger; a trigger without a spec here is unsupported. Every entry's app slug MUST be in
 * `COMPOSIO_DIRECT_APPS` (unit-enforced). Pure module — the router owns store access, Composio calls, and cursor semantics.
 */

/** Store key of the TIMEBASED poll cursor (epoch ms): the time of the newest item read. */
export const POLL_CURSOR_KEY = 'lastPoll';

/** The items one tool call asks for: those created from `from` on and before `to`, in whole seconds. */
export interface ComposioPage {
  from: number;
  to?: number;
  size: number;
  /** What {@link ComposioTriggerSpec.nextPage} gave for the page before. */
  pageToken?: string;
}

/** One fetched candidate: its event time + the payload the plan sees. */
export interface ComposioTriggerItem {
  epochMilliSeconds: number;
  payload: unknown;
  /** The item's identity at its app. */
  key: string;
}

/** The picker row for a Composio-polled trigger; carried on the spec so the registry is the ONE source of mechanics + metadata. */
export interface ComposioTriggerCatalogEntry {
  name: string;
  type: string;
  category: string;
  description: string;
  parameters: Record<string, unknown>;
  auth: 'none' | 'connection';
}

export interface ComposioTriggerSpec {
  /** The picker/catalog metadata for this trigger type. */
  catalog: ComposioTriggerCatalogEntry;
  /** The exact Composio tool slug that fetches candidate items. */
  toolSlug: string;
  /** The Composio-subscribed trigger for the same events, by its type and the name the picker shows, named where this one is not served. */
  subscribedInstead: { type: string; name: string };
  /** Tool arguments for one page, from the trigger's props; the answer may hold items from just outside its span too. */
  buildArguments(props: ConfiguredProps, page: ComposioPage): Record<string, unknown>;
  /** Items out of the tool's `data` envelope that the trigger's props ask for, in any order. */
  extractItems(data: unknown, props: ConfiguredProps): ComposioTriggerItem[];
  /** The token of the page after this one, if there is one. */
  nextPage(data: unknown): string | undefined;
}

const logger = new Logger('ComposioTriggerRegistry');

// ─── gmail.gmail_new_email_received — Gmail new-mail poll ────────────────────

/** The label prop may be a dropdown OBJECT (`{name}`); accept a bare string too. */
function labelNameOf(label: unknown): string | null {
  if (typeof label === 'string' && label) return label;
  if (isRecord(label) && typeof label.name === 'string' && label.name) return label.name;
  return null;
}

/** The provider's exact query grammar: from/to/subject/category + after:<seconds> + before:<seconds>, over the inbox, or over a label, which a filter may give to mail it keeps out of the inbox. */
function gmailQuery(props: ConfiguredProps, { from, to }: ComposioPage): string {
  const parts: string[] = [];
  if (typeof props.from === 'string' && props.from) parts.push(`from:(${props.from})`);
  if (typeof props.to === 'string' && props.to) parts.push(`to:(${props.to})`);
  if (typeof props.subject === 'string' && props.subject) parts.push(`subject:(${props.subject})`);
  const label = labelNameOf(props.label);
  parts.push(label ? `label:${label}` : 'in:inbox');
  if (typeof props.category === 'string' && props.category) parts.push(`category:${props.category}`);
  // Gmail doesn't say whether these seconds belong to the span, so both ends lie one further out.
  parts.push(`after:${from - 1}`);
  if (to !== undefined) parts.push(`before:${to + 1}`);
  return parts.join(' ');
}

/** A message's event epoch from `messageTimestamp`, else `internalDate`; `null` → the caller skips the item (logged). */
function gmailEpochMs(message: Record<string, unknown>): number | null {
  if (typeof message.messageTimestamp === 'string') {
    const epoch = Date.parse(message.messageTimestamp);
    if (!Number.isNaN(epoch)) return epoch;
  }
  const internal = message.internalDate;
  if (typeof internal === 'string' || typeof internal === 'number') {
    const epoch = Number(internal);
    if (Number.isFinite(epoch) && epoch > 0) return epoch;
  }
  return null;
}

/** Whether a message only went out: one sent to oneself is in the inbox too. */
function onlySent({ labelIds }: Record<string, unknown>): boolean {
  return Array.isArray(labelIds) && labelIds.includes('SENT') && !labelIds.includes('INBOX');
}

function gmailItems(data: unknown, props: ConfiguredProps): ComposioTriggerItem[] {
  const wantsSent = labelNameOf(props.label)?.toLowerCase() === 'sent';
  const messages = isRecord(data) && Array.isArray(data.messages) ? data.messages : [];
  const items: ComposioTriggerItem[] = [];
  for (const message of messages) {
    if (!isRecord(message) || (onlySent(message) && !wantsSent)) continue;
    const id = typeof message.messageId === 'string' ? message.messageId : null;
    const epoch = gmailEpochMs(message);
    if (epoch === null) {
      logger.warn(`gmail poll: message ${id ?? '?'} has no parseable timestamp — skipped`);
      continue;
    }
    items.push({ epochMilliSeconds: epoch, payload: message, key: id ?? JSON.stringify(message) });
  }
  return items;
}

const GMAIL_NEW_EMAIL: ComposioTriggerSpec = {
  catalog: {
    name: 'New Email',
    type: 'gmail.gmail_new_email_received',
    category: 'gmail',
    description: 'Triggers when new mail is found in your Gmail inbox',
    parameters: {
      subject: { type: 'SHORT_TEXT', description: 'The email subject', required: false },
      from: {
        type: 'SHORT_TEXT',
        description: 'Optional filter on the email sender; leave empty for any',
        required: false,
      },
      to: {
        type: 'SHORT_TEXT',
        description: 'Optional filter on the email recipient; leave empty for any',
        required: false,
      },
      label: {
        type: 'SHORT_TEXT',
        description:
          'Optional Gmail label to filter on, outside the inbox too; leave empty for the whole inbox',
        required: false,
      },
      category: {
        type: 'SHORT_TEXT',
        description: 'Optional Gmail category to filter on; leave empty for any',
        required: false,
      },
    },
    auth: 'connection',
  },
  toolSlug: 'GMAIL_FETCH_EMAILS',
  subscribedInstead: { type: 'gmail.gmail_new_gmail_message', name: 'New Gmail Message Received Trigger' },
  buildArguments: (props, page) => ({
    query: gmailQuery(props, page),
    max_results: page.size,
    ...(page.pageToken ? { page_token: page.pageToken } : {}),
  }),
  extractItems: gmailItems,
  nextPage: (data) =>
    isRecord(data) && typeof data.nextPageToken === 'string' ? data.nextPageToken || undefined : undefined,
};

const REGISTRY: ReadonlyMap<string, ComposioTriggerSpec> = new Map([
  ['gmail.gmail_new_email_received', GMAIL_NEW_EMAIL],
]);

/** The spec for a PUBLIC trigger type, or undefined → unsupported (no poll rail). */
export function composioTriggerSpec(publicTriggerType: string): ComposioTriggerSpec | undefined {
  return REGISTRY.get(publicTriggerType);
}

/** Why an instance that provides its own Composio account serves no `spec`, leading with its subscribed twin by the name the picker shows. */
export function pollNotServedMessage(spec: ComposioTriggerSpec): string {
  return `Use "${spec.subscribedInstead.name}" (${spec.subscribedInstead.type}) instead: this instance doesn't run "${spec.catalog.name}" (${spec.catalog.type}), which would spend one of the account owner's monthly app actions on every poll, whether or not anything arrived. Composio checks the app for the one to use, and each event it delivers counts as a trigger event, not an app action`;
}

/** Every registered public trigger type — the rails-consistency test's input. */
export function composioTriggerTypes(): ReadonlySet<string> {
  return new Set(REGISTRY.keys());
}

/** Picker rows for every Composio-polled trigger — the ONLY source of Composio polling-trigger catalog entries. */
export function composioTriggerCatalog(): ComposioTriggerCatalogEntry[] {
  return [...REGISTRY.values()].map((spec) => spec.catalog);
}
