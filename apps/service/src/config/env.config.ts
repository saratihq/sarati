import { BlockList, isIP } from 'node:net';

import { Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsString, Max, Min, validateSync } from 'class-validator';

import {
  RUN_LIMIT_MAX,
  RUN_LIMITS,
  type RunLimitMetric,
  UNFINISHED_RUNS_MAX_BYTES,
} from '../entitlements/run-limits';
import { asciiDomain, parseRecipient } from '../mail/recipient';
import { DEFAULT_STEP_OUTPUT_MAX_BYTES } from '../runtime/step-output-cap';
import { DEFAULT_DATABASE_URL } from './default-database-url';
import {
  GITHUB_API_URL,
  GITHUB_ISSUER,
  GOOGLE_ISSUER,
  isGoogleIssuer,
  type SignInProviderConfig,
} from './sign-in-providers';

const INSECURE_SECRET_KEY = 'change-me-in-production';

const DEFAULT_MONTHLY_ACTIONS_PER_PERSON = 500;
const DEFAULT_RUN_HISTORY_MAX_AGE_HOURS = 336;
const MAX_RUN_HISTORY_AGE_HOURS = 876_000;
const MAX_INT4 = 2_147_483_647;

/** Where the client runs in development — the one default behind CORS, azp and the OAuth redirect. */
export const DEFAULT_CLIENT_ORIGIN = 'http://localhost:3100';

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

/** Whether a URL's hostname reaches only this machine: localhost, 127.0.0.0/8 or ::1. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const family = isIP(host);
  if (family === 0) return host === 'localhost';
  return LOOPBACK.check(host, family === 4 ? 'ipv4' : 'ipv6');
}

/** True when DATABASE_URL targets a local host; an unparseable DSN counts as local. */
function isLocalDatabaseHost(databaseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(databaseUrl).hostname;
  } catch {
    return true; // can't parse a host → don't block boot on it
  }
  return host === '' || isLoopbackHost(host);
}

function httpUrl(value: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  return ['http:', 'https:'].includes(parsed.protocol) && parsed.hostname ? parsed : null;
}

/** Parse CORS_ORIGINS; each origin must be an http(s) URL with a hostname, else throws at startup. */
export function parseCorsOrigins(raw: string): string[] {
  const origins: string[] = [];
  for (const part of raw.split(',')) {
    const origin = part.trim();
    if (!origin) continue;
    if (!httpUrl(origin)) {
      throw new Error(
        `Invalid CORS origin ${JSON.stringify(origin)} in CORS_ORIGINS — ` +
          'each origin must be an http(s) URL like https://app.example.com',
      );
    }
    origins.push(origin);
  }
  return origins;
}

/** Parse a provider API base URL: http(s), a hostname, no username, password, query or fragment; trailing slashes dropped, else throws at startup, naming the variable and never its value. */
export function parseApiBaseUrl(name: string, raw: string): string {
  const value = raw.trim();
  const parsed = httpUrl(value);
  if (!parsed) {
    throw new Error(
      `Invalid ${name} — it must be an http(s) URL with a hostname, like https://api.example.com`,
    );
  }
  // A username or password here is never sent, and fetch's refusal of one repeats the URL, so neither is echoed.
  if (parsed.username || parsed.password) {
    throw new Error(`${name} (${parsed.origin}${parsed.pathname}) must not carry a username or password`);
  }
  // Requests append their path, so even a bare `?` or `#` swallows it; the value may hold a key, so it is not echoed.
  if (/[?#]/.test(value)) {
    throw new Error(`${name} (${parsed.origin}${parsed.pathname}) must not carry a query string or fragment`);
  }
  return value.replace(/\/+$/, '');
}

function parseSignInLink(name: string, raw: string | undefined): string {
  const value = raw?.trim() ?? '';
  if (!value) return '';
  const parsed = httpUrl(value);
  if (!parsed) {
    throw new Error(
      `Invalid ${name} ${JSON.stringify(value)} — it must be an https URL, like https://example.com/terms`,
    );
  }
  const shown = `${parsed.origin}${parsed.pathname}`;
  if (parsed.username || parsed.password) {
    throw new Error(`${name} (${shown}) must not carry a username or password`);
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new Error(`${name} (${shown}) must be https — plain http only reaches this machine`);
  }
  return parsed.href;
}

function assertSecretStaysOffPlaintext(name: string, url: string): void {
  const { protocol, hostname } = new URL(url);
  if (protocol === 'http:' && !isLoopbackHost(hostname)) {
    throw new Error(
      `${name} must be https in production — every request to it carries an API secret; plain http only reaches this machine.`,
    );
  }
}

export class EnvConfig {
  @IsIn(['development', 'production'])
  environment: 'development' | 'production' = 'development';

  @IsInt()
  @Min(1)
  port = 8001;

  @IsString()
  databaseUrl = DEFAULT_DATABASE_URL;

  @IsString()
  corsOrigins = DEFAULT_CLIENT_ORIGIN;

  @IsString()
  secretKey = INSECURE_SECRET_KEY;

  @IsString()
  fernetKey = '';

  /** Proxy hops in front of the service whose X-Forwarded-For entry is trusted; 0 = the socket peer is the client. */
  @IsInt()
  @Min(0)
  trustProxyHops = 0;

  /** The interface to listen on; empty = every interface. */
  @IsString()
  listenHost = '';

  @IsInt()
  @Min(1)
  maxRequestBodyBytes = 2_097_152;

  @IsBoolean()
  pgBossEnabled = true;

  /** Launch the DBOS durable-execution runtime at boot; needs its own Postgres system DB. */
  @IsBoolean()
  dbosEnabled = false;

  /** DBOS system database URL; empty → databaseUrl with the db name suffixed `_dbos`. */
  @IsString()
  dbosSystemDatabaseUrl = '';

  /** DBOS app version — recovery only resumes runs recorded under the SAME version, so hold it
   *  stable across deploys or a deploy orphans in-flight runs. Empty → `DBOS_APP_VERSION_DEFAULT`. */
  @IsString()
  dbosAppVersion = '';

  /** DBOS executor id — recovery is scoped per executor, so each replica needs a distinct stable id.
   *  Empty → DBOS's `'local'`. */
  @IsString()
  dbosExecutorId = '';

  /** Runtime trigger poll cadence in seconds (0 disables; 1-min pg-boss floor). */
  @IsInt()
  @Min(0)
  triggerPollIntervalSeconds = 60;

  /** Max seconds a run may stay in flight since it started or last resumed from a wait before the reaper errors it. 0 disables the reaper. */
  @IsInt()
  @Min(0)
  runMaxDurationSeconds = 3600;

  /** Hours a finished run is kept from when it finished, its steps and its durable record with it; 0 keeps every run. */
  @IsInt()
  @Min(0)
  @Max(MAX_RUN_HISTORY_AGE_HOURS)
  runHistoryMaxAgeHours = DEFAULT_RUN_HISTORY_MAX_AGE_HOURS;

  /** The most one step may return, as the JSON it is stored as; 0 is no cap. */
  @IsInt()
  @Min(0)
  stepOutputMaxBytes = DEFAULT_STEP_OUTPUT_MAX_BYTES;

  /** This service's public base URL — webhook endpoint URLs are minted from it. Empty → localhost. */
  @IsString()
  publicBaseUrl = '';

  // ── Auth ──
  /**
   * Email + password sign-in. Defaults ON so a self-hoster can reach their own instance,
   * and OFF where OIDC sign-in is configured so that door gains no second one beside it.
   */
  @IsBoolean()
  localAuthEnabled = true;

  // ── Single sign-on through your own OpenID Connect provider: all three together turn it on. ──
  /** The provider's issuer, exactly as its tokens carry it — a trailing slash is part of it. */
  @IsString()
  oidcIssuer = '';

  @IsString()
  oidcClientId = '';

  @IsString()
  oidcClientSecret = '';

  /** Comma-separated email domains every single sign-on must come from, returning accounts included; empty admits any. */
  @IsString()
  oidcAllowedDomains = '';

  /** Strangers may make an account through every public door that can prove their address; the `OIDC_*` door keeps OIDC_ALLOWED_DOMAINS. */
  @IsBoolean()
  openSignup = false;

  /** The terms of use the sign-in screen links to; empty links none. */
  @IsString()
  termsUrl = '';

  /** The privacy policy the sign-in screen links to; empty links none. */
  @IsString()
  privacyPolicyUrl = '';

  /** Dev/test only: bypass auth with a fixed test user. */
  @IsBoolean()
  mockAuth = false;

  // ── Composio managed connections: a key per person or workspace in Settings, unless this instance provides one. ──
  /** Composio API base URL — overridable so tests can point at a stub. */
  @IsString()
  composioBaseUrl = 'https://backend.composio.dev';

  /** The one Composio key every person's managed connections use; empty = each person or workspace sets their own in Settings. */
  @IsString()
  instanceComposioApiKey = '';

  /** The webhook secret of the project `instanceComposioApiKey` opens; set exactly when it is. */
  @IsString()
  instanceComposioWebhookSecret = '';

  /** App actions each person may run through the instance's Composio key per UTC calendar month; 0 runs none. */
  @IsInt()
  @Min(0)
  instanceComposioMonthlyActionsPerPerson = DEFAULT_MONTHLY_ACTIONS_PER_PERSON;

  /** Open-core edition flag: gates ee-only wiring, never core logic. */
  @IsIn(['oss', 'cloud'])
  edition: 'oss' | 'cloud' = 'oss';

  @IsString()
  frontendUrl = DEFAULT_CLIENT_ORIGIN;

  // Configurable so the e2e suite can raise the global bucket while testing per-route limits.
  @IsInt()
  @Min(1)
  throttleLimit = 60;

  @IsInt()
  @Min(1)
  throttleTtlMs = 60_000;

  /** FAILURE_EMAILS_PER_DAY: the most emails about failed workflows this instance sends in any 24 hours; 0 sends none and counts nothing. */
  @IsInt()
  @Min(0)
  failureEmailsPerDay = 20;

  /** Requests a minute each person, key or connected agent may send `/mcp`, a person's keys and agents together twice it; 0 is no limit. */
  @IsInt()
  @Min(0)
  mcpCallsPerMinute = 240;

  // Materialized (not getters) so they survive @nestjs/config's plain merge.
  corsOriginList!: readonly string[];

  /** The outside providers sign-in goes through, in the order the sign-in screen shows them: `OIDC_*`, `AUTH_GOOGLE_*`, `AUTH_GITHUB_*`. */
  signInProviders!: readonly SignInProviderConfig[];

  /** OIDC_ALLOWED_DOMAINS, lowercased; empty admits any domain. */
  oidcAllowedDomainList!: readonly string[];

  /** Each run-budget metric's number from its operator variable, else its default; 0 is none. */
  runLimits!: Readonly<Record<RunLimitMetric, number>>;

  /** UNFINISHED_RUNS_MAX_BYTES: the most memory the unfinished runs may hold together, 0 for no limit; null takes its default from the heap. */
  unfinishedRunsMaxBytes!: number | null;

  /** How this instance sends mail: SMTP_* or RESEND_API_KEY with EMAIL_FROM, else none. */
  mailTransport!: MailTransportConfig;

  /** The public doors OPEN_SIGNUP opens to strangers: email and password where the instance sends mail, Google and GitHub where configured; empty while it is off. */
  openSignupDoors!: readonly OpenDoor[];

  /** SIGNUP_ALLOWED_DOMAINS in ASCII; empty admits a stranger at any domain. */
  signupAllowedDomainList!: readonly string[];

  /** The bot check on the public doors, from TURNSTILE_*; null when unset. */
  turnstile!: TurnstileConfig | null;

  /** Have I Been Pwned's range API, asked where OPEN_SIGNUP is on; null elsewhere. */
  pwnedPasswordsUrl!: string | null;
}

/** A public door a stranger may make an account through. */
export type OpenDoor = 'password' | 'google' | 'github';

/** Cloudflare Turnstile: the site key the sign-in screen renders its widget with, the secret siteverify takes, and where siteverify is. */
export interface TurnstileConfig {
  siteKey: string;
  secretKey: string;
  verifyUrl: string;
  /** Whether both keys are Cloudflare's test keys, whose answers name example.com and no action. */
  testKeys: boolean;
}

/** The ONE env-var truthiness rule — `1/true/yes/on` (case-insensitive); blank/unset takes the fallback. */
export function asBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function asInt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new Error(`${name} must be a whole number, got ${JSON.stringify(value)}`);
  return n;
}

/** Warn at boot when a variable the service no longer reads is still set, since it silently does nothing. */
export function warnRetiredEnv(raw: Record<string, string | undefined>): void {
  const logger = new Logger('EnvConfig');
  if (raw.COMPOSIO_FALLBACK_APPS?.trim()) {
    logger.warn('COMPOSIO_FALLBACK_APPS is no longer supported and has no effect. Remove it from .env.');
  }
  for (const name of ['OIDC_JWKS_URL', 'OIDC_AUDIENCE']) {
    if (raw[name]?.trim()) {
      logger.warn(
        `${name} is no longer read — single sign-on finds the provider's keys through its discovery document. Remove it from .env.`,
      );
    }
  }
  if (raw.OIDC_ISSUER?.trim() && !raw.OIDC_CLIENT_ID?.trim() && !raw.OIDC_CLIENT_SECRET?.trim()) {
    logger.warn(
      'OIDC_ISSUER alone no longer does anything — add OIDC_CLIENT_ID and OIDC_CLIENT_SECRET for browser sign-in. An identity-provider token is not accepted as an API bearer; use an API key.',
    );
  }
  warnRetiredClerk(raw, logger);
}

const RETIRED_CLERK = ['CLERK_ISSUER', 'CLERK_SECRET_KEY', 'CLERK_API_URL', 'CLERK_AUTHORIZED_PARTIES'];

function warnRetiredClerk(raw: Record<string, string | undefined>, logger: Logger): void {
  const set = RETIRED_CLERK.filter((name) => raw[name]?.trim());
  if (set.length === 0) return;
  const them = set.length === 1 ? 'it' : 'them';
  logger.warn(
    `${set.join(', ')} ${set.length === 1 ? 'is' : 'are'} no longer read — Clerk is removed, and Sarati signs people in itself. Remove ${them} from .env.`,
  );
  const passwordsByDefault = (raw.LOCAL_AUTH_ENABLED ?? '') === '' && !oidcTrioSet(raw);
  if (raw.CLERK_ISSUER?.trim() && passwordsByDefault) {
    logger.warn(
      `Email and password sign-in is now on: Clerk no longer turns it off, and LOCAL_AUTH_ENABLED is unset.${asBool(raw.OPEN_SIGNUP, false) ? '' : ' Sign-up is invite-only once this instance has an account.'}`,
    );
  }
}

function runLimitsOf(raw: Record<string, string | undefined>): Readonly<Record<RunLimitMetric, number>> {
  const limits = {} as Record<RunLimitMetric, number>;
  for (const [metric, { env, default: fallback }] of Object.entries(RUN_LIMITS) as Array<
    [RunLimitMetric, (typeof RUN_LIMITS)[RunLimitMetric]]
  >) {
    const value = asInt(env, raw[env]?.trim(), fallback);
    if (value < 0 || value > RUN_LIMIT_MAX) {
      throw new Error(`${env} must be 0 (no limit) or a whole number up to ${RUN_LIMIT_MAX}, got ${value}`);
    }
    limits[metric] = value;
  }
  return Object.freeze(limits);
}

function unfinishedRunsMaxBytesOf(raw: Record<string, string | undefined>): number | null {
  const set = raw[UNFINISHED_RUNS_MAX_BYTES]?.trim();
  if (!set) return null;
  const value = asInt(UNFINISHED_RUNS_MAX_BYTES, set, 0);
  if (value < 0) {
    throw new Error(
      `${UNFINISHED_RUNS_MAX_BYTES} must be 0 (no limit) or a whole number of bytes, got ${value}`,
    );
  }
  return value;
}

function oidcTrioSet(raw: Record<string, string | undefined>): boolean {
  return Boolean(raw.OIDC_ISSUER?.trim() && raw.OIDC_CLIENT_ID?.trim() && raw.OIDC_CLIENT_SECRET?.trim());
}

// Anyone can hold an account at these, so single sign-on through one without OIDC_ALLOWED_DOMAINS is open sign-up.
const PUBLIC_ISSUERS = new Set([
  'https://accounts.google.com',
  'https://appleid.apple.com',
  'https://gitlab.com',
  'https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0',
]);

function assertIssuerUsable(issuer: string): void {
  const parsed = httpUrl(issuer);
  if (!parsed) {
    throw new Error(
      `Invalid OIDC_ISSUER ${JSON.stringify(issuer)} — it must be an http(s) URL with a hostname, like https://login.example.com`,
    );
  }
  if (parsed.username || parsed.password || /[?#]/.test(issuer)) {
    throw new Error(
      `OIDC_ISSUER (${parsed.origin}${parsed.pathname}) must not carry a username, password, query string or fragment`,
    );
  }
}

function originFault(frontendUrl: string): string | null {
  const parsed = httpUrl(frontendUrl);
  if (!parsed) return 'it is not an http(s) URL';
  if (parsed.username || parsed.password) return 'it carries a username or password';
  if (/[?#]/.test(frontendUrl)) return 'it carries a query string or fragment';
  return parsed.pathname === '/' ? null : 'it carries a path';
}

// Names the part that is wrong and never the value, which can hold a password or a token.
function assertFrontendOrigin(frontendUrl: string, use: string): void {
  const fault = originFault(frontendUrl);
  if (fault) {
    throw new Error(
      `FRONTEND_URL must be the bare http(s) origin Sarati is reached at, like https://sarati.example.com, but ${fault} — ${use}.`,
    );
  }
}

function assertFrontendUrl(frontendUrl: string): void {
  if (!httpUrl(frontendUrl)) {
    throw new Error(
      'FRONTEND_URL must be the http(s) URL Sarati is reached at, like https://sarati.example.com — every link to Sarati is built from it.',
    );
  }
}

/** Refuse a FRONTEND_URL that is not a bare http(s) origin, since every emailed link is built from it. */
export function assertMailOrigin(frontendUrl: string): void {
  assertFrontendOrigin(frontendUrl, 'every emailed link is built from it');
}

/** Parse a comma-separated list of bare email domains, like OIDC_ALLOWED_DOMAINS, each in ASCII as UTS-46 maps it, so either form of an internationalized one is read alike; anything else fails at boot, naming the variable and the entry's place, never its value. */
export function parseAllowedDomains(raw: string, name = 'OIDC_ALLOWED_DOMAINS'): string[] {
  const domains: string[] = [];
  for (const [index, part] of raw.split(',').entries()) {
    if (!part.trim()) continue;
    const domain = asciiDomain(part);
    if (!/^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(domain)) {
      throw new Error(
        `Entry ${index + 1} of ${name} is not a bare email domain — list bare email domains, like acme.com,acme.io`,
      );
    }
    domains.push(domain);
  }
  return domains;
}

// Values are credentials, so a refusal names the variable and never echoes what it holds.
function providerClient(
  raw: Record<string, string | undefined>,
  id: 'google' | 'github',
): { clientId: string; clientSecret: string } | null {
  const idName = `AUTH_${id.toUpperCase()}_CLIENT_ID`;
  const secretName = `AUTH_${id.toUpperCase()}_CLIENT_SECRET`;
  const clientId = instanceCredential(idName, raw[idName]);
  const clientSecret = instanceCredential(secretName, raw[secretName]);
  if (!clientId && !clientSecret) return null;
  if (!clientId || !clientSecret) {
    throw new Error(
      `${idName} and ${secretName} are set together or not at all — ${clientId ? secretName : idName} is missing`,
    );
  }
  return { clientId, clientSecret };
}

// Identities stay under Google's and GitHub's own issuers wherever a seam points, so production lets one reach only a fake on this machine.
function providerSeam(
  raw: Record<string, string | undefined>,
  name: string,
  fallback: string,
  production: boolean,
): string {
  if (!raw[name]?.trim()) return fallback;
  const url = parseApiBaseUrl(name, raw[name]);
  if (production && !isLoopbackHost(new URL(url).hostname)) {
    throw new Error(
      `${name} is for testing against a stand-in on this machine, so production refuses it anywhere else — unset it to reach ${new URL(fallback).host} itself.`,
    );
  }
  return url;
}

/** Google and GitHub, each on when its `AUTH_*` pair is set. */
function publicProviders(
  raw: Record<string, string | undefined>,
  production: boolean,
): SignInProviderConfig[] {
  const providers: SignInProviderConfig[] = [];
  const google = providerClient(raw, 'google');
  if (google) {
    providers.push({
      id: 'google',
      issuerKey: GOOGLE_ISSUER,
      ...google,
      endpoint: providerSeam(raw, 'AUTH_GOOGLE_ISSUER', GOOGLE_ISSUER, production),
      apiUrl: '',
    });
  }
  const github = providerClient(raw, 'github');
  if (github) {
    providers.push({
      id: 'github',
      issuerKey: GITHUB_ISSUER,
      ...github,
      endpoint: providerSeam(raw, 'AUTH_GITHUB_URL', GITHUB_ISSUER, production),
      apiUrl: providerSeam(raw, 'AUTH_GITHUB_API_URL', GITHUB_API_URL, production),
    });
  }
  return providers;
}

function assertOneGoogle(cfg: EnvConfig, outside: readonly SignInProviderConfig[], oidcOn: boolean): void {
  if (oidcOn && isGoogleIssuer(cfg.oidcIssuer) && outside.some((p) => p.id === 'google')) {
    throw new Error(
      'Google is configured twice — OIDC_ISSUER is Google and AUTH_GOOGLE_CLIENT_ID is set. Keep AUTH_GOOGLE_CLIENT_ID and AUTH_GOOGLE_CLIENT_SECRET, and unset OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET.',
    );
  }
}

// OAUTH_<X>_* registers an app connection, which sign-in never reads.
function warnAppConnectionNames(
  raw: Record<string, string | undefined>,
  outside: readonly SignInProviderConfig[],
): void {
  for (const [id, title] of [
    ['google', 'Google'],
    ['github', 'GitHub'],
  ] as const) {
    const upper = id.toUpperCase();
    if (!raw[`OAUTH_${upper}_CLIENT_ID`]?.trim() || outside.some((p) => p.id === id)) continue;
    new Logger('EnvConfig').warn(
      `OAUTH_${upper}_CLIENT_ID configures ${title} app connections, not sign-in — sign-in with ${title} reads AUTH_${upper}_CLIENT_ID and AUTH_${upper}_CLIENT_SECRET.`,
    );
  }
}

function applySignInDoors(cfg: EnvConfig, raw: Record<string, string | undefined>): void {
  const trio = {
    OIDC_ISSUER: cfg.oidcIssuer,
    OIDC_CLIENT_ID: cfg.oidcClientId,
    OIDC_CLIENT_SECRET: cfg.oidcClientSecret,
  };
  const missing = Object.entries(trio)
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if ((cfg.oidcClientId || cfg.oidcClientSecret) && missing.length > 0) {
    throw new Error(
      `OIDC sign-in needs OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET together — missing: ${missing.join(', ')}`,
    );
  }
  const oidcOn = missing.length === 0;
  if (oidcOn) assertIssuerUsable(cfg.oidcIssuer);
  const outside = publicProviders(raw, cfg.environment === 'production');
  assertOneGoogle(cfg, outside, oidcOn);
  warnAppConnectionNames(raw, outside);
  const oidc: SignInProviderConfig[] = oidcOn
    ? [
        {
          id: 'oidc',
          issuerKey: cfg.oidcIssuer,
          clientId: cfg.oidcClientId,
          clientSecret: cfg.oidcClientSecret,
          endpoint: cfg.oidcIssuer,
          apiUrl: '',
        },
      ]
    : [];
  cfg.signInProviders = Object.freeze([...outside, ...oidc]);
  cfg.oidcAllowedDomainList = Object.freeze(parseAllowedDomains(cfg.oidcAllowedDomains));
  if (cfg.signInProviders.length === 0) return;

  assertFrontendOrigin(cfg.frontendUrl, "every sign-in provider's redirect URI is derived from it");
  if (cfg.environment !== 'production') return;

  for (const [name, url] of [
    ...(oidcOn ? [['OIDC_ISSUER', cfg.oidcIssuer] as const] : []),
    ['FRONTEND_URL', cfg.frontendUrl] as const,
  ]) {
    const { protocol, hostname } = new URL(url);
    if (protocol === 'http:' && !isLoopbackHost(hostname)) {
      throw new Error(
        `${name} must be https in production — sign-in codes and secrets cross it; plain http only reaches this machine.`,
      );
    }
  }
  if (oidcOn) warnBesideSingleSignOn(cfg, raw);
}

// Fail-open on purpose: refusing would also stop the scheduled runs, triggers and API keys that need no browser sign-in.
function warnDoorless(cfg: EnvConfig): void {
  if (cfg.mockAuth || cfg.localAuthEnabled || cfg.signInProviders.length > 0) return;
  new Logger('EnvConfig').warn(
    'No one can sign in through the browser: LOCAL_AUTH_ENABLED=false and no sign-in provider is configured. Scheduled runs, triggers and API keys keep working. Set LOCAL_AUTH_ENABLED=true, or configure OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET, AUTH_GOOGLE_CLIENT_ID and AUTH_GOOGLE_CLIENT_SECRET, or AUTH_GITHUB_CLIENT_ID and AUTH_GITHUB_CLIENT_SECRET.',
  );
}

function warnBesideSingleSignOn(cfg: EnvConfig, raw: Record<string, string | undefined>): void {
  const logger = new Logger('EnvConfig');
  if (asBool(raw.LOCAL_AUTH_ENABLED, false)) {
    logger.warn(
      "Password sign-in is on beside single sign-on (LOCAL_AUTH_ENABLED=true): passwords bypass your identity provider's MFA and offboarding — set LOCAL_AUTH_ENABLED=false once everyone has connected single sign-on.",
    );
  }
  if (PUBLIC_ISSUERS.has(cfg.oidcIssuer.replace(/\/+$/, '')) && cfg.oidcAllowedDomainList.length === 0) {
    logger.warn(
      `OIDC_ISSUER is ${cfg.oidcIssuer}, where anyone can hold an account, and OIDC_ALLOWED_DOMAINS is unset — anyone can create an account here. Set OIDC_ALLOWED_DOMAINS to your email domains${isGoogleIssuer(cfg.oidcIssuer) ? ', or sign in with Google through AUTH_GOOGLE_CLIENT_ID and AUTH_GOOGLE_CLIENT_SECRET instead, which admits only the first account and invited people' : ''}.`,
    );
  }
}

const INSTANCE_KEY = 'INSTANCE_COMPOSIO_API_KEY';
const INSTANCE_SECRET = 'INSTANCE_COMPOSIO_WEBHOOK_SECRET';
const INSTANCE_CAP = 'INSTANCE_COMPOSIO_MONTHLY_ACTIONS_PER_PERSON';

// Values are credentials, so a refusal names the variable and never echoes what it holds.
function instanceCredential(name: string, raw: string | undefined): string {
  const value = raw?.trim() ?? '';
  if (/[\s\p{Cc}]/u.test(value)) {
    throw new Error(`${name} must not contain spaces, line breaks or other control characters`);
  }
  return value;
}

/** The instance's own Composio account: key and webhook secret together or neither, and a whole-number monthly cap only beside them. */
function instanceComposio(raw: Record<string, string | undefined>): {
  instanceComposioApiKey: string;
  instanceComposioWebhookSecret: string;
  instanceComposioMonthlyActionsPerPerson: number;
} {
  const key = instanceCredential(INSTANCE_KEY, raw[INSTANCE_KEY]);
  const secret = instanceCredential(INSTANCE_SECRET, raw[INSTANCE_SECRET]);
  const cap = raw[INSTANCE_CAP]?.trim() ?? '';
  if (Boolean(key) !== Boolean(secret)) {
    throw new Error(
      `${INSTANCE_KEY} and ${INSTANCE_SECRET} are set together or not at all — ${key ? INSTANCE_SECRET : INSTANCE_KEY} is missing`,
    );
  }
  if (cap && !key) {
    throw new Error(
      `${INSTANCE_CAP} limits the instance's own Composio account, so it needs ${INSTANCE_KEY} and ${INSTANCE_SECRET} — without them each person uses their own key, with no limit`,
    );
  }
  if (cap && (!/^\d+$/.test(cap) || Number(cap) > MAX_INT4)) {
    throw new Error(
      `${INSTANCE_CAP} must be a whole number of app actions from 0 to ${MAX_INT4}, got ${JSON.stringify(cap)}`,
    );
  }
  return {
    instanceComposioApiKey: key,
    instanceComposioWebhookSecret: secret,
    instanceComposioMonthlyActionsPerPerson: cap ? Number(cap) : DEFAULT_MONTHLY_ACTIONS_PER_PERSON,
  };
}

const DEFAULT_SMTP_PORT = 587;
const IMPLICIT_TLS_PORTS = new Set([465, 2465]);
const DEFAULT_RESEND_API_URL = 'https://api.resend.com';
const DEFAULT_SENDER_NAME = 'Sarati';
const SMTP_EXTRAS = ['SMTP_PORT', 'SMTP_USERNAME', 'SMTP_PASSWORD'] as const;
const SMTP_HOSTNAME = /^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)*$/i;

/** Who mail is sent as: EMAIL_FROM's display name, or "Sarati" when it gives none, and its address. */
export interface MailSender {
  name: string;
  address: string;
}

/** How an SMTP connection is secured: TLS from its first byte, STARTTLS or no send, or STARTTLS whenever the server offers it. */
export type SmtpTls = 'implicit' | 'starttls' | 'starttls-if-offered';

/** How this instance sends mail: not at all, through an SMTP server, or through Resend's HTTPS API. */
export type MailTransportConfig =
  | { kind: 'none' }
  | {
      kind: 'smtp';
      host: string;
      port: number;
      tls: SmtpTls;
      auth: { username: string; password: string } | null;
      from: MailSender;
    }
  | { kind: 'resend'; apiKey: string; apiUrl: string; from: MailSender };

/** The TLS SMTP_PORT implies: 465 and 2465 speak TLS from the first byte; any other port must upgrade with STARTTLS, unless the server is this machine. */
export function smtpTlsOf(host: string, port: number): SmtpTls {
  if (IMPLICIT_TLS_PORTS.has(port)) return 'implicit';
  return isLoopbackHost(host) ? 'starttls-if-offered' : 'starttls';
}

function smtpHost(raw: string): string {
  const host = raw.replace(/^\[(.*)\]$/, '$1');
  if (isIP(host) === 0 && !SMTP_HOSTNAME.test(host)) {
    throw new Error(
      'SMTP_HOST must be a bare host name or IP address, like smtp.example.com — no scheme, port or path; the port goes in SMTP_PORT',
    );
  }
  return host;
}

function smtpPort(raw: string | undefined): number {
  const value = raw?.trim() ?? '';
  if (!value) return DEFAULT_SMTP_PORT;
  const port = /^\d{1,5}$/.test(value) ? Number(value) : 0;
  if (port < 1 || port > 65_535) throw new Error('SMTP_PORT must be a whole number from 1 to 65535');
  return port;
}

// Read as written, so a password holding spaces, "/" or "+" works; a line break or NUL could not reach the server intact.
function smtpCredential(name: string, raw: string | undefined): string {
  const value = raw ?? '';
  if (/[\r\n\0]/.test(value)) throw new Error(`${name} must not contain a line break or NUL`);
  return value;
}

function smtpAuth(raw: Record<string, string | undefined>): { username: string; password: string } | null {
  const username = smtpCredential('SMTP_USERNAME', raw.SMTP_USERNAME);
  const password = smtpCredential('SMTP_PASSWORD', raw.SMTP_PASSWORD);
  if (!username && !password) return null;
  if (!username || !password) {
    throw new Error(
      `SMTP_USERNAME and SMTP_PASSWORD are set together or not at all — ${username ? 'SMTP_PASSWORD' : 'SMTP_USERNAME'} is missing`,
    );
  }
  return { username, password };
}

function mailSender(raw: string): MailSender {
  const named = /^(.*?)\s*<([^<>]*)>$/.exec(raw);
  const name = (named?.[1] ?? '').replace(/^"(.*)"$/, '$1').trim();
  const address = parseRecipient(named ? (named[2] ?? '') : raw);
  if (!address || /[\p{Cc}"<>\\]/u.test(name)) {
    throw new Error(
      'EMAIL_FROM must be one address, or a name and one address, like "Sarati <no-reply@example.com>"',
    );
  }
  return { name: name || DEFAULT_SENDER_NAME, address };
}

function resendApiUrl(raw: Record<string, string | undefined>, production: boolean): string {
  const url = raw.RESEND_API_URL
    ? parseApiBaseUrl('RESEND_API_URL', raw.RESEND_API_URL)
    : DEFAULT_RESEND_API_URL;
  if (production) assertSecretStaysOffPlaintext('RESEND_API_URL', url);
  return url;
}

/** How this instance sends mail, from SMTP_* or RESEND_API_KEY with EMAIL_FROM; a transport set in part, twice or without EMAIL_FROM fails at boot, naming the variable and never its value. */
export function mailTransportOf(
  raw: Record<string, string | undefined>,
  production: boolean,
): MailTransportConfig {
  const host = raw.SMTP_HOST?.trim() ?? '';
  const apiKey = instanceCredential('RESEND_API_KEY', raw.RESEND_API_KEY);
  const from = raw.EMAIL_FROM?.trim() ?? '';
  const extras = SMTP_EXTRAS.filter((name) => raw[name]);
  if (!host && extras.length > 0) {
    throw new Error(`${extras.join(', ')} only work beside SMTP_HOST — set SMTP_HOST to your mail server`);
  }
  if (host && apiKey) {
    throw new Error('Configure one email transport — SMTP_HOST and RESEND_API_KEY are both set');
  }
  if (!host && !apiKey) {
    if (from) {
      new Logger('EnvConfig').warn(
        'EMAIL_FROM is set but no email transport is, so nothing is emailed — set SMTP_HOST or RESEND_API_KEY',
      );
    }
    return { kind: 'none' };
  }
  if (!from) {
    throw new Error(
      `${host ? 'SMTP_HOST' : 'RESEND_API_KEY'} needs EMAIL_FROM, the address mail is sent from, like "Sarati <no-reply@example.com>"`,
    );
  }
  const sender = mailSender(from);
  if (!host) return { kind: 'resend', apiKey, apiUrl: resendApiUrl(raw, production), from: sender };
  const smtp = smtpHost(host);
  const port = smtpPort(raw.SMTP_PORT);
  return { kind: 'smtp', host: smtp, port, tls: smtpTlsOf(smtp, port), auth: smtpAuth(raw), from: sender };
}

const DEFAULT_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const DEFAULT_PWNED_PASSWORDS_URL = 'https://api.pwnedpasswords.com';
const TURNSTILE_TEST_SECRETS = new Set(['1x', '2x', '3x'].map((kind) => `${kind}${'0'.repeat(31)}AA`));
const TURNSTILE_TEST_SITE_KEYS = new Set([
  '1x00000000000000000000AA',
  '2x00000000000000000000AB',
  '1x00000000000000000000BB',
  '2x00000000000000000000BB',
  '3x00000000000000000000FF',
]);

/** The bot check from TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY, set together or not at all; Cloudflare's test keys, which pass or fail every visitor alike, only as a pair and never in production. */
function turnstileOf(raw: Record<string, string | undefined>, production: boolean): TurnstileConfig | null {
  const siteKey = instanceCredential('TURNSTILE_SITE_KEY', raw.TURNSTILE_SITE_KEY);
  const secretKey = instanceCredential('TURNSTILE_SECRET_KEY', raw.TURNSTILE_SECRET_KEY);
  if (!siteKey && !secretKey) return null;
  if (!siteKey || !secretKey) {
    throw new Error(
      `TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are set together or not at all — ${siteKey ? 'TURNSTILE_SECRET_KEY' : 'TURNSTILE_SITE_KEY'} is missing`,
    );
  }
  const tests = [
    ...(TURNSTILE_TEST_SITE_KEYS.has(siteKey) ? ['TURNSTILE_SITE_KEY'] : []),
    ...(TURNSTILE_TEST_SECRETS.has(secretKey) ? ['TURNSTILE_SECRET_KEY'] : []),
  ];
  if (tests.length > 0 && production) {
    throw new Error(
      `${tests.join(' and ')} ${tests.length > 1 ? "are Cloudflare's test keys" : "is one of Cloudflare's test keys"}, which pass or fail every visitor alike — production refuses them; use your Turnstile widget's own keys.`,
    );
  }
  if (tests.length === 1) {
    throw new Error(
      `${tests[0]} is one of Cloudflare's test keys and the other Turnstile key is not, so siteverify refuses every visitor's token — set both to test keys, or both to your widget's own.`,
    );
  }
  const testKeys = tests.length > 0;
  if (testKeys) {
    new Logger('EnvConfig').warn(
      "TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY are Cloudflare's test keys: the bot check passes or fails every visitor alike, and the page and form it was solved on go unchecked.",
    );
  }
  return {
    siteKey,
    secretKey,
    verifyUrl: providerSeam(raw, 'TURNSTILE_VERIFY_URL', DEFAULT_SITEVERIFY_URL, production),
    testKeys,
  };
}

/** Where the online breached-password check asks: Have I Been Pwned's range API on an instance OPEN_SIGNUP opens, or PWNED_PASSWORDS_URL; null where it is off, which asks nobody. */
export function pwnedPasswordsUrlOf(raw: Record<string, string | undefined>): string | null {
  if (!asBool(raw.OPEN_SIGNUP, false)) return null;
  return providerSeam(
    raw,
    'PWNED_PASSWORDS_URL',
    DEFAULT_PWNED_PASSWORDS_URL,
    environmentOf(raw) === 'production',
  );
}

// Values are never echoed; a refusal names the variables only.
function applyOpenSignup(cfg: EnvConfig, raw: Record<string, string | undefined>): void {
  const production = cfg.environment === 'production';
  cfg.turnstile = turnstileOf(raw, production);
  if (cfg.turnstile)
    assertFrontendOrigin(cfg.frontendUrl, 'the bot check compares it with the page a visitor passed it on');
  const allowed = parseAllowedDomains(raw.SIGNUP_ALLOWED_DOMAINS ?? '', 'SIGNUP_ALLOWED_DOMAINS');
  cfg.signupAllowedDomainList = Object.freeze(allowed);
  cfg.pwnedPasswordsUrl = pwnedPasswordsUrlOf(raw);
  if (!cfg.openSignup) {
    cfg.openSignupDoors = Object.freeze([]);
    if (allowed.length > 0) {
      throw new Error(
        'SIGNUP_ALLOWED_DOMAINS narrows who OPEN_SIGNUP lets make an account, so it needs OPEN_SIGNUP=true — without it this instance admits only its first account and invited people, at any domain.',
      );
    }
    return;
  }
  const mail = cfg.mailTransport.kind !== 'none';
  const doors: OpenDoor[] = [
    ...(cfg.localAuthEnabled && mail ? (['password'] as const) : []),
    ...cfg.signInProviders.flatMap((p) => (p.id === 'oidc' ? [] : [p.id])),
  ];
  if (doors.length === 0) {
    throw new Error(
      `OPEN_SIGNUP=true opens no door: a stranger's email and password sign-up needs ${cfg.localAuthEnabled ? 'an email transport (SMTP_HOST or RESEND_API_KEY) to prove the address' : 'LOCAL_AUTH_ENABLED=true and an email transport'}, and Google and GitHub need AUTH_GOOGLE_CLIENT_ID and AUTH_GOOGLE_CLIENT_SECRET or AUTH_GITHUB_CLIENT_ID and AUTH_GITHUB_CLIENT_SECRET. OIDC_* sign-up follows OIDC_ALLOWED_DOMAINS instead.`,
    );
  }
  cfg.openSignupDoors = Object.freeze(doors);
  const logger = new Logger('EnvConfig');
  if (cfg.localAuthEnabled && !mail) {
    logger.warn(
      `OPEN_SIGNUP is on, but this instance sends no mail, so nothing can prove an address and email and password sign-up is closed, through an invite too, since anyone here can make one. Strangers and invited people sign up with ${doors.map((door) => (door === 'google' ? 'Google' : 'GitHub')).join(' and ')} only. Set SMTP_HOST or RESEND_API_KEY to open it.`,
    );
  }
  if (production && !cfg.turnstile) {
    logger.warn(
      'OPEN_SIGNUP is on in production without a bot check, so scripts can sign up as fast as the rate limits allow — set TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY.',
    );
  }
}

/** TRUST_PROXY_HOPS, or the replaced TRUST_PROXY_HEADERS flag read as one hop; never suggests a value that shares a bucket. */
function proxyHops(raw: Record<string, string | undefined>): number {
  const hops = raw.TRUST_PROXY_HOPS?.trim() ?? '';
  const legacy = asBool(raw.TRUST_PROXY_HEADERS, false);
  const logger = new Logger('EnvConfig');
  if (hops === '') {
    if (legacy) {
      logger.warn(
        "TRUST_PROXY_HEADERS=true is read as TRUST_PROXY_HOPS=1 — remove it. Sarati's stack files set TRUST_PROXY_HOPS themselves, so a stack missing it runs an old stack file: re-run the installer. Set TRUST_PROXY_HOPS=1 yourself only for an image run behind a proxy of your own.",
      );
    }
    return legacy ? 1 : 0;
  }
  if (legacy) logger.warn('TRUST_PROXY_HEADERS is ignored because TRUST_PROXY_HOPS is set — remove it');
  if (/^\d+$/.test(hops)) return Number(hops);
  const flag = hops.toLowerCase();
  if (flag === 'true' || flag === 'false') {
    const read = flag === 'true' ? 1 : 0;
    logger.warn(`TRUST_PROXY_HOPS counts proxy hops — "${hops}" is read as ${read}; write the number`);
    return read;
  }
  throw new Error(
    `TRUST_PROXY_HOPS must be a whole number of proxy hops (0, 1, 2 …), got ${JSON.stringify(hops)}`,
  );
}

/** ENVIRONMENT as the service reads it: trimmed and lowercased, `development` when unset. */
export function environmentOf(raw: Record<string, string | undefined>): string {
  return (raw.ENVIRONMENT ?? 'development').trim().toLowerCase();
}

/** The SECRET_KEY the service keys its HMACs with, the development default when unset, so an operator CLI keys them alike. */
export function secretKeyOf(raw: Record<string, string | undefined>): string {
  return raw.SECRET_KEY || INSECURE_SECRET_KEY;
}

/** Why this instance sends no email about failed workflows and counts none of their runs: it sends no mail at all, or FAILURE_EMAILS_PER_DAY is 0 or its jobs are off; null while it does. */
export function failureEmailsOff(
  env: Pick<EnvConfig, 'mailTransport' | 'failureEmailsPerDay' | 'pgBossEnabled'>,
): 'no_mail' | 'turned_off' | null {
  if (env.mailTransport.kind === 'none') return 'no_mail';
  return env.failureEmailsPerDay > 0 && env.pgBossEnabled ? null : 'turned_off';
}

/** OPEN_SIGNUP as the service reads it, so an operator CLI judges an address as the instance does. */
export function openSignupOf(raw: Record<string, string | undefined>): boolean {
  return asBool(raw.OPEN_SIGNUP, false);
}

/** Parse the process env into an EnvConfig; fails fast at boot on invalid values and prod guards. */
export function validateEnv(raw: Record<string, string | undefined>): EnvConfig {
  // Drop undefined-valued keys so class defaults apply (plainToInstance would overwrite them).
  const provided = Object.fromEntries(
    Object.entries({
      environment: environmentOf(raw),
      port: asInt('PORT', raw.PORT, 8001),
      databaseUrl: raw.DATABASE_URL || DEFAULT_DATABASE_URL,
      corsOrigins: raw.CORS_ORIGINS || undefined,
      secretKey: secretKeyOf(raw),
      fernetKey: raw.FERNET_KEY ?? '',
      trustProxyHops: proxyHops(raw),
      listenHost: raw.LISTEN_HOST?.trim() ?? '',
      maxRequestBodyBytes: asInt('MAX_REQUEST_BODY_BYTES', raw.MAX_REQUEST_BODY_BYTES, 2_097_152),
      pgBossEnabled: asBool(raw.PGBOSS_ENABLED, true),
      dbosEnabled: asBool(raw.DBOS_ENABLED, false),
      dbosSystemDatabaseUrl: raw.DBOS_SYSTEM_DATABASE_URL ?? '',
      dbosAppVersion: raw.DBOS_APP_VERSION ?? '',
      dbosExecutorId: raw.DBOS_EXECUTOR_ID ?? '',
      triggerPollIntervalSeconds: asInt(
        'TRIGGER_POLL_INTERVAL_SECONDS',
        raw.TRIGGER_POLL_INTERVAL_SECONDS,
        60,
      ),
      runMaxDurationSeconds: asInt('RUN_MAX_DURATION_SECONDS', raw.RUN_MAX_DURATION_SECONDS, 3600),
      runHistoryMaxAgeHours: asInt(
        'RUN_HISTORY_MAX_AGE_HOURS',
        raw.RUN_HISTORY_MAX_AGE_HOURS?.trim(),
        DEFAULT_RUN_HISTORY_MAX_AGE_HOURS,
      ),
      stepOutputMaxBytes: asInt(
        'STEP_OUTPUT_MAX_BYTES',
        raw.STEP_OUTPUT_MAX_BYTES?.trim(),
        DEFAULT_STEP_OUTPUT_MAX_BYTES,
      ),
      publicBaseUrl: raw.PUBLIC_BASE_URL ?? '',
      localAuthEnabled: asBool(raw.LOCAL_AUTH_ENABLED, !oidcTrioSet(raw)),
      oidcIssuer: raw.OIDC_ISSUER?.trim() ?? '',
      oidcClientId: raw.OIDC_CLIENT_ID?.trim() ?? '',
      oidcClientSecret: raw.OIDC_CLIENT_SECRET?.trim() ?? '',
      oidcAllowedDomains: raw.OIDC_ALLOWED_DOMAINS ?? '',
      openSignup: openSignupOf(raw),
      termsUrl: parseSignInLink('TERMS_URL', raw.TERMS_URL),
      privacyPolicyUrl: parseSignInLink('PRIVACY_POLICY_URL', raw.PRIVACY_POLICY_URL),
      mockAuth: asBool(raw.MOCK_AUTH, false),
      composioBaseUrl: raw.COMPOSIO_BASE_URL
        ? parseApiBaseUrl('COMPOSIO_BASE_URL', raw.COMPOSIO_BASE_URL)
        : undefined,
      ...instanceComposio(raw),
      edition: (raw.EDITION ?? 'oss').trim().toLowerCase(),
      frontendUrl: raw.FRONTEND_URL || DEFAULT_CLIENT_ORIGIN,
      throttleLimit: asInt('THROTTLE_LIMIT', raw.THROTTLE_LIMIT, 60),
      throttleTtlMs: asInt('THROTTLE_TTL_MS', raw.THROTTLE_TTL_MS, 60_000),
      failureEmailsPerDay: asInt('FAILURE_EMAILS_PER_DAY', raw.FAILURE_EMAILS_PER_DAY?.trim(), 20),
      mcpCallsPerMinute: asInt('MCP_CALLS_PER_MINUTE', raw.MCP_CALLS_PER_MINUTE, 240),
    }).filter(([, v]) => v !== undefined),
  );
  const cfg = plainToInstance(EnvConfig, provided);

  const errors = validateSync(cfg, { whitelist: true });
  if (errors.length > 0) {
    throw new Error(`Invalid environment configuration: ${errors.map(String).join('; ')}`);
  }

  if (cfg.environment === 'production') {
    if (cfg.mockAuth) {
      throw new Error('MOCK_AUTH must not be enabled in production — it bypasses authentication entirely.');
    }
    if (cfg.secretKey === INSECURE_SECRET_KEY) {
      throw new Error('SECRET_KEY must be set to a secure random value in production.');
    }
    if (!cfg.fernetKey) {
      throw new Error('FERNET_KEY must be set in production (it encrypts stored engine/OAuth tokens).');
    }
    if (cfg.databaseUrl === DEFAULT_DATABASE_URL) {
      throw new Error(
        'DATABASE_URL is still the localhost development default — set it to your production database.',
      );
    }
    if (!cfg.dbosEnabled) {
      throw new Error(
        'DBOS_ENABLED must be true in production — without it runs execute in-process, so a ' +
          'crashed or redeployed worker orphans every in-flight run (no durable crash-resume).',
      );
    }
    assertSecretStaysOffPlaintext('COMPOSIO_BASE_URL', cfg.composioBaseUrl);
    if (!cfg.dbosAppVersion) {
      throw new Error(
        'DBOS_APP_VERSION must be set in production: to "orchestr-1", the value the images set, or ' +
          "to the value this install's runs already carry. DBOS resumes only the runs recorded under " +
          'the version it launches with, so never change it — not for a deploy, and not for an ' +
          'upgrade, whose engine changes ship under a new workflow name: a changed value strands ' +
          'every run in flight.',
      );
    }
  }

  applySignInDoors(cfg, raw);
  warnDoorless(cfg);

  // Dev mode boots with insecure defaults, so fail closed rather than run it against a real database.
  if (cfg.environment !== 'production' && !isLocalDatabaseHost(cfg.databaseUrl)) {
    throw new Error(
      `DATABASE_URL points at a non-local host but ENVIRONMENT is "${cfg.environment}". Refusing to ` +
        'run development mode against a remote database — set ENVIRONMENT=production for a real ' +
        'deployment, or point DATABASE_URL at a local database for development.',
    );
  }

  // Outside production the insecure default is deliberate — a fresh clone must boot with no .env —
  // but it is also what makes two builds on one port silently reject each other's sessions, which
  // presents as being logged out mid-task rather than as a configuration problem. Say so at boot.
  if (cfg.environment !== 'production' && cfg.secretKey === INSECURE_SECRET_KEY) {
    const logger = new Logger('EnvConfig');
    if (cfg.localAuthEnabled || cfg.signInProviders.length > 0) {
      logger.warn(
        `SECRET_KEY is the built-in default (${INSECURE_SECRET_KEY}) and sign-in is ON, so sessions ` +
          'are signed with a value every checkout shares. Any other build started on this port with a ' +
          'real SECRET_KEY will reject them and sign you out mid-task. Set SECRET_KEY in .env — a git ' +
          'worktree does not inherit one, because .env is gitignored.',
      );
    } else {
      logger.warn(`SECRET_KEY is the built-in default (${INSECURE_SECRET_KEY}) — set it in .env.`);
    }
  }

  // Validate eagerly so a typo fails at startup, not in the browser.
  cfg.corsOriginList = Object.freeze(parseCorsOrigins(cfg.corsOrigins));
  assertFrontendUrl(cfg.frontendUrl);
  cfg.runLimits = runLimitsOf(raw);
  cfg.unfinishedRunsMaxBytes = unfinishedRunsMaxBytesOf(raw);
  cfg.mailTransport = mailTransportOf(raw, cfg.environment === 'production');
  if (cfg.mailTransport.kind !== 'none') assertMailOrigin(cfg.frontendUrl);
  applyOpenSignup(cfg, raw);
  return cfg;
}
