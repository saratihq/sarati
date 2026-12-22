import {
  Client as McpClient,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from '@modelcontextprotocol/client';

/** An MCP client's side of agent sign-in, held in memory: what a real agent keeps on disk between runs. */
export class TestAgent implements OAuthClientProvider {
  /** Where the SDK last sent the person to approve it. */
  authorizationUrl: URL | undefined;
  private information: StoredOAuthClientInformation | undefined;
  private held: StoredOAuthTokens | undefined;
  private verifier = '';
  private discovered: OAuthDiscoveryState | undefined;

  constructor(
    readonly redirectUrl: string,
    readonly name = 'E2E agent',
    readonly clientMetadataUrl?: string,
  ) {}

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: this.name,
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  state(): string {
    return 'e2e-state';
  }

  clientInformation(): StoredOAuthClientInformation | undefined {
    return this.information;
  }

  saveClientInformation(information: StoredOAuthClientInformation): void {
    this.information = information;
  }

  tokens(): StoredOAuthTokens | undefined {
    return this.held;
  }

  saveTokens(tokens: StoredOAuthTokens): void {
    this.held = tokens;
  }

  redirectToAuthorization(url: URL): void {
    this.authorizationUrl = url;
  }

  saveCodeVerifier(verifier: string): void {
    this.verifier = verifier;
  }

  codeVerifier(): string {
    return this.verifier;
  }

  saveDiscoveryState(state: OAuthDiscoveryState): void {
    this.discovered = state;
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.discovered;
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    if (scope === 'all' || scope === 'tokens') this.held = undefined;
    if (scope === 'all' || scope === 'client') this.information = undefined;
    if (scope === 'all' || scope === 'verifier') this.verifier = '';
    if (scope === 'all' || scope === 'discovery') this.discovered = undefined;
  }
}

/** A transport to `mcpUrl` that signs in as `agent`. */
export const agentTransport = (mcpUrl: string, agent: TestAgent): StreamableHTTPClientTransport =>
  new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: agent });

/** Connects as `agent` with no token yet: the SDK discovers, registers and sends the person to approve. */
export async function startSignIn(mcpUrl: string, agent: TestAgent): Promise<StreamableHTTPClientTransport> {
  const transport = agentTransport(mcpUrl, agent);
  const client = new McpClient({ name: 'agent-sign-in-e2e', version: '1.0.0' });
  await client.connect(transport).then(
    () => {
      throw new Error('the MCP endpoint answered an agent that had not signed in');
    },
    (err: unknown) => {
      if (!(err instanceof UnauthorizedError)) throw err;
    },
  );
  if (!agent.authorizationUrl) throw new Error('the SDK never sent the person to approve the agent');
  return transport;
}

/** The names of the tools `agent` is offered, or the refusal it meets. */
export async function toolsOf(mcpUrl: string, agent: TestAgent): Promise<string[]> {
  const client = new McpClient({ name: 'agent-sign-in-e2e', version: '1.0.0' });
  await client.connect(agentTransport(mcpUrl, agent));
  try {
    return (await client.listTools()).tools.map((t) => t.name).sort();
  } finally {
    await client.close();
  }
}

/** What the tool `name` answers `agent` with. */
export async function callAs(
  mcpUrl: string,
  agent: TestAgent,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError?: boolean; structuredContent?: Record<string, unknown> }> {
  const client = new McpClient({ name: 'agent-sign-in-e2e', version: '1.0.0' });
  await client.connect(agentTransport(mcpUrl, agent));
  try {
    return (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
    };
  } finally {
    await client.close();
  }
}
