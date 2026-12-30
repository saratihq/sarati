import type { DataSource } from 'typeorm';

import { mapNode } from '../compiler/compile-ir';
import { CONTROL_NODE_SCHEMAS } from '../generation/control-node-types';
import type { VectorStore } from '../generation/vector-store';
import type { IRNode } from '../ir/models';
import type { ComposioProvider } from '../connections/composio.provider';
import type { PlatformKeysService } from '../platform/platform-keys.service';
import type { RunNode } from '../runtime/run-plan';
import type { TriggerCatalogService } from '../triggers/trigger-catalog.service';

import { ComposeCatalogService } from './compose-catalog.service';

/** Any scope will do here — the tests are about behaviour, not about whose key it is. */
const SCOPE = { kind: 'user', userId: '11111111-1111-1111-1111-111111111111' } as const;

/**
 * Drift guard: the palette (`CONTROL_NODE_SCHEMAS`, served verbatim) and the composer
 * (`ComposeCatalogService.byType`) must expose IDENTICAL control-node schema data. The parameter
 * SCHEMA is single-sourced; only the node `description` is a per-consumer projection, so it is
 * intentionally excluded from the comparison.
 */

// The 9 control constructs both surfaces share (the composer additionally emits a
// presentational `orchestr:trigger` head node the palette has no catalog row for).
const SHARED_CONTROL_TYPES = [
  'orchestr:if',
  'orchestr:switch',
  'orchestr:respond',
  'orchestr:wait_for_duration',
  'orchestr:wait_for_event',
  'orchestr:code',
  'orchestr:loop',
  'orchestr:agent',
  'orchestr:call_workflow',
] as const;

/** The schema-bearing fields — everything except the per-consumer node `description`. */
function schemaOf(entry: {
  name?: unknown;
  type?: unknown;
  category?: unknown;
  auth?: unknown;
  parameters?: unknown;
}): Record<string, unknown> {
  return {
    name: entry.name,
    type: entry.type,
    category: entry.category,
    auth: entry.auth,
    parameters: entry.parameters,
  };
}

// byType resolves control types from CONTROL_TYPES before touching either catalog.
const stubVectorStore = {
  entries: () => [],
  search: () => [],
} as unknown as VectorStore;
const stubTriggerCatalog = { list: () => Promise.resolve([]) } as unknown as TriggerCatalogService;

describe('control-node schema parity — palette (node-types controller) vs composer (compose-catalog)', () => {
  const catalog = new ComposeCatalogService(
    stubVectorStore,
    stubTriggerCatalog,
    {} as PlatformKeysService,
    {} as ComposioProvider,
    {} as DataSource,
  );

  it('the palette serves exactly the 9 shared control constructs', () => {
    expect([...CONTROL_NODE_SCHEMAS].map((s) => s.type).sort()).toEqual([...SHARED_CONTROL_TYPES].sort());
  });

  it.each(SHARED_CONTROL_TYPES)('%s exposes identical schema data on both surfaces', async (type) => {
    const palette = CONTROL_NODE_SCHEMAS.find((s) => s.type === type);
    const composer = await catalog.byType(SCOPE, type);
    expect(palette).toBeDefined();
    expect(composer).not.toBeNull();
    // Deep-equal the parameter schema (and name/type/category/auth) — the node
    // description legitimately differs per audience and is excluded.
    expect(schemaOf(composer ?? {})).toEqual(schemaOf(palette ?? {}));
  });

  it.each(SHARED_CONTROL_TYPES)(
    '%s speaks to people in the editor and to agents in words of their own',
    async (type) => {
      const palette = CONTROL_NODE_SCHEMAS.find((s) => s.type === type)?.description ?? '';
      const composer = await catalog.byType(SCOPE, type);
      expect(composer?.description).not.toBe(palette);
      expect(palette.split(/(?<=\.) /)).toHaveLength(2);
      expect(palette).not.toMatch(
        /[{}<>_|`]|\b(node|port|output|handle|payload|parameters?|topic|sub-flow)\b/i,
      );
    },
  );

  it('marks what a wait is saved with, which no step can fill', () => {
    const literal = (type: string): string[] =>
      Object.entries(CONTROL_NODE_SCHEMAS.find((s) => s.type === type)?.parameters ?? {})
        .filter(([, param]) => param.literal)
        .map(([name]) => name);
    const filled = (type: string, parameters: Record<string, unknown>): RunNode =>
      mapNode({ id: 'wait', name: 'Wait', node_type: type, parameters } as unknown as IRNode, () => 5);

    expect(literal('orchestr:wait_for_duration')).toEqual(['amount', 'unit']);
    expect(() => filled('orchestr:wait_for_duration', { amount: '{{a.n}}', unit: 'days' })).toThrow(
      '"amount"',
    );
    expect(literal('orchestr:wait_for_event')).toEqual(['topic', 'timeout_ms']);
    expect(filled('orchestr:wait_for_event', { topic: '{{a.id}}', timeout_ms: 7 })).toMatchObject({
      topic: '{{a.id}}',
      timeoutMs: 7,
    });
  });

  it('offers for a wait exactly the units a wait is saved with', () => {
    const unit = CONTROL_NODE_SCHEMAS.find((s) => s.type === 'orchestr:wait_for_duration')?.parameters.unit;
    const wait = (value: unknown): RunNode =>
      mapNode(
        {
          id: 'wait',
          name: 'Wait',
          node_type: 'orchestr:wait_for_duration',
          parameters: { amount: 1, unit: value },
        } as unknown as IRNode,
        (v) => v,
      );
    const offered = unit?.options?.map((o) => o.value) ?? [];
    expect(offered.map((value) => wait(value))).toEqual(
      [60_000, 3_600_000, 86_400_000].map((ms) => ({ kind: 'delay', id: 'wait', ms })),
    );
    expect(() => wait('weeks')).toThrow(`needs a "unit" of ${offered.join(', ')}`);
  });

  it('the two waits still tell agents what only their own words say', async () => {
    const wait = await catalog.byType(SCOPE, 'orchestr:wait_for_duration');
    expect(wait?.description).toContain('not cut short by the maximum run duration');
    const event = await catalog.byType(SCOPE, 'orchestr:wait_for_event');
    expect(event?.description).toContain('until an event arrives on the topic');
  });

  it('the agent carries an OPTIONAL connectionId on both surfaces', async () => {
    const agent = await catalog.byType(SCOPE, 'orchestr:agent');
    const params = agent?.parameters as Record<string, { type: string; required: boolean }>;
    expect(params.connectionId).toBeDefined();
    expect(params.connectionId?.type).toBe('string');
    expect(params.connectionId?.required).toBe(false);
  });

  it("the agent's copy says a promoted run always runs as its environment's account, and a person's pick pins only a Default run", async () => {
    const composer = await catalog.byType(SCOPE, 'orchestr:agent');
    const param = (composer?.parameters as Record<string, { description: string }>).connectionId?.description;
    for (const copy of [composer?.description, param]) {
      expect(copy).toContain("the runner's only active account for the provider");
      expect(copy).toMatch(/a promoted run always runs as that environment's account/i);
      expect(copy).toContain('only to pin a Default run to an account the person picked');
      expect(copy).not.toContain('pin an account');
      expect(copy).not.toMatch(/Default\/test run|No connection is needed/);
    }
  });

  it("the IF op seeds a default of 'eq' on both surfaces", async () => {
    const ifNode = await catalog.byType(SCOPE, 'orchestr:if');
    const params = ifNode?.parameters as Record<string, { defaultValue?: unknown }>;
    expect(params.op?.defaultValue).toBe('eq');
  });

  it('the composer-only trigger head exists on the composer surface but not the palette', async () => {
    expect(await catalog.byType(SCOPE, 'orchestr:trigger')).not.toBeNull();
    expect(CONTROL_NODE_SCHEMAS.find((s) => s.type === 'orchestr:trigger')).toBeUndefined();
  });
});
