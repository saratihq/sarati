import { Injectable, Logger } from '@nestjs/common';

import { DomainError } from '../common/domain-error';
import type { RunActionResult } from '../providers/managed-integration-provider';
import { ComposioProvider } from './composio.provider';
import { directOverride, type DirectToolOverride } from './composio-direct-overrides';
import { failureReason, upstreamRejection } from './composio-upstream-rejection';
import { oneClickRefusal } from './one-click-refusals';
import { requiredConstraintsFor } from './composio-required-constraints';
import {
  fieldName,
  fillDeclared,
  isBlank,
  matchTool,
  translateProps,
  type PropTranslation,
  type ToolMatch,
} from './composio-tool-mapping';
import { toComposioSlug } from './managed-connections.service';
import type { PlatformKeyScope } from '../platform/platform-keys.service';
import { composioToolBySlug, declaredProps, frozenClockArguments } from '../providers/sdk-actions.registry';

export interface ComposioExecuteInput {
  /** Whose Composio key runs this — the scope owning the connection/workflow. */
  scope: PlatformKeyScope;
  /** Our app slug, e.g. `trello`, `slack`. */
  appSlug: string;
  /** Our action name (the part after `<app>.`), e.g. `get_card`, `listUsers`. */
  actionName: string;
  /** The node's configured props (upstream refs already resolved). */
  props: Record<string, unknown>;
  /** Composio connected-account id from the managed connection. */
  connectedAccountId: string;
  /** Our end-user id — Composio requires it alongside the account id. */
  userId: string;
  /** The EXACT tool this action was built from (slug + arg names/types/required); absent → the name matcher is used. */
  tool?: {
    slug: string;
    inputProperties: string[];
    inputTypes?: Record<string, string>;
    required?: string[];
    choiceInputs?: string[];
  };
}

/**
 * The Composio EXECUTION rail: maps OUR public action to a Composio tool, translates props → arguments, and maps the
 * `{successful,data,error}` envelope back to a `RunActionResult` — runs-but-fails is a step error, never a 500.
 * The managed-connection guard lives in the router; only managed rows reach here.
 */
@Injectable()
export class ComposioExecutionProvider {
  private readonly logger = new Logger(ComposioExecutionProvider.name);
  /** Resolved tool per `<toolkit>␟<action>`; `null` is a memoised confirmed miss, so we don't re-list on every step. */
  private readonly toolCache = new Map<string, ToolMatch | null>();

  constructor(private readonly composio: ComposioProvider) {}

  /** Whether the fallback rail can run at all for this scope (a Composio key is stored). */
  async isConfigured(scope: PlatformKeyScope): Promise<boolean> {
    return this.composio.isConfigured(scope);
  }

  async execute(input: ComposioExecuteInput): Promise<RunActionResult> {
    const publicType = `${input.appSlug}.${input.actionName}`;
    const noEquivalent = new DomainError(
      `"${publicType}" can't run on a managed connection yet — no equivalent managed action is available`,
    );

    // Curated override first; `null` = a known unmappable action (honest 400).
    const override = directOverride(publicType);
    if (override === null) throw noEquivalent;
    if (override) return this.runOverride(publicType, override, input);

    // The router's exact catalog slug is the common path — no name matching, no misroute.
    const tool = input.tool ?? (await this.matchToolFor(input.scope, input.appSlug, input.actionName));
    if (!tool) throw noEquivalent;

    const base = translateProps(input.props, tool.inputProperties, tool.inputTypes, tool.choiceInputs);
    const warnings = this.warningsFromTranslation(publicType, tool.slug, base, base.dropped);
    // Pre-flight so a missing required input is a clean 400 before we burn a Composio call.
    this.assertRequired(publicType, tool.slug, base.arguments, unfilled(tool.required, base.arguments));

    const data = await this.runTool(input.scope, publicType, tool.slug, {
      connectedAccountId: input.connectedAccountId,
      userId: input.userId,
      arguments: base.arguments,
    });
    return this.withWarnings(data, warnings);
  }

  /**
   * Run a curated override. Its mapping is ADDITIVE (base translation first, overlay on top, overlay wins) only when it
   * targets the SAME tool the catalog recorded — a RETARGETED override would build the base against the wrong tool's
   * args, so there it stays purely replacing.
   */
  private async runOverride(
    publicType: string,
    override: DirectToolOverride,
    input: ComposioExecuteInput,
  ): Promise<RunActionResult> {
    const { props, emptied } = fillDeclared(input.props, declaredProps(publicType));
    const overlay = override.toArguments(props);
    const lost = override.lost ?? {};
    const sameTool = input.tool?.slug === override.toolSlug ? input.tool : undefined;

    let args: Record<string, unknown> = overlay;
    const warnings: string[] = [];
    if (sameTool) {
      const base = translateProps(
        props,
        sameTool.inputProperties,
        sameTool.inputTypes,
        sameTool.choiceInputs,
      );
      args = { ...base.arguments, ...overlay };
      // Only a prop the base couldn't place AND the overlay didn't rescue is a genuine silent drop.
      const genuinelyDropped = base.dropped.filter(
        (name) => !(name in lost) && !overrideConsumes(override, name, props),
      );
      // An argument the overlay sends is never the base's unconverted one.
      const coercionSkipped = base.coercionSkipped.filter((arg) => !(arg in overlay));
      warnings.push(
        ...this.warningsFromTranslation(
          publicType,
          override.toolSlug,
          { ...base, coercionSkipped },
          genuinelyDropped,
        ),
      );
    }
    warnings.push(...Object.entries(lost).flatMap(([name, says]) => says(props[name]) ?? []));
    const required = (sameTool ?? composioToolBySlug(override.toolSlug))?.required;
    const missing = unfilled(required, args).map((arg) => fieldFilling(override, arg, publicType, props));
    this.assertRequired(publicType, override.toolSlug, args, [...new Set([...emptied, ...missing])]);

    const data = await this.runTool(input.scope, publicType, override.toolSlug, {
      connectedAccountId: input.connectedAccountId,
      userId: input.userId,
      arguments: args,
    });
    return this.withWarnings(data, warnings);
  }

  /** Non-fatal honesty notes for one translation — `dropped` is a parameter so the override path can pre-filter it. */
  private warningsFromTranslation(
    publicType: string,
    toolSlug: string,
    translation: PropTranslation,
    dropped: string[],
  ): string[] {
    const warnings: string[] = [];
    const declared = declaredProps(publicType);
    if (dropped.length > 0) {
      this.logger.warn(
        `Composio ${publicType} → ${toolSlug}: unmapped prop(s) dropped: ${dropped.join(', ')}`,
      );
      for (const name of dropped) {
        warnings.push(
          `Input "${fieldName(name, declared)}" has no matching argument on ${toolSlug} and was ignored.`,
        );
      }
    }
    for (const name of translation.coercionSkipped) {
      warnings.push(
        `Input "${fieldName(name, declared)}" couldn't be converted to its declared type; ${toolSlug} may reject it.`,
      );
    }
    return warnings;
  }

  /**
   * Throw a clean 400 for a missing required input BEFORE the Composio call — the `missing` fields, the curated one-of
   * groups, and any argument the tool would fill with a frozen clock.
   */
  private assertRequired(
    publicType: string,
    toolSlug: string,
    args: Record<string, unknown>,
    missing: string[],
  ): void {
    // An id or a date bound left blank is no more given than one left out.
    const notGiven = (name: string): boolean => isUnset(args[name]);
    const unmetGroups = requiredConstraintsFor(publicType).filter((group) => group.oneOf.every(notGiven));
    const frozen = frozenClockArguments(toolSlug).filter(notGiven);
    if (missing.length === 0 && unmetGroups.length === 0 && frozen.length === 0) return;
    const declared = declaredProps(publicType);
    const named = (fields: string[]): string[] => fields.map((field) => fieldName(field, declared));
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`missing required input(s): ${named(missing).join(', ')}`);
    for (const group of unmetGroups) parts.push(`provide at least one of: ${group.label}`);
    if (frozen.length > 0) {
      parts.push(
        `set ${named(frozen)
          .map((name) => `"${name}"`)
          .join(' and ')} — left empty, the provider fills in a fixed past date and silently hides results`,
      );
    }
    throw new DomainError(`"${publicType}" can't run — ${parts.join('; ')}`, 400);
  }

  /** Attach the honesty channel only when there's something to say (keeps a clean run clean). */
  private withWarnings(data: unknown, warnings: string[]): RunActionResult {
    return warnings.length > 0 ? { output: data, warnings } : { output: data };
  }

  /** Execute a KNOWN tool slug (the caller owns it — no name matching), with the same run-but-fails 422 mapping. */
  executeBySlug(
    scope: PlatformKeyScope,
    toolSlug: string,
    params: { connectedAccountId: string; userId: string; arguments: Record<string, unknown> },
  ): Promise<unknown> {
    return this.runTool(scope, toolSlug, toolSlug, params);
  }

  /** One tools/execute call: ran-but-failed becomes a structured 422 carrying the real message, never an opaque 500. */
  private async runTool(
    scope: PlatformKeyScope,
    label: string,
    toolSlug: string,
    params: { connectedAccountId: string; userId: string; arguments: Record<string, unknown> },
  ): Promise<unknown> {
    const result = await this.composio.executeTool(scope, toolSlug, params);
    if (!result.successful) {
      throw failedWith(
        label,
        result.error ?? failureReason(result.data) ?? 'the managed action reported failure',
      );
    }
    // `successful` covers the HTTP call, not the API's answer to it.
    const rejected = upstreamRejection(result.data);
    if (rejected) throw failedWith(label, rejected);
    return result.data;
  }

  /** LAST-RESORT fuzzy matcher for an action NOT in the prebuilt catalog; returns `null` rather than guess. */
  private async matchToolFor(
    scope: PlatformKeyScope,
    appSlug: string,
    actionName: string,
  ): Promise<ToolMatch | null> {
    const toolkit = toComposioSlug(appSlug);
    const key = `${this.composio.partitionOf(scope)}␟${toolkit}␟${actionName}`;
    const cached = this.toolCache.get(key);
    if (cached !== undefined) return cached;
    const tools = await this.composio.listTools(scope, toolkit);
    const match = matchTool(actionName, toolkit, tools);
    if (!match) {
      this.logger.warn(`Composio fallback: no tool matches ${appSlug}.${actionName} in toolkit "${toolkit}"`);
    }
    this.toolCache.set(key, match);
    return match;
  }
}

function failedWith(label: string, reason: string): DomainError {
  const plain = oneClickRefusal(label, reason);
  return new DomainError(`${label} failed: ${plain?.message ?? reason}`, 422, plain?.details);
}

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null;
}

function isUnset(value: unknown): boolean {
  return isAbsent(value) || isBlank(value);
}

/** The arguments a tool requires that `args` leaves out. */
function unfilled(required: string[] | undefined, args: Record<string, unknown>): string[] {
  return (required ?? []).filter((name) => isAbsent(args[name]));
}

/** The step's own field that fills the tool's argument `arg`, found by setting each unset one; `arg` itself when none does. */
function fieldFilling(
  override: DirectToolOverride,
  arg: string,
  publicType: string,
  props: Record<string, unknown>,
): string {
  const unset = [...declaredProps(publicType).keys()].filter((name) => isUnset(props[name]));
  const fills = (name: string, sample: string): boolean => {
    try {
      return !isAbsent(override.toArguments({ ...props, [name]: sample })[arg]);
    } catch {
      return false; // no sample of what this field takes
    }
  };
  // One reads as a list, one as a sheet's cell: every kind of field takes either.
  return unset.find((name) => fills(name, '["x"]') || fills(name, 'x!A1')) ?? arg;
}

/** Whether the override consumes prop `name`, by differential probe: re-run `toArguments` with it present vs removed. */
function overrideConsumes(
  override: DirectToolOverride,
  name: string,
  props: Record<string, unknown>,
): boolean {
  const withProp = override.toArguments(props);
  const without: Record<string, unknown> = { ...props };
  delete without[name];
  const withoutProp = override.toArguments(without);
  return JSON.stringify(withProp) !== JSON.stringify(withoutProp);
}
