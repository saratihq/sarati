import { DEFAULT_CODE_LANGUAGE } from '../runtime/run-plan';

/** What the example converts to as it goes live. */
export const EXAMPLE_LIVE = 'USD,GBP';

/** What its waiting change makes that. */
export const EXAMPLE_CHANGED = 'USD,GBP,CHF';

/** The branch the example's change waits on. */
export const EXAMPLE_BRANCH = 'add-swiss-francs';

/** What the example's change is called, in its version and its review. */
export const EXAMPLE_CHANGE = 'Add Swiss francs';

/** The change and its review carry the person's name, so the review says who really made them. */
export const EXAMPLE_REVIEW_DESCRIPTION = 'Sarati made this change for the example.';

const CONVERT = `const saved = { USD: 1.0707, GBP: 0.83743, CHF: 0.9277 };
const { amount, currency, show_in } = steps.invoice;

const converted = show_in.split(",").map((to) =>
  saved[to] ? \`\${(amount * saved[to]).toFixed(2)} \${to}\` : \`\${to}: no saved rate\`,
);

return {
  result: [\`\${amount} \${currency}\`, ...converted],
  rates: "Saved rates, 2026-12-21",
};`;

const step = (id: string, name: string, node_type: string, x: number, parameters = {}): object => ({
  id,
  name,
  node_type,
  type_version: 1,
  parameters,
  position: { x, y: 0 },
  metadata: {},
});

const edge = (source: string, target: string): object => ({
  id: `e-${source}-${target}`,
  source_node_id: source,
  source_port: 0,
  target_node_id: target,
  target_port: 0,
  port_type: 'main',
});

/** The example's document, new each time, converting the invoice to `showIn`; it needs no account, no key and no network. */
export function exampleDocument(showIn: string): Record<string, unknown> {
  return {
    version: '1',
    name: 'Example: invoice in other currencies',
    description: '',
    nodes: [
      step('trigger', 'Trigger', 'orchestr:trigger', 0),
      step('invoice', 'Invoice', 'data_mapper.advanced_mapping', 340, {
        mapping: { amount: 1000, currency: 'EUR', show_in: showIn },
      }),
      step('convert', 'Convert the amount', 'orchestr:code', 680, {
        language: DEFAULT_CODE_LANGUAGE,
        code: CONVERT,
      }),
    ],
    edges: [edge('trigger', 'invoice'), edge('invoice', 'convert')],
    settings: { execution_order: 'v1', extra: {} },
    metadata: { engine: 'orchestr' },
  };
}
