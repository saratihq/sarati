import { Client as McpClient, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

export interface ToolAnswer {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content: { type: string; text: string }[];
}

/** Runs `act` with a real MCP client signed in to the service at `baseUrl` with the key or access token `bearer`. */
export async function withKey<T>(
  baseUrl: string,
  bearer: string,
  act: (client: McpClient) => Promise<T>,
): Promise<T> {
  const client = new McpClient({ name: 'sarati-e2e', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
    }),
  );
  try {
    return await act(client);
  } finally {
    await client.close();
  }
}

/** What the tool `name` answers the holder of `bearer`. */
export const callWithKey = (
  baseUrl: string,
  bearer: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolAnswer> =>
  withKey(
    baseUrl,
    bearer,
    async (client) => (await client.callTool({ name, arguments: args })) as ToolAnswer,
  );
