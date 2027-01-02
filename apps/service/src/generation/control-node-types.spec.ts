import { compileWorkflowIrDag } from '../compiler/compile-ir-dag';
import { sdkCatalogEntries } from '../providers/sdk-actions.registry';

import { CONTROL_NODE_SCHEMAS } from './control-node-types';

interface ModelField {
  options: { label: string; value: unknown }[];
}

/** The model field of a catalogue row. */
const modelField = (rows: readonly object[], type: string): ModelField =>
  (rows as readonly { type: string; parameters: { model: ModelField } }[]).find((row) => row.type === type)!
    .parameters.model;

describe('the models an AI Agent is offered', () => {
  const agent = modelField(CONTROL_NODE_SCHEMAS, 'orchestr:agent');
  const textSteps = ['claude', 'openai', 'gemini', 'mistral'].map((provider) => ({
    provider,
    model: modelField(sdkCatalogEntries(), `${provider}.generate_text`),
  }));

  it("are the text steps' own, by the same labels", () => {
    expect(agent.options.map(({ label, value }) => ({ label, value }))).toEqual(
      textSteps.flatMap(({ provider, model }) =>
        model.options.map(({ label, value }) => ({ label, value: { provider, model: value } })),
      ),
    );
  });

  it('say which one takes over from an OpenAI model that is about to be turned off, and when', () => {
    expect(agent.options).toContainEqual({
      label: 'gpt-4o (gpt-6-luna from January 14, 2027)',
      value: { provider: 'openai', model: 'gpt-4o' },
      group: 'OpenAI',
    });
  });

  it('are each a model the compiler takes', () => {
    for (const { value } of agent.options) {
      const node = {
        ...{ id: 'agent', name: 'agent', node_type: 'orchestr:agent', type_version: 1 },
        ...{ parameters: { model: value }, position: { x: 0, y: 0 }, metadata: {} },
      };
      const plan = compileWorkflowIrDag({
        ...{ version: '1', name: 'models', description: '', nodes: [node], edges: [] },
        ...{ settings: { execution_order: 'v1', extra: {} }, metadata: { engine: 'orchestr' } },
      });
      expect(plan.nodes).toMatchObject([{ kind: 'agent', model: value }]);
    }
  });
});
