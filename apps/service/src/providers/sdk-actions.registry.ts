import { readFileSync } from 'node:fs';

import { Logger } from '@nestjs/common';
import { type Action, actions, type AuthScheme, type ManifestEntry } from '@sarati/actions-sdk';

import { errorMessage } from '../common/error-message';
import { dataFile } from '../generation/data-dir';
import { APP_SLUG, isAppSlug } from '../runtime/app-slug';

/** Merge-time curation counts are logged here (no DI — a standalone Logger). */
const logger = new Logger('SdkActionsRegistry');

/**
 * The SDK action REGISTRY + catalog projection, plus the Composio catalog projection (the universal fallback surface).
 * Deliberately DI-free so every seam that must agree on "ours vs. fallback" can import it; keyed by the PUBLIC
 * `<slug>.<action>` type a plan node's `actionId` carries, so resolution is an exact lookup, never a vendor guess.
 */

type AnyAction = Action<never, unknown>;
const CATALOG_ACTIONS = actions.catalogActions as unknown as readonly AnyAction[];

/** PUBLIC type → SDK action. Frozen at module load; the SDK catalog is static. */
const REGISTRY: ReadonlyMap<string, AnyAction> = new Map(
  CATALOG_ACTIONS.map((action) => [action.type, action]),
);

/** Whether a plan's action type resolves to one of OUR clean-room actions. */
export function isSdkActionType(type: string): boolean {
  return REGISTRY.has(type);
}

/** The SDK action for a public type, or undefined when none is ours. */
export function sdkAction(type: string): AnyAction | undefined {
  return REGISTRY.get(type);
}

/** How `app` signs in on our own steps, or undefined when it has none that need an account. */
export function sdkAuthScheme(app: string): AuthScheme | undefined {
  return CATALOG_ACTIONS.find(({ type, auth }) => appSlugOf(type) === app && auth.type !== 'none')?.auth;
}

/** What an SDK action declares of one field, as far as filling it in before a run goes. */
export interface DeclaredProp {
  /** The field's own name, as the editor shows it. */
  label: string;
  required: boolean;
  /** Takes text as typed, so blank text is a value; in any other field it is an emptied one. */
  freeText: boolean;
  default?: unknown;
}

const FREE_TEXT_KINDS: ReadonlySet<string> = new Set(['SHORT_TEXT', 'LONG_TEXT']);

const declaredPropsCache = new Map<string, ReadonlyMap<string, DeclaredProp>>();

/** The fields SDK action `type` declares, by name; empty for an action that is not ours. */
export function declaredProps(type: string): ReadonlyMap<string, DeclaredProp> {
  let declared = declaredPropsCache.get(type);
  if (!declared) {
    declared = new Map(
      Object.entries(REGISTRY.get(type)?.toManifest().props ?? {}).map(([name, prop]) => [
        name,
        {
          label: prop.displayName,
          required: prop.required,
          freeText: FREE_TEXT_KINDS.has(prop.type),
          default: prop.defaultValue,
        },
      ]),
    );
    declaredPropsCache.set(type, declared);
  }
  return declared;
}

/** The platform catalog-row shape (name/type/category/description/parameters/auth). */
export type CatalogEntry = Record<string, unknown>;

/** Project every SDK action to the platform catalog-row shape, so consumers treat ours identically to Composio rows. */
export function sdkCatalogEntries(): CatalogEntry[] {
  return CATALOG_ACTIONS.map((action) => manifestToCatalogEntry(action.toManifest(), action.auth));
}

const BASIC_FIELD_HINTS: Readonly<Record<string, { usernameHint: string; passwordHint: string }>> = {
  jira: { usernameHint: 'Your Atlassian account email', passwordHint: 'An Atlassian API token' },
  mailchimp: { usernameHint: 'Any text — Mailchimp ignores it', passwordHint: 'Your Mailchimp API key' },
  zendesk: {
    usernameHint: '{email}/token — your Zendesk email followed by /token, e.g. me@acme.com/token',
    passwordHint: 'A Zendesk API token',
  },
};

/** The auth scheme as SERIALIZABLE wire metadata for the client's credential form — a `custom` scheme's `apply()` stays server-side. */
export function serializeAuthScheme(scheme: AuthScheme, app: string): Record<string, unknown> {
  switch (scheme.type) {
    case 'apiKey':
      return { type: 'apiKey', in: scheme.in, name: scheme.name, prefix: scheme.prefix ?? '' };
    case 'oauth2':
      return {
        type: 'oauth2',
        ...(scheme.authUrl ? { authUrl: scheme.authUrl } : {}),
        ...(scheme.tokenUrl ? { tokenUrl: scheme.tokenUrl } : {}),
        scopes: scheme.scopes ?? [],
      };
    case 'basic':
      return { type: 'basic', ...BASIC_FIELD_HINTS[app] };
    case 'custom':
      return { type: 'custom' };
    case 'none':
      return { type: 'none' };
  }
}

function manifestToCatalogEntry(manifest: ManifestEntry, scheme: AuthScheme): CatalogEntry {
  const parameters: Record<string, unknown> = {};
  for (const [name, prop] of Object.entries(manifest.props)) {
    parameters[name] = {
      type: prop.type,
      label: prop.displayName,
      description: prop.description ?? prop.displayName,
      required: prop.required,
      ...(prop.defaultValue !== undefined ? { defaultValue: prop.defaultValue } : {}),
      ...(prop.options ? { options: prop.options } : {}),
    };
  }
  return {
    name: manifest.displayName,
    type: manifest.type,
    category: manifest.type.slice(0, manifest.type.indexOf('.')),
    description: manifest.description,
    parameters,
    auth: manifest.authType === 'none' ? 'none' : 'connection',
    // Absent on Composio rows (managed) — the client shows a BYO form only where this is present.
    authScheme: serializeAuthScheme(scheme, appSlugOf(manifest.type)),
  };
}

/**
 * Apps for which we offer ONLY our own SDK actions, suppressing the Composio-catalog rows ("offered = works").
 * CATALOG slugs, not Composio toolkit names (`sheets` not `googlesheets`).
 */
const MANAGED_BROKEN_APPS: ReadonlySet<string> = new Set([
  'gmail',
  'sheets',
  'docs',
  'drive',
  'slides',
  'calendar',
]);

/** The app slug (category) of a public `<slug>.<action>` type — LENIENT: a dotless type is its own category. */
export function appSlugOf(type: string): string {
  const dot = type.indexOf('.');
  return dot > 0 ? type.slice(0, dot) : type;
}

/**
 * The app slug of a public `<slug>.<action>` type, VALIDATED — `null` unless the type is a
 * well-formed `<slug>.<name>`. This is the routing/slot-resolution answer; {@link appSlugOf} is the
 * catalog-grouping one. Keep them adjacent: one loosening the other is a routing bug.
 */
export function validatedAppSlug(type: string): string | null {
  const dot = type.indexOf('.');
  if (dot <= 0) return null;
  const slug = type.slice(0, dot);
  return isAppSlug(slug) ? slug : null;
}

const BUILT_IN_NAMESPACE = 'orchestr';

/** Whether `type` is a well-formed public `<app>.<trigger>` trigger type: an app slug, never the built-in nodes' `orchestr`, and a non-empty lowercase trigger after it, as every trigger list writes one. */
export function isAppTriggerType(type: string): boolean {
  const app = validatedAppSlug(type);
  if (app === null || app === BUILT_IN_NAMESPACE) return false;
  const trigger = type.slice(app.length + 1);
  return trigger !== '' && trigger === trigger.toLowerCase();
}

// ─── Composio universal fallback catalog ────────────────────────────────────

/**
 * The prebuilt Composio catalog (`data/composio_catalog.json`) — the file IS the source, never a runtime fetch.
 * Lazily loaded + cached; a missing/corrupt file degrades to an empty list rather than throwing into a request.
 */
let composioCatalogCache: CatalogEntry[] | null = null;
let composioTypeCache: Set<string> | null = null;

export function loadComposioCatalog(): CatalogEntry[] {
  if (composioCatalogCache) return composioCatalogCache;
  let entries: CatalogEntry[] = [];
  const path = dataFile(__dirname, 'composio_catalog.json');
  if (!path) {
    logger.warn(
      'composio_catalog.json not found — the Composio fallback catalog is EMPTY, so only SDK actions are offered',
    );
  } else {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (Array.isArray(parsed)) {
        entries = parsed.filter((e): e is CatalogEntry => e !== null && typeof e === 'object');
      } else {
        logger.warn(`${path} is not a JSON array — the Composio fallback catalog is EMPTY`);
      }
    } catch (err) {
      // Fail-open so a corrupt file degrades the catalog instead of throwing into a request.
      logger.warn(`Could not read ${path} (${errorMessage(err)}) — the Composio fallback catalog is EMPTY`);
    }
  }
  composioCatalogCache = entries;
  return entries;
}

function composioCatalogTypes(): Set<string> {
  composioTypeCache ??= new Set(loadComposioCatalog().map((e) => String(e.type)));
  return composioTypeCache;
}

/** The EXACT Composio tool a catalog action executes as (see {@link composioToolFor}). */
export interface ComposioCatalogTool {
  slug: string;
  inputProperties: string[];
  inputTypes: Record<string, string>;
  /** The arg names the schema marks `required: true` — the pre-flight validator's input. */
  required: string[];
  /** The arg names that take one of a fixed set of choices, none of them empty. */
  choiceInputs: string[];
}

let composioToolCache: Map<string, ComposioCatalogTool> | null = null;
let composioToolBySlugCache: Map<string, ComposioCatalogTool> | null = null;

/**
 * The EXACT Composio tool a catalog action executes as. Execution MUST route by this recorded slug, never by
 * re-deriving it from the public `type`. `undefined` (not a Composio row / no recorded slug) → caller uses the name matcher.
 */
export function composioToolFor(type: string): ComposioCatalogTool | undefined {
  return composioTools().get(type);
}

function composioTools(): Map<string, ComposioCatalogTool> {
  if (!composioToolCache) {
    composioToolCache = new Map();
    for (const e of loadComposioCatalog()) {
      const slug = typeof e.composioSlug === 'string' ? e.composioSlug : '';
      if (!slug) continue;
      const params =
        e.parameters && typeof e.parameters === 'object' ? (e.parameters as Record<string, unknown>) : {};
      const inputTypes: Record<string, string> = {};
      const required: string[] = [];
      const choiceInputs: string[] = [];
      for (const [name, schema] of Object.entries(params)) {
        if (!schema || typeof schema !== 'object') continue;
        const arg = schema as { type?: unknown; required?: unknown; options?: unknown };
        if (typeof arg.type === 'string') inputTypes[name] = arg.type;
        if (arg.required === true) required.push(name);
        if (Array.isArray(arg.options) && arg.options.length > 0 && !arg.options.includes('')) {
          choiceInputs.push(name);
        }
      }
      composioToolCache.set(String(e.type), {
        slug,
        inputProperties: Object.keys(params),
        inputTypes,
        required,
        choiceInputs,
      });
    }
  }
  return composioToolCache;
}

/** The recorded Composio tool `slug`, whichever catalog action runs it. */
export function composioToolBySlug(slug: string): ComposioCatalogTool | undefined {
  composioToolBySlugCache ??= new Map([...composioTools().values()].map((tool) => [tool.slug, tool]));
  return composioToolBySlugCache.get(slug);
}

/** A literal date as a parameter default: a clock frozen when the tool's schema was generated. */
const FROZEN_CLOCK_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}|$)/;

let frozenClockCache: Map<string, string[]> | null = null;

/**
 * The arguments of Composio tool `slug` whose recorded default is a frozen clock. Left unset, the tool fills them
 * with that past date and silently filters its results — so callers must always send them.
 */
export function frozenClockArguments(slug: string): readonly string[] {
  if (!frozenClockCache) {
    frozenClockCache = new Map();
    for (const row of loadComposioCatalog()) {
      const params = row.parameters && typeof row.parameters === 'object' ? row.parameters : {};
      const frozen = Object.entries(params as Record<string, unknown>)
        .filter(([, schema]) => {
          const value =
            schema && typeof schema === 'object' ? (schema as { default?: unknown }).default : undefined;
          return typeof value === 'string' && FROZEN_CLOCK_RE.test(value);
        })
        .map(([name]) => name);
      if (frozen.length > 0 && typeof row.composioSlug === 'string')
        frozenClockCache.set(row.composioSlug, frozen);
    }
  }
  return frozenClockCache.get(slug) ?? [];
}

/**
 * Whether `type` is an executable Composio-catalog action — the router's general-fallback gate.
 * Permissive by design (it covers EVERY managed-toolkit tool); the conservative SURFACING rule is {@link mergeComposioCatalog}.
 */
export function isComposioCatalogType(type: string): boolean {
  return composioCatalogTypes().has(type);
}

/** Whether running action `type` takes an account: an SDK action unless its auth is `none`, a Composio action always (that rail runs only on a managed connection). */
export function actionNeedsAccount(type: string): boolean {
  const action = REGISTRY.get(type);
  if (action) return action.auth.type !== 'none';
  return isComposioCatalogType(type);
}

/** Whether action `type` runs only on a managed (one-click) account: with no SDK action, only the Composio rail runs it. */
export function actionNeedsManagedAccount(type: string): boolean {
  return !REGISTRY.has(type) && isComposioCatalogType(type);
}

/**
 * Whether SOME execution rail claims this action type — the SINGLE definition both the router (run time) and the
 * version-write commit gate (save time) key on, so commit-reject ⟺ run-400. Deliberately the RUNNABLE set,
 * broader than the OFFER set ({@link mergeComposioCatalog}): a de-offered-but-runnable action must still commit.
 */
export function isRoutableActionType(type: string): boolean {
  return isSdkActionType(type) || isComposioCatalogType(type);
}

/**
 * A MUTATION verb (a write) in an action's post-dot name. The offerability gate keys on the VERB, never on
 * parameter count — reads may legitimately take no parameters, so a blanket 0-param drop would kill ~189 legit ones.
 */
const MUTATION_VERB_RE = /^(create|post|insert|upload|update|patch|put|send|add|delete|remove|set|replace)_/;

/** A well-formed public `<app>.<action>` id — the letter-first app slug + a snake action tail. */
const OFFERABLE_TYPE_RE = new RegExp(`^${APP_SLUG}\\.[a-z0-9_]+$`);

/**
 * Whether a Composio catalog ROW is worth OFFERING: (a) well-formed id + non-empty `composioSlug`,
 * (b) not deprecated, (c) a mutation verb carries ≥1 parameter. Applied ONLY to Composio rows and ONLY to
 * the SURFACE — {@link loadComposioCatalog} stays unfiltered so already-authored nodes keep running.
 */
export function isOfferable(row: CatalogEntry): boolean {
  const type = typeof row.type === 'string' ? row.type : '';
  const composioSlug = typeof row.composioSlug === 'string' ? row.composioSlug : '';
  if (!OFFERABLE_TYPE_RE.test(type) || composioSlug === '') return false; // (a)
  const name = typeof row.name === 'string' ? row.name : '';
  const description = typeof row.description === 'string' ? row.description : '';
  if (/deprecat/i.test(name) || /^\s*\[deprecated\]/i.test(description)) return false; // (b)
  const action = type.slice(type.indexOf('.') + 1);
  const paramCount =
    row.parameters && typeof row.parameters === 'object' ? Object.keys(row.parameters).length : 0;
  if (MUTATION_VERB_RE.test(action) && paramCount === 0) return false; // (c) parameterless write
  return true;
}

/**
 * Fold the Composio catalog into the SDK catalog (the DISCOVERY surface), dedup strictly SDK > Composio:
 * drop (1) exact-type collisions, (2) every row of a {@link MANAGED_BROKEN_APPS} app, (3) non-{@link isOfferable} rows.
 * Execution routing is deliberately more permissive than this surface — see {@link isComposioCatalogType}.
 */
export function mergeComposioCatalog(entries: readonly CatalogEntry[]): CatalogEntry[] {
  const composio = loadComposioCatalog();
  if (composio.length === 0) return [...entries];
  const existingTypes = new Set(entries.map((e) => String(e.type)));
  const survivors: CatalogEntry[] = [];
  let droppedNonOfferable = 0;
  for (const row of composio) {
    const type = String(row.type);
    if (existingTypes.has(type)) continue; // (1) an SDK action owns this exact id
    if (MANAGED_BROKEN_APPS.has(appSlugOf(type))) continue; // (2) curated Google apps → ours only
    if (!isOfferable(row)) {
      droppedNonOfferable += 1; // (3) structurally-broken → never offer
      continue;
    }
    survivors.push(row.source === 'composio' ? row : { ...row, source: 'composio' });
  }
  if (droppedNonOfferable > 0) {
    logger.log(
      `P1: dropped ${droppedNonOfferable} non-offerable Composio action(s) from the catalog surface`,
    );
  }
  return [...entries, ...survivors];
}
