import { ActionError, createDirectAuth, defineTrigger, type TriggerStore } from '@sarati/actions-sdk';

import { ANSWER_TOO_LARGE } from '../common/capped-text';
import { errorMessage } from '../common/error-message';
import { refusalDetails } from '../common/refusal-details';
import {
  POLL_CURSOR_KEY,
  type ComposioTriggerItem,
  type ComposioTriggerSpec,
} from './composio-trigger.registry';
import type { ConfiguredProps, PolledEvents } from './managed-integration-provider';
import type { ProviderStore } from './provider-store';
import { sdkStore } from './sdk-trigger-auth';

const NO_AUTH = { type: 'none' } as const;

/** The most items a page asks for: more could take longer than one call to Composio may. */
const PAGE_SIZE = 20;
/** The pages read one after the other before the time is split: as many as one poll starts runs for. */
const PAGES_AT_ONCE = 5;

/** Polls a trigger on a MANAGED connection by the SDK's rule for items that carry a time: oldest first, at most 100 a poll, and on from there at the next. */
export async function pollThroughComposio(
  spec: ComposioTriggerSpec,
  props: ConfiguredProps,
  store: ProviderStore,
  fetchPage: (args: Record<string, unknown>) => Promise<unknown>,
): Promise<PolledEvents> {
  const trigger = defineTrigger({
    type: spec.catalog.type,
    name: spec.catalog.name,
    description: spec.catalog.description,
    auth: NO_AUTH,
    props: {},
    strategy: 'polling',
    cursor: 'ms',
    // Up to v0.2.38 every item up to the cursor was started and none remembered: look at none of them again.
    earlierLagMs: -1,
    pagesSince: ({ since, pages }) => oldestFirst(spec, props, since, pages.size(PAGE_SIZE), fetchPage),
    createdAt: (item: ComposioTriggerItem) => item.epochMilliSeconds,
    dedupeKey: (item: ComposioTriggerItem) => item.key,
  });
  const { events, more } = await trigger.runPoll({
    auth: createDirectAuth(NO_AUTH, NO_AUTH),
    props: {},
    store: placeStore(store),
  });
  return { events: events.map(({ payload, key }) => ({ payload, key })), more };
}

/** The tool lists the newest first, so what a few pages don't hold is read in spans of time, each narrowed until one page holds it. */
async function* oldestFirst(
  spec: ComposioTriggerSpec,
  props: ConfiguredProps,
  since: number,
  size: number,
  fetchPage: (args: Record<string, unknown>) => Promise<unknown>,
): AsyncGenerator<ComposioTriggerItem[]> {
  const end = Math.floor(Date.now() / 1000);
  let from = Math.floor(since / 1000);
  let span = Math.max(1, end - from);
  let most = PAGES_AT_ONCE;
  for (;;) {
    const to = from + span < end ? from + span : undefined;
    const read = (pageToken?: string): Promise<unknown> =>
      fetchPage(spec.buildArguments(props, { from, to, size, pageToken })).catch(tooLarge);
    const items: ComposioTriggerItem[] = [];
    let next: string | undefined;
    let asked = 0;
    do {
      const page = await read(next);
      items.push(...spec.extractItems(page, props));
      next = spec.nextPage(page);
      asked += 1;
    } while (next && (asked < most || span === 1));
    most = 1;
    if (next) {
      span = Math.ceil(span / 4);
      continue;
    }
    // A time past the span is the sender's mistake: going on from there would skip what lies between.
    const last = to === undefined ? Infinity : to * 1000;
    yield items
      .sort((a, b) => a.epochMilliSeconds - b.epochMilliSeconds)
      .map((item) => ({ ...item, epochMilliSeconds: Math.min(item.epochMilliSeconds, last) }));
    if (to === undefined) return;
    from = to;
    // As wide as would fill a page at the rate just seen.
    span *= Math.max(1, Math.floor(size / Math.max(1, items.length)));
  }
}

function tooLarge(err: unknown): never {
  const detail = refusalDetails(err, ANSWER_TOO_LARGE);
  if (!detail) throw err;
  throw new ActionError({
    code: 'http_error',
    message: errorMessage(err),
    detail,
    retryable: false,
    cause: err,
  });
}

/** The SDK's `cursor` under the key earlier releases read and wrote it by, which is also all a trigger they switched on has. */
function placeStore(store: ProviderStore): TriggerStore {
  const own = sdkStore(store);
  const keyOf = (key: string): string => (key === 'cursor' ? POLL_CURSOR_KEY : key);
  return {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      const value = await own.get<T>(keyOf(key));
      if (value !== undefined || key !== 'lastPolledAt') return value;
      const cursor = await own.get<number>(POLL_CURSOR_KEY);
      return cursor === undefined ? undefined : (new Date(cursor).toISOString() as T);
    },
    set: (key, value) => own.set(keyOf(key), value),
  };
}
