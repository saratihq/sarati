import type { ApiScope } from '../auth/scopes';

/** Either scope opens an MCP session; the tool list is filtered per token beyond this door. */
export const MCP_DOOR_SCOPES = ['workflow:read', 'workflow:invoke'] as const satisfies readonly ApiScope[];
