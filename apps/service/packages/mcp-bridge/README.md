# sarati-mcp

stdio bridge to a [Sarati](https://github.com/saratihq/sarati) instance's MCP endpoint. It
forwards JSON-RPC frames and injects your API key as a bearer token — no tool definitions, no
business logic, so it can never drift from the server it talks to.

Use it with any MCP client that speaks stdio. Clients that speak Streamable HTTP can point at
`https://your-instance/mcp` directly, with the API key in an `Authorization: Bearer ork_…` header,
and skip this package.

## Configure

```json
{
  "mcpServers": {
    "sarati": {
      "command": "npx",
      "args": ["-y", "sarati-mcp"],
      "env": {
        "SARATI_BASE_URL": "http://localhost:8080",
        "SARATI_API_KEY": "ork_…"
      }
    }
  }
}
```

`SARATI_BASE_URL` is the address you open Sarati at — `http://localhost:8080` for a local install, the
same port as the web app, never the service's own. It may include the `/mcp` path or omit it. Both
variables are required.

## The key decides what the agent can do

Issue the key with only the scopes the agent needs — the tool list it sees is filtered by them, and
the server refuses anything beyond them whether or not a tool was listed:

| Scope | What it unlocks |
| --- | --- |
| `workflow:read` | Reading workflows, versions, diffs and runs. It or `workflow:invoke` opens a session. |
| `connection:read` | Listing which connections exist (ids and status only — never credentials). |
| `workflow:write` | Editing, committing to a branch, opening a review. |
| `run:dry` | Testing a workflow as a dry run, which changes nothing outside. |
| `run:execute` | Letting that test fire for real instead. |
| `workflow:invoke` | Calling a workflow published as a tool. A key holding only this sees only those tools. |

Those six are every scope the tools ask for. No tool deploys, promotes, merges, changes a connection
or administers an organization — so a key carrying broader scopes still cannot reach those operations
here. An agent's terminal move is opening a review for a human.

## License

MIT — see [LICENSE](LICENSE). This package is deliberately carved out of the repository's
Sustainable Use License so it can be embedded in any MCP client; it is a transport shim that ships
no platform code.
