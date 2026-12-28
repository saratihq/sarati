import { join } from 'node:path';

import type { DataSource } from 'typeorm';

import { separateOverlappingNodes } from '../compose/apply-ops';
import { validateAuthoredIr } from '../compose/author-validation';
import { ComposeCatalogService } from '../compose/compose-catalog.service';
import { isRecord } from '../common/json-util';
import { isTriggerNode } from '../compiler/compile-ir';
import { dataFile } from '../generation/data-dir';
import { VectorStore } from '../generation/vector-store';
import { computeDiff } from '../ir/diff';
import type { WorkflowIR } from '../ir/models';
import type { ComposioProvider } from '../connections/composio.provider';
import type { PlatformKeysService } from '../platform/platform-keys.service';
import type { ComposioTriggerProvider } from '../providers/composio-trigger.provider';
import { SdkPollingProvider } from '../providers/sdk-polling.provider';
import { SdkWebhookProvider } from '../providers/sdk-webhook.provider';
import { TriggerCatalogService } from '../triggers/trigger-catalog.service';
import { readTemplates, type LoadedTemplate } from './template-files';
import { templateNeeds } from './template-requirements';

const NO_VARIABLES = { manager: { query: () => Promise.resolve([]) } } as unknown as DataSource;

const SOURCES: Array<[string, string | null]> = [
  ['shipped', dataFile(__dirname, 'templates')],
  ['e2e fixture', join(__dirname, '..', '..', 'test', 'support', 'templates')],
];

// Credentials, account ids and private endpoints a live verification could leave behind.
const LEAK_SHAPES: Array<[string, RegExp]> = [
  // Nobody has an address at example.com, which is kept for examples.
  ['an address', /[\w.+-]+@(?!example\.com\b)[\w-]+\.[a-z]{2,}/i],
  ['an id', /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i],
  ['a key', /\b(?:sk|rk|pk)_(?:live|test)_|\bsk-[A-Za-z0-9]|\bwhsec_|\bgithub_pat_|\bgh[pousr]_[A-Za-z0-9]/],
  [
    'a key',
    /\bxox[abprse]-|\bxapp-|\bAKIA[0-9A-Z]{8}|\bASIA[0-9A-Z]{8}|\bAIza[0-9A-Za-z_-]{10}|\bntn_|\bsecret_[A-Za-z0-9]{10}/,
  ],
  ['a token', /\beyJ[\w-]{8,}\.eyJ[\w-]{8,}|\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9+/=._-]{8,}/],
  ['a private endpoint', /hooks\.slack\.com\/services\/|discord(?:app)?\.com\/api\/webhooks\//],
];

// The catalog facts a real build answers with, Composio left unconfigured: CI holds no key.
function catalogFor(byInstance: boolean): ComposeCatalogService {
  const keys = {
    composioManagedByInstance: () => byInstance,
    composioPartition: () => 'ci',
    scopeFor: (userId: string) => Promise.resolve({ kind: 'user', userId }),
  } as unknown as PlatformKeysService;
  const composio = {
    knownCatalog: () => Promise.resolve(null),
    catalog: () => Promise.resolve([]),
    isConfigured: () => Promise.resolve(false),
  } as unknown as ComposioTriggerProvider;
  const triggers = new TriggerCatalogService(
    new SdkWebhookProvider(),
    new SdkPollingProvider(),
    composio,
    keys,
  );
  const withKey = { isConfigured: () => Promise.resolve(true) } as unknown as ComposioProvider;
  return new ComposeCatalogService(new VectorStore(), triggers, keys, withKey, NO_VARIABLES);
}

function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  return isRecord(value) ? Object.values(value).flatMap(stringsIn) : [];
}

function keysIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysIn);
  return isRecord(value) ? Object.entries(value).flatMap(([key, inner]) => [key, ...keysIn(inner)]) : [];
}

function nodesOf(template: LoadedTemplate): Array<Record<string, unknown>> {
  return (template.workflow.nodes as unknown[]).filter(isRecord);
}

const isBlank = (value: unknown): boolean => value === undefined || value === null || value === '';

// A catalog row's fields: every rail lists them as one flat map of field name to its schema.
function fieldsOf(parameters: unknown): Record<string, unknown> {
  return isRecord(parameters) ? parameters : {};
}

const isTrigger = (node: Record<string, unknown>): boolean =>
  isTriggerNode({
    node_type: node.node_type as string,
    ...(isRecord(node.metadata) ? { metadata: node.metadata } : {}),
  });

describe.each(SOURCES)('%s templates — what every template must be before it is listed', (_source, root) => {
  const { templates, problems } = readTemplates(root);

  it('every template directory reads as a template', () => {
    expect(problems).toEqual([]);
  });

  it.each([false, true])(
    'passes the author gate with no error and no broken reference, warning only of a Composio trigger it could not check (instance account: %s)',
    async (byInstance) => {
      const catalog = catalogFor(byInstance);
      for (const template of templates) {
        const facts = await catalog.authoringFacts(template.workflow, { userId: 'ci', orgId: null });
        const report = validateAuthoredIr(template.workflow, facts);
        const subscribed = templateNeeds(template.workflow).trigger?.kind === 'composio_subscription';
        expect({ slug: template.slug, errors: report.errors, refs: report.ref_warnings }).toEqual({
          slug: template.slug,
          errors: [],
          refs: [],
        });
        const warnings = report.warnings.filter((w) => !(subscribed && w.code === 'trigger_type_unverified'));
        expect({ slug: template.slug, warnings }).toEqual({ slug: template.slug, warnings: [] });
      }
    },
  );

  it('runs only steps the palette offers', () => {
    const offered = catalogFor(false).allowedTypes();
    const unoffered = templates.flatMap((template) =>
      nodesOf(template)
        .filter((node) => !isTrigger(node) && !offered.has(node.node_type as string))
        .map((node) => `${template.slug}/${node.id as string}: ${node.node_type as string}`),
    );
    expect(unoffered).toEqual([]);
  });

  it('carries no account, credential, called workflow, address, id or secret of ours, in anything it serves', () => {
    const leaks = templates.flatMap((template) => {
      const found: string[] = [];
      // The commit is a hex sha by design; everything else in the proof is served as written.
      const { checks, snapshot } = template.verification ?? { checks: [], snapshot: {} };
      const proof = { checks, snapshot };
      const keys = [...keysIn(template.workflow), ...keysIn(proof.snapshot)];
      if (keys.includes('connectionId') || keys.includes('credentials'))
        found.push('an account or credential');
      if (nodesOf(template).some((node) => node.node_type === 'orchestr:call_workflow'))
        found.push('a called workflow');
      for (const text of stringsIn([template.workflow, template.manifest, proof])) {
        for (const [what, shape] of LEAK_SHAPES) if (shape.test(text)) found.push(`${what}: ${text}`);
      }
      return found.map((leak) => `${template.slug}: ${leak}`);
    });
    expect(leaks).toEqual([]);
  });

  it('leaves every field it notes as blocking Save blank, and notes every required field it leaves blank', async () => {
    const catalog = catalogFor(false);
    const scope = { kind: 'user' as const, userId: 'ci' };
    const wrong: string[] = [];
    for (const template of templates) {
      const blocking = new Set(
        template.manifest.setup
          .filter((note) => note.blocks_save)
          .map((note) => `${note.node_id}.${note.field}`),
      );
      for (const node of nodesOf(template)) {
        const params = isRecord(node.parameters) ? node.parameters : {};
        const fields = isTrigger(node)
          ? {}
          : fieldsOf((await catalog.byType(scope, node.node_type as string))?.parameters);
        for (const [field, schema] of Object.entries(fields)) {
          const required = isRecord(schema) && schema.required === true;
          if (required && isBlank(params[field]) && !blocking.has(`${node.id as string}.${field}`)) {
            wrong.push(`${template.slug}/${node.id as string}: ${field} is required and blank, with no note`);
          }
        }
        for (const key of blocking) {
          const [nodeId, field] = key.split('.');
          if (nodeId === node.id && !isBlank(params[field!])) {
            wrong.push(`${template.slug}/${nodeId}: ${field} is noted as a blank but holds a value`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('notes only fields its steps declare, on steps it has', async () => {
    const catalog = catalogFor(false);
    const scope = { kind: 'user' as const, userId: 'ci' };
    const wrong: string[] = [];
    for (const template of templates) {
      for (const note of template.manifest.setup) {
        const node = nodesOf(template).find((candidate) => candidate.id === note.node_id);
        if (!node) {
          wrong.push(`${template.slug}: no step ${note.node_id}`);
          continue;
        }
        const entry = await catalog.byType(scope, node.node_type as string);
        // A Composio subscription's fields come from Composio's live listing, which CI can't read: it declares those it sets.
        const declared = entry
          ? Object.keys(fieldsOf(entry.parameters))
          : Object.keys(isRecord(node.parameters) ? node.parameters : {});
        if (!declared.includes(note.field))
          wrong.push(`${template.slug}/${note.node_id}: no field ${note.field}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('has run with real accounts, which its verification.json records', () => {
    expect(templates.filter((template) => !template.verification).map((template) => template.slug)).toEqual(
      [],
    );
  });

  it('differs from the document it was verified as by node positions at most', () => {
    const drift = templates.flatMap((template) =>
      computeDiff(
        (template.verification?.snapshot ?? template.workflow) as unknown as WorkflowIR,
        template.workflow as unknown as WorkflowIR,
      )
        .entries.filter((entry) => !(entry.operation === 'modify_node' && entry.path === 'position'))
        .map((entry) => `${template.slug}: ${entry.operation} ${entry.path ?? ''}`),
    );
    expect(drift).toEqual([]);
  });

  it('never needs a one-click account and own credentials for the same app', () => {
    const conflicts = templates.flatMap((template) =>
      templateNeeds(template.workflow).conflicts.map((app) => `${template.slug}: ${app}`),
    );
    expect(conflicts).toEqual([]);
  });
});

it('a shipped template leaves its steps so much room that saving it moves none of them', () => {
  const moved = readTemplates(dataFile(__dirname, 'templates')).templates.filter(({ workflow }) =>
    separateOverlappingNodes(structuredClone(workflow) as unknown as WorkflowIR),
  );
  expect(moved.map(({ slug }) => slug)).toEqual([]);
});
