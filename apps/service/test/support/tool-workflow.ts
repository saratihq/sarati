/** A workflow an agent may call as the tool `toolName`, answering with what it was sent. */
export const toolDoc = (toolName: string): Record<string, unknown> => ({
  version: '1.0',
  name: toolName,
  description: '',
  nodes: [
    {
      id: 'trigger',
      name: 'Callable',
      node_type: 'orchestr:tool_trigger',
      type_version: 1,
      parameters: {
        tool_name: toolName,
        description: 'Answers with what it was sent.',
        inputs: [{ name: 'who', type: 'string', description: 'Who it is for', required: true }],
      },
      position: { x: 0, y: 0 },
      metadata: {},
    },
  ],
  edges: [],
  settings: { execution_order: 'v1', extra: {} },
  metadata: {},
});
