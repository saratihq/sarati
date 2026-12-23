import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Options } from '@anthropic-ai/claude-agent-sdk';
import ConnectionParameters from 'pg/lib/connection-parameters';

/** The directory the composer's Agent SDK keeps its state and transcripts in. */
export const SDK_HOME = Symbol('SDK_HOME');

/** The file in an SDK home naming the agent install and process it belongs to, rewritten at every sweep while that agent runs. */
export const INSTALL_MARKER = 'install';

/** Where this agent's code is installed. */
export const AGENT_INSTALL = realpathSync(join(__dirname, '..', '..'));

/** Every SDK home under a user's home, never their `~/.claude`: that holds their own Claude Code history. */
export const sdkHomesIn = (userHome: string): string => join(userHome, '.sarati', 'composer');

/** The database whose threads hold an SDK home's transcripts: all pg routes a connection by, without the password; `memory` with none. */
export function threadStoreOf(databaseUrl: string | null): string {
  if (!databaseUrl) return 'memory';
  const { user, host, port, database, options } = new ConnectionParameters(databaseUrl);
  return `${user}@${host}:${port}/${database}?options=${options ?? ''}`;
}

/** The SDK home of one install and thread store under a user's home, so a sweep judges only transcripts its own database can hold. */
export const sdkHomeIn = (userHome: string, store: string, install = AGENT_INSTALL): string =>
  join(sdkHomesIn(userHome), createHash('sha256').update(`${install}\0${store}`).digest('hex').slice(0, 16));

/** This install's SDK home for `databaseUrl`, under the home of the user the agent runs as. */
export const defaultSdkHome = (databaseUrl: string | null): string =>
  sdkHomeIn(homedir(), threadStoreOf(databaseUrl));

/** What an agent writes into its SDK home's marker: its install, and its process while it runs. */
export const installMarker = (pid = process.pid, install = AGENT_INSTALL): string =>
  JSON.stringify({ install, pid });

/** Where the SDK writes each session's transcript, one folder per working directory. */
export const transcriptsIn = (sdkHome: string): string => join(sdkHome, 'projects');

/** Keeps the composer's SDK subprocess to its own home, working directory included: no user, project or local settings or CLAUDE.md (a machine's managed Claude Code policy still applies), and an env holding none of the agent's secrets. */
export const isolatedSdk = (
  sdkHome: string,
  anthropicApiKey: string,
): Pick<Options, 'cwd' | 'settingSources' | 'env'> => ({
  cwd: sdkHome,
  settingSources: [],
  env: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    CLAUDE_CONFIG_DIR: sdkHome,
    TMPDIR: process.env.TMPDIR,
    ANTHROPIC_API_KEY: anthropicApiKey,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL || undefined,
    MCP_TIMEOUT: '30000',
    // Covers the ask_user pause: the in-process tool call blocks for up to QUESTION_TIMEOUT_MS.
    MCP_TOOL_TIMEOUT: '360000',
    // The SDK's own usage and error reporting, which the docs promise a self-host never sends.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  },
});
