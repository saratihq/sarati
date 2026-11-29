import { isRecord } from '../common/json-util';
import { isTriggerNode } from '../compiler/compile-ir';
import { stepsRunningAsAccounts } from '../connections/run-as-account';
import { AGENT_PROVIDER_LABEL } from '../runtime/agent';
import type { ActivationKind } from '../triggers/canvas/trigger-activation';
import { triggerNeedsOf } from '../triggers/canvas/trigger-kind';
import type { WebhookReach } from '../triggers/canvas/webhook-url';

/** Which accounts for an app serve a template: only one-click (managed) ones, only ones with their own credentials, or either. */
export type AccountKind = 'one_click' | 'own_credentials' | 'either';

/** An app a template's trigger or steps run as, and which of its accounts serve them. */
export interface AppNeed {
  app: string;
  account: AccountKind;
  node_ids: string[];
}

/** What a template needs to run, worked out from its document by the rules that run it. */
export interface TemplateNeeds {
  trigger: { type: string; kind: ActivationKind | null } | null;
  apps: AppNeed[];
  /** The apps among `apps` that are AI model providers. */
  ai_providers: string[];
  needs_public_url: boolean;
  needs_one_click: boolean;
  /** Its trigger is a Composio subscription, whose deliveries are refused without a webhook secret. */
  needs_webhook_secret: boolean;
  /** Apps needing a one-click account and own credentials at once, which one environment slot can never give. */
  conflicts: string[];
}

interface Demand {
  app: string;
  kind: AccountKind;
  nodeId: string;
}

/** What the template document `ir` needs: its trigger, the apps it runs as, and what this instance must offer. */
export function templateNeeds(ir: Record<string, unknown>): TemplateNeeds {
  const trigger = triggerNodeOf(ir);
  const needs = trigger === null ? null : triggerNeedsOf(trigger.type);
  const demands: Demand[] = stepsRunningAsAccounts(ir).map((step) => ({
    app: step.app,
    kind: step.managedOnly ? 'one_click' : 'either',
    nodeId: step.nodeId,
  }));
  if (trigger && needs?.slot) {
    demands.unshift({
      app: needs.slot.app,
      kind: needs.slot.managedOnly ? 'one_click' : 'own_credentials',
      nodeId: trigger.id,
    });
  }
  const apps = mergeByApp(demands);
  return {
    trigger: trigger === null ? null : { type: trigger.type, kind: needs?.kind ?? null },
    apps: apps.map(({ app, account, node_ids }) => ({ app, account, node_ids })),
    ai_providers: apps.map((need) => need.app).filter((app) => app in AGENT_PROVIDER_LABEL),
    needs_public_url: needs?.pushed ?? false,
    needs_one_click: apps.some((need) => need.account === 'one_click'),
    needs_webhook_secret: needs?.kind === 'composio_subscription',
    conflicts: apps.filter((need) => need.conflict).map((need) => need.app),
  };
}

function mergeByApp(demands: Demand[]): Array<AppNeed & { conflict: boolean }> {
  const byApp = new Map<string, { kinds: Set<AccountKind>; nodeIds: string[] }>();
  for (const demand of demands) {
    const entry = byApp.get(demand.app) ?? { kinds: new Set<AccountKind>(), nodeIds: [] };
    entry.kinds.add(demand.kind);
    entry.nodeIds.push(demand.nodeId);
    byApp.set(demand.app, entry);
  }
  return [...byApp.entries()].map(([app, { kinds, nodeIds }]) => ({
    app,
    account: accountOf(kinds),
    node_ids: nodeIds,
    conflict: kinds.has('one_click') && kinds.has('own_credentials'),
  }));
}

function accountOf(kinds: ReadonlySet<AccountKind>): AccountKind {
  if (kinds.has('one_click')) return 'one_click';
  return kinds.has('own_credentials') ? 'own_credentials' : 'either';
}

function triggerNodeOf(ir: Record<string, unknown>): { id: string; type: string } | null {
  const nodes: unknown[] = Array.isArray(ir.nodes) ? ir.nodes : [];
  for (const node of nodes) {
    if (!isRecord(node) || typeof node.id !== 'string' || typeof node.node_type !== 'string') continue;
    const metadata = isRecord(node.metadata) ? node.metadata : undefined;
    if (isTriggerNode({ node_type: node.node_type, ...(metadata ? { metadata } : {}) })) {
      return { id: node.id, type: node.node_type };
    }
  }
  return null;
}

/** Why a workspace can't use a template yet. */
export type TemplateBlocker =
  'trigger_not_offered' | 'needs_one_click' | 'needs_public_url' | 'needs_webhook_secret';

/** What a workspace on this instance offers a template. */
export interface TemplateOffer {
  /** Whether the workspace's trigger list offers the template's trigger, as the author gate judges it. */
  triggerOffered: boolean;
  oneClick: boolean;
  reach: WebhookReach;
  verifiesDeliveries: boolean;
}

// An app's own deliveries come from the internet; an incoming webhook's senders may share this instance's network.
function reachesItsSenders(kind: ActivationKind | null, reach: WebhookReach): boolean {
  if (kind === 'webhook') return reach !== 'this_machine';
  return reach === 'internet';
}

/** Each thing `offer` lacks for a template that needs `needs`, in a fixed order. */
export function templateBlockers(needs: TemplateNeeds, offer: TemplateOffer): TemplateBlocker[] {
  const kind = needs.trigger?.kind ?? null;
  const blocked: Array<[TemplateBlocker, boolean]> = [
    ['trigger_not_offered', !offer.triggerOffered],
    ['needs_one_click', needs.needs_one_click && !offer.oneClick],
    ['needs_public_url', needs.needs_public_url && !reachesItsSenders(kind, offer.reach)],
    ['needs_webhook_secret', needs.needs_webhook_secret && !offer.verifiesDeliveries],
  ];
  return blocked.filter(([, applies]) => applies).map(([blocker]) => blocker);
}
