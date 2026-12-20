/** Plain-language wording for the scopes the server grants; an unlabelled one shows its raw name. */
export const SCOPE_LABELS: Record<string, string> = {
  "workflow:read": "Read workflows",
  "workflow:write": "Create and edit workflows",
  "workflow:deploy": "Publish, promote and merge",
  "run:dry": "Dry runs — reads run for real",
  "run:execute": "Run for real",
  "workflow:invoke": "Call published workflows",
  "connection:read": "See connected accounts",
  "connection:write": "Manage connected accounts",
  "org:manage": "Manage your provider keys (Composio, Anthropic)",
};

/** A scope as Settings names it. */
export const scopeLabel = (scope: string): string => SCOPE_LABELS[scope] ?? scope;
