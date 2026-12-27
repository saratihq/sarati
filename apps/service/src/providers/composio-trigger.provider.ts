import { Injectable, Logger } from '@nestjs/common';

import { errorMessage } from '../common/error-message';
import { isRecord } from '../common/json-util';
import {
  ComposioProvider,
  type ComposioTriggerType,
  type ListedTriggerInstance,
} from '../connections/composio.provider';
import {
  firesOnSlackMessages,
  NO_SLACK_MESSAGES,
  OLD_SLACK_ACCOUNT,
  SLACK_APP_WITH_MESSAGES,
} from '../connections/composio-slack-app';
import { toOurSlug } from '../connections/managed-connections.service';
import { verifyComposioWebhook, type ComposioWebhookVerifyResult } from './composio-webhook-verify';
import { isAppTriggerType } from './sdk-actions.registry';
import { PlatformKeysService, type PlatformKeyScope } from '../platform/platform-keys.service';

/** The catalog cache TTL — the Composio trigger-type catalog is stable within a process. */
const CATALOG_TTL_MS = 10 * 60_000;
/** The SHORT TTL after a failed (or empty) refresh — back off, but recover within a minute rather than pinning a bad result. */
const CATALOG_NEGATIVE_TTL_MS = 45_000;

/** The picker row for a Composio-subscription trigger — the SAME wire shape every other trigger entry uses. */
export interface ComposioProjectedCatalogEntry {
  name: string;
  type: string;
  category: string;
  description: string;
  parameters: Record<string, unknown>;
  auth: 'connection';
}

interface CatalogCache {
  at: number;
  /** How long this cache entry is fresh — the full TTL for a good catalog, the short negative TTL for a failed/empty refresh. */
  ttl: number;
  entries: ComposioProjectedCatalogEntry[];
  /** PUBLIC type → the EXACT Composio trigger slug (exact-slug: recorded, not re-derived). */
  slugByType: Map<string, string>;
}

/** The Composio trigger rail: picker projection, caching, verification and type↔slug mapping; inert for a scope with no Composio key stored. */
@Injectable()
export class ComposioTriggerProvider {
  private readonly logger = new Logger(ComposioTriggerProvider.name);
  // Per project partition: a Composio key addresses one project, so one project's catalog is not another's.
  private readonly cache = new Map<string, CatalogCache>();
  // One listing at a time per partition: a caller arriving while it runs waits on that one.
  private readonly refreshing = new Map<string, Promise<ComposioProjectedCatalogEntry[] | null>>();

  constructor(
    private readonly composio: ComposioProvider,
    private readonly platformKeys: PlatformKeysService,
  ) {}

  /** Whether the managed trigger rail can run for this scope (a Composio key is stored). */
  async isConfigured(scope: PlatformKeyScope): Promise<boolean> {
    return this.composio.isConfigured(scope);
  }

  /** Whether Composio's deliveries can be verified for this scope: a webhook secret is set, the instance's or the scope's; without one every delivery is refused. */
  async verifiesDeliveries(scope: PlatformKeyScope): Promise<boolean> {
    return (await this.platformKeys.composioWebhookSecret(scope)) !== '';
  }

  /** The projected picker rows, lazily cached; a Composio hiccup serves the stale cache (or `[]`), never throws. */
  async catalog(scope: PlatformKeyScope): Promise<ComposioProjectedCatalogEntry[]> {
    return (await this.knownCatalog(scope)) ?? [];
  }

  /** {@link catalog}'s rows when they are known, fresh or cached; null when they can't be: no key for this scope, or a failed or empty listing with nothing cached. */
  async knownCatalog(scope: PlatformKeyScope): Promise<ComposioProjectedCatalogEntry[] | null> {
    if (!(await this.isConfigured(scope))) return null;
    const partition = this.platformKeys.composioPartition(scope);
    const cached = this.cache.get(partition);
    if (cached && Date.now() - cached.at < cached.ttl) return knownOrNull(cached.entries);
    const refresh = this.refreshing.get(partition) ?? this.startRefresh(scope, partition);
    // A listing once known is served while it refreshes, so only one never read yet waits on Composio.
    return cached && cached.entries.length > 0 ? cached.entries : refresh;
  }

  private startRefresh(
    scope: PlatformKeyScope,
    partition: string,
  ): Promise<ComposioProjectedCatalogEntry[] | null> {
    const refresh = this.refresh(scope).finally(() => this.refreshing.delete(partition));
    this.refreshing.set(partition, refresh);
    return refresh;
  }

  private async refresh(scope: PlatformKeyScope): Promise<ComposioProjectedCatalogEntry[] | null> {
    try {
      const [types, managed, slackApp] = await Promise.all([
        this.composio.listTriggerTypes(scope),
        this.managedToolkitSlugs(scope),
        this.slackAppOf(() => this.composio.managedAppInUse(scope, 'slack')),
      ]);
      const offered = isSentMessages(slackApp) ? types : types.filter((t) => !firesOnSlackMessages(t.slug));
      const projected = this.project(offered, managed);
      if (projected.entries.length > 0) {
        this.cache.set(this.platformKeys.composioPartition(scope), projected); // a good catalog — full TTL
        return projected.entries;
      }
      // An HTTP-200 with `items: []` is a transient blip — it must NOT overwrite a previously good cache.
      return knownOrNull(this.negativeCache(scope));
    } catch (err) {
      this.logger.warn(`Composio trigger catalog refresh failed: ${errorMessage(err)}`);
      return knownOrNull(this.negativeCache(scope));
    }
  }

  /** Keep the last-known entries/slugs but re-check soon (short TTL) — the failed/empty-refresh path. */
  private negativeCache(scope: PlatformKeyScope): ComposioProjectedCatalogEntry[] {
    const key = this.platformKeys.composioPartition(scope);
    const prev = this.cache.get(key);
    const entries = prev?.entries ?? [];
    this.cache.set(key, {
      at: Date.now(),
      ttl: CATALOG_NEGATIVE_TTL_MS,
      entries,
      slugByType: prev?.slugByType ?? new Map<string, string>(),
    });
    return entries;
  }

  /**
   * The EXACT Composio trigger slug for a PUBLIC `<app>.<trigger>` type — the recorded one from a warm catalog
   * , else the deterministic uppercase reversal so subscribe never forces a fetch; `null` only if malformed.
   */
  slugForPublicType(publicType: string): string | null {
    const dot = publicType.indexOf('.');
    // A version saved before the gate refused a capital after the dot still subscribes, as it did then.
    const type = publicType.slice(0, dot + 1) + publicType.slice(dot + 1).toLowerCase();
    if (!isAppTriggerType(type)) return null;
    // Any warm scope's mapping is a valid hint — the slug is Composio's, not the project's —
    // and the deterministic reversal below is the answer when none is warm.
    for (const entry of this.cache.values()) {
      const recorded = entry.slugByType.get(type);
      if (recorded) return recorded;
    }
    return type.slice(dot + 1).toUpperCase();
  }

  /**
   * Why the trigger `slug` starts no runs on `connectedAccountId` though Composio would set it up there; null where it does, or while that can't be known.
   * `version`: only another trigger helps; `account`: a newly connected account does too.
   */
  async neverFires(
    scope: PlatformKeyScope,
    slug: string,
    connectedAccountId: string,
  ): Promise<{ reason: string; fix: 'version' | 'account' } | null> {
    if (!firesOnSlackMessages(slug)) return null;
    // A project can have setups on both apps, so only the account's own tells.
    const app = await this.slackAppOf(() => this.composio.managedAppOfAccount(scope, connectedAccountId));
    if (isSentMessages(app)) return null;
    const forNewOnes = await this.slackAppOf(() => this.composio.managedAppInUse(scope, 'slack'));
    return forNewOnes === SLACK_APP_WITH_MESSAGES
      ? { reason: `${OLD_SLACK_ACCOUNT}.`, fix: 'account' }
      : { reason: `${NO_SLACK_MESSAGES}.`, fix: 'version' };
  }

  // FAIL-OPEN: null, which counts as sent messages, for an app that can't be read or that Composio doesn't name.
  private async slackAppOf(read: () => Promise<string | null>): Promise<string | null> {
    try {
      return await read();
    } catch (err) {
      this.logger.warn(`Which Slack app of Composio's is in use could not be read: ${errorMessage(err)}`);
      return null;
    }
  }

  /** Subscribe: create (idempotent upsert) the Composio trigger instance; returns its id. */
  createTriggerInstance(
    scope: PlatformKeyScope,
    params: {
      slug: string;
      connectedAccountId: string;
      userId: string;
      triggerConfig: Record<string, unknown>;
    },
  ): Promise<string> {
    return this.composio.createTriggerInstance(scope, params);
  }

  /** Unsubscribe: delete the Composio trigger instance (best-effort teardown). */
  deleteTriggerInstance(scope: PlatformKeyScope, triggerId: string): Promise<void> {
    return this.composio.deleteTriggerInstance(scope, triggerId);
  }

  /**
   * Every Composio trigger instance, the paused ones too, and the account it sits on — the truth the reaper diffs against the activation rows.
   * Null, never a part of it, when it can't be read, so a transient failure can't read as "everything is orphaned" or "nothing is paused".
   */
  async listInstances(scope: PlatformKeyScope): Promise<ListedTriggerInstance[] | null> {
    if (!(await this.isConfigured(scope))) return null;
    try {
      return await this.composio.listTriggerInstances(scope);
    } catch (err) {
      this.logger.warn(`Composio trigger-instance listing failed: ${errorMessage(err)}`);
      return null;
    }
  }

  /**
   * Verify a delivery against the webhook secret of the project THIS scope's key opens. Fails CLOSED when
   * there is none — an unverifiable delivery never fires, whichever scope it claims to be for.
   */
  async verifyWebhook(
    scope: PlatformKeyScope,
    rawBody: Buffer,
    headers: Record<string, string>,
  ): Promise<ComposioWebhookVerifyResult> {
    return verifyComposioWebhook(rawBody, headers, await this.platformKeys.composioWebhookSecret(scope));
  }

  /**
   * The MANAGED Composio toolkit slugs — the only ones a Composio trigger can ever subscribe.
   * FAIL-OPEN: `null` (not an empty set) when undetermined, which {@link project} reads as "don't filter" —
   * a dead trigger offered is a papercut, an empty picker from an upstream hiccup is an outage.
   */
  private async managedToolkitSlugs(scope: PlatformKeyScope): Promise<Set<string> | null> {
    try {
      const toolkits = await this.composio.listManagedToolkits(scope);
      if (toolkits.length === 0) return null; // empty → treat as undetermined (fail open)
      return new Set(toolkits.map((t) => t.slug));
    } catch (err) {
      this.logger.warn(
        `Composio managed-toolkit fetch failed — trigger filter fails open: ${errorMessage(err)}`,
      );
      return null;
    }
  }

  /**
   * Project trigger types → picker rows + the public-type→slug map, intersected against the MANAGED toolkits so the
   * picker only offers subscribable triggers; a `null` managed set skips the intersection (fail-open).
   */
  private project(types: ComposioTriggerType[], managedToolkitSlugs: Set<string> | null): CatalogCache {
    const entries: ComposioProjectedCatalogEntry[] = [];
    const slugByType = new Map<string, string>();
    let droppedNonManaged = 0;
    for (const t of types) {
      // A toolkit with no shared managed OAuth app can never fire — no connection can subscribe it.
      if (managedToolkitSlugs && !managedToolkitSlugs.has(t.toolkitSlug)) {
        droppedNonManaged += 1;
        continue;
      }
      const app = toOurSlug(t.toolkitSlug);
      const type = `${app}.${t.slug.toLowerCase()}`;
      // The author gate refuses a type that is no `<app>.<trigger>`, so the picker never offers one.
      if (!isAppTriggerType(type)) continue;
      if (slugByType.has(type)) continue; // one row per public type (first slug wins)
      slugByType.set(type, t.slug);
      entries.push({
        name: t.name,
        type,
        category: app,
        description: t.description,
        parameters: projectParameters(t.config),
        auth: 'connection',
      });
    }
    if (droppedNonManaged > 0) {
      this.logger.log(
        `P1: dropped ${droppedNonManaged} non-managed Composio trigger(s) — toolkit has no shared managed OAuth app`,
      );
    }
    return { at: Date.now(), ttl: CATALOG_TTL_MS, entries, slugByType };
  }
}

/** A trigger's config JSON-schema → the picker's parameter shape, mapping schema types onto the picker's field vocabulary. */
function projectParameters(config: Record<string, unknown>): Record<string, unknown> {
  const props = isRecord(config.properties) ? config.properties : {};
  const required = Array.isArray(config.required)
    ? new Set(config.required.filter((r): r is string => typeof r === 'string'))
    : new Set<string>();
  const out: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(props)) {
    if (!isRecord(raw)) continue;
    const param: Record<string, unknown> = {
      type: fieldType(raw.type),
      description: typeof raw.description === 'string' ? raw.description : '',
      required: required.has(name),
    };
    if (raw.default !== undefined) param.default = raw.default;
    // A JSON-schema `enum` is a closed choice set — surface it as a dropdown, not a raw token field.
    const enumValues = Array.isArray(raw.enum)
      ? raw.enum.filter(
          (v): v is string | number | boolean =>
            typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
        )
      : [];
    if (enumValues.length > 0) {
      param.type = 'DROPDOWN';
      param.options = enumValues.map((v) => ({ label: String(v), value: v }));
    }
    out[name] = param;
  }
  return out;
}

function fieldType(jsonSchemaType: unknown): string {
  switch (jsonSchemaType) {
    case 'number':
    case 'integer':
      return 'NUMBER';
    case 'boolean':
      return 'BOOLEAN';
    default:
      return 'SHORT_TEXT'; // string / array / object / unknown → a text field
  }
}

const isSentMessages = (slackApp: string | null): boolean =>
  slackApp === null || slackApp === SLACK_APP_WITH_MESSAGES;

function knownOrNull(entries: ComposioProjectedCatalogEntry[]): ComposioProjectedCatalogEntry[] | null {
  return entries.length > 0 ? entries : null;
}
