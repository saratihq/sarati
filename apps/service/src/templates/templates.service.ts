import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { Principal } from '../auth/principal';
import { DomainError } from '../common/domain-error';
import { isRecord } from '../common/json-util';
import { admitsTrigger } from '../compose/author-validation';
import { ComposeCatalogService } from '../compose/compose-catalog.service';
import type { EnvConfig } from '../config/env.config';
import { PlatformKeysService } from '../platform/platform-keys.service';
import { ComposioTriggerProvider } from '../providers/composio-trigger.provider';
import type { UnreadListing } from '../triggers/trigger-catalog.service';
import { webhookReach, type WebhookReach } from '../triggers/canvas/webhook-url';
import {
  readTemplates,
  type FirstRun,
  type LoadedTemplate,
  type SetupNote,
  type TemplateManifest,
} from './template-files';
import {
  templateBlockers,
  templateNeeds,
  type TemplateBlocker,
  type TemplateNeeds,
} from './template-requirements';

/** Where the template directories are read from; null when the build carries none. */
export const TEMPLATES_ROOT = Symbol('TEMPLATES_ROOT');

/** A template as the gallery lists it, with what it needs and whether this caller can use it. */
export interface TemplateSummary extends TemplateNeeds {
  slug: string;
  title: string;
  outcome: string;
  categories: string[];
  shows: string;
  revision: number;
  /** The day it ran with real accounts; null for one that hasn't yet. */
  verified_at: string | null;
  /** Each step and trigger type it holds, once, in document order. */
  node_types: string[];
  /** Its line on an empty dashboard and canvas; null for a template without one. */
  line: TemplateManifest['line'] | null;
  available: boolean;
  /** Each thing this workspace lacks to use the template; flagged, never hidden. */
  blocked_by: TemplateBlocker[];
  /** Why the trigger could not be checked against Composio's live listing, when it could not. */
  trigger_unverified: UnreadListing | null;
}

/** A template's page: its summary, its document, and how to set it up. */
export interface TemplateDetail extends TemplateSummary {
  workflow: Record<string, unknown>;
  setup: SetupNote[];
  /** What its first real Run says and starts with; null for one that runs as any workflow does. */
  first_run: FirstRun | null;
  how_to_change: string[];
  checks: Array<{ check: string; observed: string }>;
  verified_commit: string | null;
}

interface Template extends LoadedTemplate {
  needs: TemplateNeeds;
}

interface Offer {
  offersTrigger: (type: string) => boolean | UnreadListing;
  oneClick: boolean;
  reach: WebhookReach;
  verifiesDeliveries: boolean;
}

/** The templates shipped with this build, read once at boot, and what each caller's workspace can use. */
@Injectable()
export class TemplatesService {
  private readonly logger = new Logger(TemplatesService.name);
  private readonly templates: Template[];

  constructor(
    @Inject(TEMPLATES_ROOT) root: string | null,
    private readonly catalog: ComposeCatalogService,
    private readonly platformKeys: PlatformKeysService,
    private readonly composioTriggers: ComposioTriggerProvider,
    private readonly config: ConfigService<{ env: EnvConfig }, true>,
  ) {
    const { templates, problems } = readTemplates(root);
    for (const problem of problems) this.logger.error(`Template not loaded — ${problem}`);
    this.templates = templates.map((template) => ({ ...template, needs: templateNeeds(template.workflow) }));
  }

  /** Every template, with whether `principal`'s active workspace can use it. */
  async list(principal: Principal): Promise<TemplateSummary[]> {
    const offer = await this.offerFor(principal, this.templates);
    return this.templates.map((template) => summaryOf(template, offer));
  }

  /** One template's page for `principal`; 404 for a slug this build doesn't carry. */
  async get(principal: Principal, slug: string): Promise<TemplateDetail> {
    const template = this.templates.find((candidate) => candidate.slug === slug);
    if (!template) throw new DomainError(`Template '${slug}' not found`, 404);
    const offer = await this.offerFor(principal, [template]);
    return {
      ...summaryOf(template, offer),
      workflow: template.workflow,
      setup: template.manifest.setup,
      first_run: template.manifest.first_run ?? null,
      how_to_change: template.manifest.how_to_change,
      checks: template.verification?.checks ?? [],
      verified_commit: template.verification?.commit ?? null,
    };
  }

  // What the caller's workspace offers, asking Composio, and for a webhook secret, only where some template needs it.
  private async offerFor(principal: Principal, templates: Template[]): Promise<Offer> {
    const at = { userId: principal.user.id, orgId: principal.activeOrgId };
    const triggerTypes = templates.flatMap((template) =>
      template.needs.trigger ? [template.needs.trigger.type] : [],
    );
    const facts = await this.catalog.authoringFactsFor(triggerTypes, at);
    const scope = await this.platformKeys.scopeFor(at.userId, at.orgId);
    const asks = (need: (n: TemplateNeeds) => boolean): boolean =>
      templates.some((template) => need(template.needs));
    return {
      offersTrigger: facts.offersTrigger,
      oneClick: facts.oneClick,
      reach: webhookReach(this.config.get('env', { infer: true })),
      verifiesDeliveries: asks((n) => n.needs_webhook_secret)
        ? await this.composioTriggers.verifiesDeliveries(scope)
        : true,
    };
  }
}

function summaryOf(template: Template, offer: Offer): TemplateSummary {
  const { needs, manifest } = template;
  const admitted = needs.trigger ? admitsTrigger(needs.trigger.type, offer.offersTrigger) : true;
  const blockedBy = templateBlockers(needs, { ...offer, triggerOffered: admitted !== false });
  return {
    slug: template.slug,
    title: manifest.title,
    outcome: manifest.outcome,
    categories: manifest.categories,
    shows: manifest.shows,
    revision: manifest.revision,
    verified_at: template.verification?.verified_at ?? null,
    node_types: nodeTypesOf(template.workflow),
    line: manifest.line ?? null,
    ...needs,
    available: blockedBy.length === 0,
    blocked_by: blockedBy,
    trigger_unverified: typeof admitted === 'string' ? admitted : null,
  };
}

function nodeTypesOf(workflow: Record<string, unknown>): string[] {
  const nodes: unknown[] = Array.isArray(workflow.nodes) ? workflow.nodes : [];
  const types = nodes.flatMap((node) =>
    isRecord(node) && typeof node.node_type === 'string' ? [node.node_type] : [],
  );
  return [...new Set(types)];
}
