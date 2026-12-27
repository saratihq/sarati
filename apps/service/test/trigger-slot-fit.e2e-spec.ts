import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { type INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import type { FetchLike, FetchLikeResponse } from '@sarati/actions-sdk';
import { Client, type Pool } from 'pg';
import request from 'supertest';
import { DataSource, EntityManager } from 'typeorm';
import { PostgresQueryRunner } from 'typeorm/driver/postgres/PostgresQueryRunner';

import { AppModule } from '../src/app.module';
import { sessionFor } from './support/accounts';
import { configureApp } from '../src/bootstrap';
import { EncryptionService } from '../src/common/crypto/encryption.service';
import type { EnvConfig } from '../src/config/env.config';
import { ComposioProvider } from '../src/connections/composio.provider';
import { ConnectionsService, KEY_CHECK_FETCH } from '../src/connections/connections.service';
import { ACTIVATION_LOCK_SPACE } from '../src/database/advisory-lock-spaces';
import { RuntimeTriggerActivationEntity } from '../src/database/entities/runtime-trigger-activation.entity';
import { WorkflowVersionEntity } from '../src/database/entities/workflow-version.entity';
import * as ids from '../src/database/ids';
import { PG_POOL } from '../src/database/tokens';
import { ComposioTriggerProvider } from '../src/providers/composio-trigger.provider';
import { SDK_POLLING_FETCH, SdkPollingProvider } from '../src/providers/sdk-polling.provider';
import { SDK_WEBHOOK_FETCH, SdkWebhookProvider } from '../src/providers/sdk-webhook.provider';
import { RunsService } from '../src/runs/runs.service';
import { RuntimeCompiler } from '../src/runtime/runtime-compiler';
import { withActivationLock } from '../src/triggers/activation-lock';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { TriggerSignalsService } from '../src/triggers/trigger-signals.service';
import { TriggersService } from '../src/triggers/triggers.service';
import { EnvPointersService } from '../src/workflows/env-pointers.service';
import { listComposioTriggers } from './support/composio-trigger-listing';
import { listenOnLoopback } from './support/listen';
import { deferred, lockProbes } from './support/lock-probes';
import { setPlatformKey } from './support/platform-keys';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

function json(status: number, body: unknown): FetchLikeResponse {
  const text = JSON.stringify(body);
  return {
    status,
    headers: { forEach: (cb) => cb('application/json', 'content-type') },
    text: () => Promise.resolve(text),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  };
}

// The workspace's Slack channels; every list and any polled feed answer in-process, so nothing leaves the machine.
const slackChannels: Array<{ id: string; name: string }> = [{ id: 'C_GENERAL', name: 'general' }];
// The credential each channel list was asked with.
const channelLists: string[] = [];
const pollingFetch: FetchLike = (input, init) => {
  if (!String(input).includes('conversations.list')) return Promise.resolve(json(200, []));
  channelLists.push(JSON.stringify(init?.headers ?? {}));
  return Promise.resolve(
    json(200, { ok: true, channels: [...slackChannels], response_metadata: { next_cursor: '' } }),
  );
};

// Stripe's webhook endpoints, created and deleted in-process.
const stripeEndpoints = new Set<string>();
const stripeDeletes: string[] = [];
let endpointSeq = 0;

// GitHub's repository hooks, by `/repos/<owner>/<repo>/hooks/<id>`, and the URL each delivers to: one per URL in a repository, as GitHub keeps them.
const githubHooks = new Map<string, string>();
// Each GitHub hook delete, and the headers it was sent with.
const githubDeletes: Array<{ hook: string; headers: string }> = [];
// The GitHub accounts that can't administer the repositories here, which GitHub answers with a 404, as for one they can't see.
const githubOutsiders = new Set<string>();
let githubSeq = 100;
const github = (method: string, path: string, init: Parameters<FetchLike>[1]): FetchLikeResponse => {
  const headers = JSON.stringify(init?.headers ?? {});
  if (method === 'DELETE') githubDeletes.push({ hook: path, headers });
  if ([...githubOutsiders].some((account) => headers.includes(`tok-github-${account}`))) {
    return json(404, { message: 'Not Found' });
  }
  if (method === 'POST' && path.endsWith('/hooks')) {
    const body = typeof init?.body === 'string' ? init.body : '{}';
    const url = String((JSON.parse(body) as { config?: { url?: string } }).config?.url);
    if ([...githubHooks].some(([hook, at]) => hook.startsWith(`${path}/`) && at === url)) {
      return json(422, {
        message: 'Validation Failed',
        errors: [{ message: 'Hook already exists on this repository' }],
      });
    }
    githubSeq += 1;
    githubHooks.set(`${path}/${githubSeq}`, url);
    return json(201, { id: githubSeq });
  }
  if (method === 'DELETE') {
    return githubHooks.delete(path) ? json(204, {}) : json(404, { message: 'Not Found' });
  }
  return json(404, { message: 'Not Found' });
};

// The credential each read of a ClickUp task was sent with, '' for none: a ClickUp delivery names a task, which its trigger reads.
const clickupTaskReads: string[] = [];
let clickupSeq = 0;
const clickup = (method: string, path: string, init: Parameters<FetchLike>[1]): FetchLikeResponse => {
  if (method === 'POST' && path.endsWith('/webhook')) {
    clickupSeq += 1;
    const id = `cu_slotfit_${clickupSeq}`;
    return json(200, { id, webhook: { id, secret: `cu_secret_${clickupSeq}` } });
  }
  if (method === 'GET' && path.startsWith('/api/v2/task/')) {
    const credential = init?.headers?.authorization ?? '';
    clickupTaskReads.push(credential);
    return credential ? json(200, { name: 'Ship it' }) : json(401, { err: 'Token invalid' });
  }
  return json(404, {});
};

const webhookFetch: FetchLike = (input, init) => {
  const method = (init?.method ?? 'GET').toUpperCase();
  const url = new URL(String(input));
  const path = url.pathname;
  if (url.host === 'api.github.com') return Promise.resolve(github(method, path, init));
  if (url.host === 'api.clickup.com') return Promise.resolve(clickup(method, path, init));
  if (method === 'POST' && path === '/v1/webhook_endpoints') {
    endpointSeq += 1;
    stripeEndpoints.add(`we_slotfit_${endpointSeq}`);
    return Promise.resolve(json(200, { id: `we_slotfit_${endpointSeq}`, secret: `whsec_${endpointSeq}` }));
  }
  if (method === 'DELETE' && path.startsWith('/v1/webhook_endpoints/')) {
    const id = decodeURIComponent(path.slice('/v1/webhook_endpoints/'.length));
    stripeDeletes.push(id);
    return Promise.resolve(stripeEndpoints.delete(id) ? json(200, { id, deleted: true }) : json(404, {}));
  }
  return Promise.resolve(json(404, {}));
};

type Rail = 'composio' | 'polling' | 'webhook';
type Fault = 'empty' | 'inactive' | 'wrong_app';

interface TriggerOf {
  nodeType: string;
  app: string;
  name: string;
  props: Record<string, unknown>;
  // The same trigger changed so that its app is asked again: other props, or another type on the same app.
  changed: { nodeType: string; props: Record<string, unknown> };
}

// One app trigger per rail: a Composio subscription, an SDK poll and an SDK registered webhook, each signing in to its app.
const TRIGGERS: Record<Rail, TriggerOf> = {
  composio: {
    nodeType: 'acmecrm.new_deal',
    app: 'acmecrm',
    name: 'On new deal',
    props: { pipeline: 'default' },
    changed: { nodeType: 'acmecrm.new_deal', props: { pipeline: 'sales' } },
  },
  polling: {
    nodeType: 'slack.new_channel',
    app: 'slack',
    name: 'When a channel is created',
    props: {},
    changed: { nodeType: 'slack.new_channel', props: { types: 'public_channel,private_channel' } },
  },
  webhook: {
    nodeType: 'stripe.new_customer',
    app: 'stripe',
    name: 'When a customer signs up',
    props: {},
    changed: { nodeType: 'stripe.payment_succeeded', props: {} },
  },
};

function triggerDoc(
  nodeType: string,
  name: string,
  parameters: Record<string, unknown>,
  steps: Array<Record<string, unknown>> = [],
  triggerId = 'watch',
): Record<string, unknown> {
  return {
    version: '1.0',
    name: `listens: ${name}`,
    description: '',
    nodes: [
      {
        id: triggerId,
        name,
        node_type: nodeType,
        type_version: 1,
        parameters,
        position: { x: 0, y: 0 },
        metadata: { trigger: true },
      },
      {
        id: 'say',
        name: 'Say',
        node_type: 'text.concat',
        type_version: 1,
        parameters: { texts: ['fired ', '{{trigger.id}}'], separator: '' },
        position: { x: 300, y: 0 },
        metadata: {},
      },
      ...steps,
    ],
    edges: [
      {
        id: 'e',
        source_node_id: triggerId,
        source_port: 0,
        target_node_id: 'say',
        target_port: 0,
        port_type: 'main',
      },
      ...steps.map((step) => ({
        id: `e-${String(step.id)}`,
        source_node_id: 'say',
        source_port: 0,
        target_node_id: step.id,
        target_port: 0,
        port_type: 'main',
      })),
    ],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

// An app and its account as a message writes them.
const appNamed = (appSlug: string): string =>
  ({ clickup: 'ClickUp', github: 'GitHub' })[appSlug] ?? appSlug.charAt(0).toUpperCase() + appSlug.slice(1);
const anAccount = (appSlug: string): string =>
  `${/^[aeiou]/.test(appSlug) ? 'an' : 'a'} ${appNamed(appSlug)} account`;
const PUT_RIGHT = (act: string): string =>
  `An owner or admin of the workspace ${act} under Integrations → Environments.`;
// What an account that stopped working reads as: one signed in to is connected again; a pasted key was refused or can't be read, and its owner replaces it.
type Stopped = 'ended' | 'refused' | 'unreadable';
const ONE_CLICK: string[] = [TRIGGERS.composio.app, 'gmail'];
const stoppedAs = (appSlug: string): Stopped => (ONE_CLICK.includes(appSlug) ? 'ended' : 'refused');
const STOPPED = (env: string, appSlug: string, how = stoppedAs(appSlug)): string =>
  ({
    ended: `The ${appNamed(appSlug)} account for ${env} no longer works`,
    refused: `${appNamed(appSlug)} refused the key of the account for ${env}`,
    unreadable: `The key of the ${appNamed(appSlug)} account for ${env} can no longer be read`,
  })[how];
const MENDED = (appSlug: string, how = stoppedAs(appSlug)): string =>
  how === 'ended'
    ? PUT_RIGHT(`connects ${appNamed(appSlug)} again and picks that account`)
    : `The owner of the ${appNamed(appSlug)} key replaces it under Integrations.`;

const REFUSED: Record<
  Fault,
  { code: string; reason: string; promote: (env: string, app: string, name: string) => string }
> = {
  empty: {
    code: 'environment_slots_empty',
    reason: 'empty_slot',
    promote: (env, app, name) =>
      `${env} has no ${appNamed(app)} account yet, so "${name}" can't run there. ${PUT_RIGHT('picks one of their own')}`,
  },
  inactive: {
    code: 'environment_slots_inactive',
    reason: 'inactive_slot',
    promote: (env, app, name) => `${STOPPED(env, app)}, so "${name}" can't run there. ${MENDED(app)}`,
  },
  wrong_app: {
    code: 'environment_slots_unfit',
    reason: 'wrong_app_slot',
    promote: (env, app, name) =>
      `The ${appNamed(app)} account for ${env} is for another app, so "${name}" can't run there. ${PUT_RIGHT(`picks ${anAccount(app)} of their own`)}`,
  },
};

const LAST_ERROR: Record<Fault, (env: string, app: string, held?: string) => string> = {
  empty: (env, app) =>
    `${env} has no ${appNamed(app)} account yet, so this trigger starts no runs. ${PUT_RIGHT('picks one of their own')}`,
  inactive: (env, app) => `${STOPPED(env, app)}, so this trigger starts no runs. ${MENDED(app)}`,
  wrong_app: (env, app, held = '') =>
    `The ${appNamed(app)} account for ${env} is for ${appNamed(held)}, so this trigger starts no runs. ${PUT_RIGHT(`picks ${anAccount(app)} of their own`)}`,
};

// The words v0.2.40 refused an empty slot in, which a row keeps over the upgrade.
const EARLIER_EMPTY = (env: string, { app, name }: { app: string; name: string }): string =>
  `${env} has no ${app} account assigned, so "${name}" can't run there — an owner assigns one under Integrations → Environments`;

// The words a trigger that runs only on a one-click account is refused in, by the same rule.
const NEEDS_MANAGED = (env: string, app: string): string =>
  `The ${appNamed(app)} account for ${env} uses its own credentials, and this trigger runs only on a one-click (managed) one, so it starts no runs. ${PUT_RIGHT(`picks a one-click ${appNamed(app)} account of their own`)}`;

// The words a trigger signing in on the SDK's direct rail is refused in when its slot holds a one-click account.
const OWN_CREDENTIALS = (app: string): string =>
  PUT_RIGHT(`picks ${anAccount(app)} of their own that uses its own credentials`);
const NEEDS_OWN = (env: string, app: string): string =>
  `The ${appNamed(app)} account for ${env} is one-click (managed), and this trigger runs only on one that uses its own credentials, so it starts no runs. ${OWN_CREDENTIALS(app)}`;

// The words a live trigger held while its account isn't active says: a poll waits, what a webhook's app sends still runs, Composio may have paused a subscription, and with a change to it waiting neither runs.
const FIRES = ". New events still start runs, but Sarati can't change this trigger until that is fixed";
const MOVES = (appSlug: string): string =>
  `, so this trigger's move to Sarati's new address waits. What ${appNamed(appSlug)} sends to the old one still starts runs while that address works`;
const HELD_AS = (env: string, appSlug: string, meanwhile = FIRES, how = stoppedAs(appSlug)): string =>
  `${STOPPED(env, appSlug, how)}${meanwhile}. ${MENDED(appSlug, how)}`;
const MEANWHILE: Record<Rail, string> = {
  webhook: FIRES,
  composio: ', so new events may not start runs',
  polling: ', so this trigger starts no runs',
};
const HELD = (env: string, rail: Rail, changeWaits = false, how?: Stopped): string =>
  HELD_AS(
    env,
    TRIGGERS[rail].app,
    changeWaits
      ? ', so a change to this trigger waits, and the trigger starts no runs meanwhile'
      : MEANWHILE[rail],
    how,
  );

interface ActivationRow {
  id: string;
  connection_id: string | null;
  trigger_type: string;
  props: Record<string, unknown> | null;
  held: boolean;
  last_error: string | null;
  last_polled_at: Date | null;
  composio_trigger_instance_id: string | null;
  materialized: { connection: { connectionId: string } | null; props: Record<string, unknown> } | null;
}

let app: INestApplication;
let db: Client;

const userA = randomUUID();
const personalA = randomUUID();
const SECRET_KEY = 'an-e2e-secret-key-for-slot-fit-sessions';
// The owner acts in several workspaces, which only a signed-in session does: a key acts in one.
let sessionA = '';
const asA = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${sessionA}`);
const http = (): ReturnType<typeof request> => request(app.getHttpServer());

let subscribed: jest.SpyInstance;
let unsubscribed: jest.SpyInstance;
let seeded: jest.SpyInstance;
let registered: jest.SpyInstance;
let accountStatus: jest.SpyInstance;
// Every reconcile the signal seam runs inline, as a promote, publish or slot move queues it without waiting.
let inlineReconciles: jest.Mock<Promise<void>, [Promise<void>]>;
let instanceSeq = 0;

const reconcile = (wfId: string, opts: { selfHeal?: boolean } = {}): Promise<void> =>
  app.get(TriggerReconcilerService).reconcile(wfId, opts);
const poll = async (): Promise<void> => {
  await app.get(TriggersService).checkSchedules();
  await app.get(TriggersService).checkAppTriggers();
};

async function boot(pgBoss: boolean): Promise<void> {
  const e2eUrl = await createE2eDatabase(ADMIN_URL);
  db = new Client({ connectionString: e2eUrl });
  await db.connect();
  await db.query(
    `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'slotfit@e2e.local', 'Slot Fit', now(), now())`,
    [userA],
  );
  await insertPersonalOrgs(db, { id: personalA, userId: userA, name: 'Slot Fit' });
  sessionA = await sessionFor(db, userA, SECRET_KEY);

  process.env.DATABASE_URL = e2eUrl;
  process.env.PGBOSS_ENABLED = String(pgBoss);
  process.env.THROTTLE_LIMIT = '10000';
  process.env.MOCK_AUTH = 'false';
  process.env.LOCAL_AUTH_ENABLED = 'true';
  process.env.SECRET_KEY = SECRET_KEY;
  process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';

  await start();
  // A one-click account's health check asks Composio with its owner's key.
  await setPlatformKey(app, { kind: 'user', userId: userA }, 'composio_api_key', 'ck_e2e_fake_key');
}

// Starts the service on the suite's database, its providers faked before it boots, once every reconcile its boot queued has settled.
async function start(): Promise<void> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(KEY_CHECK_FETCH)
    .useValue(() => Promise.resolve(json(200, {})))
    .overrideProvider(SDK_POLLING_FETCH)
    .useValue(pollingFetch)
    .overrideProvider(SDK_WEBHOOK_FETCH)
    .useValue(webhookFetch)
    .overrideProvider(ThrottlerStorage)
    .useValue({
      increment: () =>
        Promise.resolve({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }),
    })
    .compile();

  const composio = moduleRef.get(ComposioTriggerProvider);
  subscribed = jest.spyOn(composio, 'createTriggerInstance').mockImplementation(() => {
    instanceSeq += 1;
    return Promise.resolve(`ti_slotfit_${instanceSeq}`);
  });
  unsubscribed = jest.spyOn(composio, 'deleteTriggerInstance').mockResolvedValue();
  jest.spyOn(composio, 'listInstances').mockResolvedValue([]);
  jest.spyOn(composio, 'verifyWebhook').mockResolvedValue({ ok: true });
  accountStatus = jest.spyOn(moduleRef.get(ComposioProvider), 'getAccountStatus').mockResolvedValue('active');
  jest.spyOn(moduleRef.get(ComposioProvider), 'accountDeleter').mockResolvedValue(() => Promise.resolve());
  listComposioTriggers(moduleRef.get(ComposioProvider), TRIGGERS.composio.nodeType, 'slack.reaction_added');
  seeded = jest.spyOn(moduleRef.get(SdkPollingProvider), 'enable');
  registered = jest.spyOn(moduleRef.get(SdkWebhookProvider), 'enable');
  const signals = moduleRef.get(TriggerSignalsService);
  const registerInline = signals.registerInline.bind(signals);
  inlineReconciles = jest.fn((reconciled: Promise<void>) => reconciled);
  jest
    .spyOn(signals, 'registerInline')
    .mockImplementation((handler) => registerInline((workflowId) => inlineReconciles(handler(workflowId))));
  const booted = jest.spyOn(moduleRef.get(TriggerReconcilerService), 'reconcile');

  app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
  configureApp(app);
  await app.init();
  await listenOnLoopback(app);
  await settled(booted);
  booted.mockRestore();
}

// Settles once every call `spy` has had, and every call made as those settle, has settled.
async function settled(spy: jest.SpyInstance): Promise<void> {
  for (let seen = -1; seen !== spy.mock.results.length;) {
    seen = spy.mock.results.length;
    await Promise.allSettled(spy.mock.results.map((result) => result.value as unknown));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// A test's stand-ups and teardowns land before the next test starts counting them.
afterEach(() => settled(inlineReconciles));

// Stops the service, runs `whileDown` on its database as another build or a crash would leave it, and starts it again.
async function restart(whileDown: () => Promise<unknown>): Promise<void> {
  jest.restoreAllMocks();
  await app.close();
  await whileDown();
  await start();
}

async function shutdown(): Promise<void> {
  jest.restoreAllMocks();
  await app?.close();
  await db?.end();
  process.env.DATABASE_URL = ADMIN_URL;
  process.env.PGBOSS_ENABLED = 'false';
}

const workspace = async (name: string): Promise<{ org: string; production: string; staging: string }> => {
  const created = await asA(http().post('/api/orgs').send({ name })).expect(201);
  const org = created.body.id as string;
  const envs = await db.query<{ id: string; name: string }>(
    `SELECT id, lower(name) AS name FROM environments WHERE org_id = $1`,
    [org],
  );
  const envId = (named: string): string => envs.rows.find((env) => env.name === named)!.id;
  await setPlatformKey(app, { kind: 'org', orgId: org }, 'composio_api_key', 'ck_e2e_fake_key');
  return { org, production: envId('production'), staging: envId('staging') };
};

const tokenConnection = async (provider: string, status = 'active'): Promise<string> => {
  const id = randomUUID();
  const credential = app
    .get(EncryptionService)
    .encryptToken(JSON.stringify({ value: `tok-${provider}-${id}` }));
  await db.query(
    `INSERT INTO connections (id, user_id, provider, auth_type, credential, created_at, status)
     VALUES ($1, $2, $3, 'token', $4, now(), $5)`,
    [id, userA, provider, credential, status],
  );
  return id;
};

const oneClickConnection = async (provider: string): Promise<string> => {
  const connections = app.get(ConnectionsService);
  const managed = await connections.createManaged(userA, provider, `ca_slotfit_${randomUUID()}`);
  await connections.setStatus(managed.id, 'active');
  return managed.id;
};

// An account signed in with OAuth, renewed through `tokenUrl`; its token is still good for an hour.
const oauthConnection = async (provider: string, tokenUrl: string): Promise<string> => {
  const id = randomUUID();
  const encryption = app.get(EncryptionService);
  const client = {
    clientId: 'slotfit',
    clientSecret: 'slotfit-secret',
    authUrl: tokenUrl,
    tokenUrl,
    scopes: [],
  };
  await db.query(
    `INSERT INTO connections (id, user_id, provider, auth_type, credential, oauth_client, created_at, status)
     VALUES ($1, $2, $3, 'oauth2', $4, $5, now(), 'active')`,
    [
      id,
      userA,
      provider,
      encryption.encryptToken(JSON.stringify(oauthToken(3_600_000))),
      encryption.encryptToken(JSON.stringify(client)),
    ],
  );
  return id;
};

const oauthToken = (expiresInMs: number): Record<string, unknown> => ({
  access_token: 'tok-oauth-slotfit',
  token_type: 'Bearer',
  refresh_token: 'refresh-slotfit',
  expires_at: new Date(Date.now() + expiresInMs).toISOString(),
});

// A provider's token endpoint on loopback, answering every grant with `status`: a renewal, or a refusal of the refresh token.
const tokenEndpoint = async (
  status: 200 | 400,
): Promise<{ url: string; grants: () => number; close: () => Promise<void> }> => {
  let grants = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      grants += 1;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          status === 200
            ? { access_token: `renewed-${grants}`, token_type: 'Bearer', expires_in: 3600 }
            : { error: 'invalid_grant' },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/token`,
    grants: () => grants,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

// An account that serves the rail's app: a one-click one for the Composio rail, a token one for the direct ones.
const fitting = (rail: Rail): Promise<string> =>
  rail === 'composio' ? oneClickConnection(TRIGGERS.composio.app) : tokenConnection(TRIGGERS[rail].app);

const otherApp = (rail: Rail): string => (rail === 'polling' ? 'github' : 'slack');

// Written straight to the database: no reconcile is asked for, so the test asks for the one it means.
const setStatus = (connectionId: string, status: string): Promise<unknown> =>
  db.query(`UPDATE connections SET status = $2 WHERE id = $1`, [connectionId, status]);

// Writes the slot directly, as data from before slots checked the app does, without the reconcile a slot move asks for.
const putSlot = async (envId: string, appSlug: string, connectionId: string): Promise<void> => {
  await db.query(
    `INSERT INTO environment_connections (environment_id, app, connection_id) VALUES ($1, $2, $3)
     ON CONFLICT (environment_id, app) DO UPDATE SET connection_id = EXCLUDED.connection_id`,
    [envId, appSlug, connectionId],
  );
};

const breakSlot = async (rail: Rail, fault: Fault, envIds: string[]): Promise<string | null> => {
  if (fault === 'empty') return null;
  const held = fault === 'inactive' ? await fitting(rail) : await tokenConnection(otherApp(rail));
  if (fault === 'inactive') await setStatus(held, 'expired');
  for (const envId of envIds) await putSlot(envId, TRIGGERS[rail].app, held);
  return held;
};

const assignSlot = (org: string, envId: string, appSlug: string, connectionId: string): request.Test =>
  asA(
    http()
      .put(`/api/environments/${envId}/slots/${appSlug}`)
      .set('X-Org-Id', org)
      .send({ connection_id: connectionId }),
  ).expect(200);

const deploy = async (
  org: string,
  doc: Record<string, unknown>,
): Promise<{ wf: string; v1: string; created: Record<string, unknown> }> => {
  const deployed = await asA(
    http().post('/api/deploy').set('X-Org-Id', org).send({ workflow_json: doc }),
  ).expect(201);
  const wf = deployed.body.workflow_id as string;
  const versions = await asA(http().get(`/api/workflows/${wf}/versions`).set('X-Org-Id', org)).expect(200);
  return {
    wf,
    v1: (versions.body.versions as Array<{ id: string }>)[0]!.id,
    created: deployed.body as Record<string, unknown>,
  };
};

// Commit `doc` onto main and publish it, with the reconcile the publish asks for held back, as a busy queue holds it.
const publishUnreconciled = async (org: string, wf: string, doc: Record<string, unknown>): Promise<void> => {
  const versions = await asA(http().get(`/api/workflows/${wf}/versions`).set('X-Org-Id', org)).expect(200);
  const head = (versions.body.versions as Array<{ id: string; version_number: number }>).reduce((a, b) =>
    b.version_number > a.version_number ? b : a,
  );
  const held = jest.spyOn(app.get(TriggerReconcilerService), 'reconcile').mockResolvedValue();
  try {
    await asA(
      http()
        .post(`/api/workflows/${wf}/commit`)
        .set('X-Org-Id', org)
        .send({ workflow_ir: doc, commit_message: 'change the trigger', base_version_id: head.id }),
    ).expect(201);
    await asA(http().post(`/api/workflows/${wf}/publish`).set('X-Org-Id', org).send({})).expect(201);
  } finally {
    held.mockRestore();
  }
};

// Commit `doc` onto main, publish it and converge.
const publish = async (org: string, wf: string, doc: Record<string, unknown>): Promise<void> => {
  const versions = await asA(http().get(`/api/workflows/${wf}/versions`).set('X-Org-Id', org)).expect(200);
  const head = (versions.body.versions as Array<{ id: string; version_number: number }>).reduce((a, b) =>
    b.version_number > a.version_number ? b : a,
  );
  await asA(
    http()
      .post(`/api/workflows/${wf}/commit`)
      .set('X-Org-Id', org)
      .send({ workflow_ir: doc, commit_message: 'change the trigger', base_version_id: head.id }),
  ).expect(201);
  await asA(http().post(`/api/workflows/${wf}/publish`).set('X-Org-Id', org).send({})).expect(201);
  await reconcile(wf);
};

// The webhook deletes still to be made for a workflow, and why each waits.
const pendingDeletes = async (wfId: string): Promise<Array<{ hook: string; last_error: string | null }>> =>
  (
    await db.query<{ hook: string; last_error: string | null }>(
      `SELECT webhook -> 'registration' ->> 'subscriptionId' AS hook, last_error
         FROM trigger_retired_webhooks WHERE workflow_id = $1 ORDER BY created_at`,
      [wfId],
    )
  ).rows;

// What the workflow overview reads for a trigger's health.
const shownOn = async (org: string, wfId: string, envId: string): Promise<Record<string, unknown>> => {
  const health = await asA(
    http().get(`/api/triggers/activations?workflow_id=${wfId}`).set('X-Org-Id', org),
  ).expect(200);
  return (health.body.activations as Array<Record<string, unknown>>).find((a) => a.environment_id === envId)!;
};

const activation = async (wfId: string, envId: string): Promise<ActivationRow> => {
  const rows = await db.query<ActivationRow>(
    `SELECT id, connection_id, trigger_type, props, held, last_error, last_polled_at, composio_trigger_instance_id,
            materialized
       FROM runtime_trigger_activations WHERE workflow_id = $1 AND environment_id = $2`,
    [wfId, envId],
  );
  expect(rows.rows).toHaveLength(1);
  return rows.rows[0]!;
};

// The intake URL an activation's webhook is registered at, as its row records it.
const webhookUrlOf = async (activationId: string): Promise<string | null> =>
  (
    await db.query<{ webhook_url: string | null }>(
      `SELECT webhook_url FROM runtime_trigger_activations WHERE id = $1`,
      [activationId],
    )
  ).rows[0]!.webhook_url;

// The activation's cursors and registration, as stored.
const storeOf = async (activationId: string): Promise<Record<string, unknown>> => {
  const rows = await db.query<{ key: string; value: unknown }>(
    `SELECT key, value FROM runtime_activation_store WHERE activation_id = $1 ORDER BY key`,
    [activationId],
  );
  return Object.fromEntries(rows.rows.map((row) => [row.key, row.value]));
};

// Every call made at an app to stand a trigger up, whatever account it named.
const standUps = (): number =>
  subscribed.mock.calls.length + seeded.mock.calls.length + registered.mock.calls.length;

// Every call made at an app to take a trigger down.
const teardowns = (): number => unsubscribed.mock.calls.length + stripeDeletes.length;

// How often the rail was asked to stand a trigger up as this account.
const standUpsAs = async (rail: Rail, connectionId: string | null): Promise<number> => {
  if (connectionId === null) return 0;
  const byAuth = (spy: jest.SpyInstance): number =>
    spy.mock.calls.filter(
      (call) =>
        (call[call.length - 1] as { auth: { connectionId?: string } | null }).auth?.connectionId ===
        connectionId,
    ).length;
  if (rail === 'polling') return byAuth(seeded);
  if (rail === 'webhook') return byAuth(registered);
  const account = (await app.get(ConnectionsService).managedRef(userA, connectionId))?.connectedAccountId;
  return subscribed.mock.calls.filter(
    (call) => account && (call[1] as { connectedAccountId: string }).connectedAccountId === account,
  ).length;
};

// The runs a trigger started, by a poll or a delivery.
const triggerRuns = async (wfId: string): Promise<string[]> =>
  (
    await db.query<{ run_id: string }>(
      `SELECT run_id FROM runtime_runs WHERE workflow_id = $1 AND source IN ('trigger', 'webhook') ORDER BY started_at`,
      [wfId],
    )
  ).rows.map((row) => row.run_id);

// A delivery from what a live trigger set up at its app: an event on its Composio subscription, or a signed Stripe event at its intake.
const deliver = async (
  rail: Exclude<Rail, 'polling'>,
  wfId: string,
  live: ActivationRow,
  id: string,
  stripeEvent = 'customer.created',
  environment = 'production',
  answered = 202,
): Promise<Record<string, unknown>> => {
  if (rail === 'composio') {
    const sent = await http()
      .post('/api/hooks/composio')
      .set('Content-Type', 'application/json')
      .set('webhook-id', `msg_${id}`)
      .send({ metadata: { trigger_id: live.composio_trigger_instance_id }, data: { id } })
      .expect(202);
    return sent.body as Record<string, unknown>;
  }
  const record = (await storeOf(live.id))['webhook.registration'] as {
    registration: { signingSecret: string };
  };
  const raw = JSON.stringify({
    id: `evt_${id}`,
    object: 'event',
    type: stripeEvent,
    created: 1700000000,
    livemode: false,
    data: { object: { id } },
  });
  const t = '1700000000';
  const signature = createHmac('sha256', record.registration.signingSecret)
    .update(`${t}.${raw}`)
    .digest('hex');
  const sent = await http()
    .post(`/api/hooks/${wfId}/${environment}`)
    .set('Content-Type', 'application/json')
    .set('stripe-signature', `t=${t},v1=${signature}`)
    .send(raw)
    .expect(answered);
  return sent.body as Record<string, unknown>;
};

const said = async (runId: string): Promise<unknown> => {
  let run: Record<string, unknown> = {};
  for (let i = 0; i < 50; i++) {
    run = (await asA(http().get(`/api/runs/${runId}`)).expect(200)).body as Record<string, unknown>;
    if (run.status === 'completed' || run.status === 'error') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return (run.outputs as Record<string, unknown> | undefined)?.say;
};

// Waits, without asking for a reconcile, until `check` passes; fails with its last failure past the bound.
const eventually = async (check: () => Promise<void>, withinMs = 5_000): Promise<void> => {
  const deadline = Date.now() + withinMs;
  for (;;) {
    try {
      await check();
      return;
    } catch (err) {
      if (Date.now() > deadline) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
};

// Waits until `count` statements naming `table` wait on a lock.
const lockWaiters = (count: number, table: string): Promise<void> =>
  eventually(async () => {
    const waiting = await db.query<{ n: string }>(
      `SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE $1`,
      [`%${table}%`],
    );
    expect(Number(waiting.rows[0]!.n)).toBe(count);
  });

// Parks every reconcile at a gate until `release`, recording the workflow each was for.
const parkReconciles = (): {
  started: (wfId: string) => number;
  release: () => void;
  restore: () => void;
} => {
  const reconciler = app.get(TriggerReconcilerService);
  const reconcileNow = reconciler.reconcile.bind(reconciler);
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const started: string[] = [];
  const parked = jest
    .spyOn(reconciler, 'reconcile')
    .mockImplementation(async (wfId: string, opts?: { selfHeal?: boolean }) => {
      started.push(wfId);
      await gate;
      return reconcileNow(wfId, opts);
    });
  return {
    started: (wfId) => started.filter((id) => id === wfId).length,
    release: () => release(),
    restore: () => {
      release();
      parked.mockRestore();
    },
  };
};

// Parks the next read of which version `wfId` runs, as an intake makes it after reading its activation, until `release`.
const parkPointerRead = (
  wfId: string,
): { reached: Promise<void>; release: () => void; restore: () => void } => {
  const pointers = app.get(EnvPointersService);
  const readNow = pointers.resolveVersionIdForEnv.bind(pointers);
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let arrive = (): void => undefined;
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  let armed = true;
  const parked = jest.spyOn(pointers, 'resolveVersionIdForEnv').mockImplementation(async (em, wf, env) => {
    if (armed && wf.id === wfId) {
      armed = false;
      arrive();
      await gate;
    }
    return readNow(em, wf, env);
  });
  return {
    reached,
    release: () => release(),
    restore: () => {
      release();
      parked.mockRestore();
    },
  };
};

// Parks the next read of activation `activationId`'s row, as a Composio delivery makes it to decide what it records, until `release`.
const parkActivationRead = (
  activationId: string,
): { reached: Promise<void>; release: () => void; restore: () => void } => {
  const manager = app.get(DataSource).manager;
  const findNow = manager.findOne.bind(manager) as (entity: unknown, options: unknown) => Promise<unknown>;
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let arrive = (): void => undefined;
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  let armed = true;
  const parked = jest.spyOn(manager, 'findOne').mockImplementation((async (
    entity: unknown,
    options: { where?: { id?: unknown } },
  ) => {
    const found = await findNow(entity, options);
    if (armed && entity === RuntimeTriggerActivationEntity && options.where?.id === activationId) {
      armed = false;
      arrive();
      await gate;
    }
    return found;
  }) as unknown as typeof manager.findOne);
  return {
    reached,
    release: () => release(),
    restore: () => {
      release();
      parked.mockRestore();
    },
  };
};

// Statements waiting on an advisory lock.
const advisoryWaits = async (): Promise<number> =>
  Number(
    (
      await db.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
      )
    ).rows[0]!.n,
  );

// Whether a session holds activation `activationId`'s lock, as a reconcile takes it.
const activationLocked = async (activationId: string): Promise<boolean> =>
  (
    await db.query<{ locked: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database
          WHERE d.datname = current_database() AND l.locktype = 'advisory' AND l.granted
            AND l.classid = $2 AND l.objid = hashtext($1)::oid AND l.objsubid = 2) AS locked`,
      [activationId, ACTIVATION_LOCK_SPACE],
    )
  ).rows[0]!.locked;

// A Composio event on a live trigger's subscription, its answer awaited by the caller.
const composioEvent = (live: ActivationRow, id: string): Promise<request.Response> =>
  http()
    .post('/api/hooks/composio')
    .set('Content-Type', 'application/json')
    .set('webhook-id', `msg_${id}`)
    .send({ metadata: { trigger_id: live.composio_trigger_instance_id }, data: { id } })
    .then((res) => res);

// A push GitHub signs with the secret its hook was registered with, at a production intake.
const push = async (wfId: string, secret: string, after: string): Promise<Record<string, unknown>> => {
  const raw = JSON.stringify({
    ref: 'refs/heads/main',
    before: '0',
    after,
    repository: { full_name: 'acme/held' },
    commits: [],
  });
  const sent = await http()
    .post(`/api/hooks/${wfId}/production`)
    .set('Content-Type', 'application/json')
    .set('x-github-event', 'push')
    .set('x-github-delivery', after)
    .set('x-hub-signature-256', `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`)
    .send(raw)
    .expect(202);
  return sent.body as Record<string, unknown>;
};

// A live trigger on `rail` in a workspace of its own, its production slot holding a fitting account.
const liveTrigger = async (
  rail: Rail,
  label: string,
): Promise<{ org: string; production: string; account: string; wf: string; live: ActivationRow }> => {
  const { app: appSlug, name, nodeType, props } = TRIGGERS[rail];
  const { org, production } = await workspace(`${label} ${rail}`);
  const account = await fitting(rail);
  await assignSlot(org, production, appSlug, account);
  const { wf, created } = await deploy(org, triggerDoc(nodeType, name, props));
  expect(created).toMatchObject({ is_live: true, activated: true, activation_error: null });
  const live = await activation(wf, production);
  expect(live).toMatchObject({ connection_id: account, held: false, last_error: null });
  expect(await standUpsAs(rail, account)).toBe(1);
  return { org, production, account, wf, live };
};

const RAILS: Rail[] = ['composio', 'polling', 'webhook'];
// What Test answers for each rail's account: the polled one's app can't be asked.
const ANSWER: Record<Rail, object> = {
  composio: { ok: true },
  polling: { ok: false, unchecked: true },
  webhook: { ok: true },
};
const FAULTS: Fault[] = ['empty', 'inactive', 'wrong_app'];

// The call each rail stands a trigger up with, and the stand-ups that can fail.
const STAND_UP: Record<Rail, () => jest.SpyInstance> = {
  composio: () => subscribed,
  polling: () => seeded,
  webhook: () => registered,
};
const STAND_UPS = ['its first stand-up', "its change's stand-up"];

// Constitution #11: a trigger listens as its slot only while #18's slot half says the slot serves it, at a promote and at a stand-up.
describe('an app trigger listens only as a slot that serves it (e2e, isolated DB, fake providers)', () => {
  beforeAll(() => boot(false), 30_000);
  afterAll(shutdown);

  const NAMINGS = ['names an account', 'names none'];
  const CASES: Array<[Rail, string, Fault]> = RAILS.flatMap((rail) =>
    NAMINGS.flatMap((naming) => FAULTS.map((fault): [Rail, string, Fault] => [rail, naming, fault])),
  );

  it.each(CASES)(
    'a %s trigger that %s is refused by promote, publish and restore while its slot is %s, and passes once the slot serves it',
    async (rail, naming, fault) => {
      const { app: appSlug, name, nodeType, props } = TRIGGERS[rail];
      const { org, production, staging } = await workspace(`refuse ${rail} ${naming} ${fault}`);
      const named = naming === 'names an account' ? { connectionId: await fitting(rail) } : {};
      await breakSlot(rail, fault, [production, staging]);
      const { wf, v1 } = await deploy(org, triggerDoc(nodeType, name, { ...props, ...named }));
      const expected = REFUSED[fault];
      const refusedNode = { node_id: 'watch', node_name: name, app: appSlug, reason: expected.reason };

      const promoted = await asA(
        http()
          .post(`/api/workflows/${wf}/promote`)
          .set('X-Org-Id', org)
          .send({ environment: 'staging', version_id: v1 }),
      ).expect(428);
      expect(promoted.body).toMatchObject({
        detail: expected.promote('staging', appSlug, name),
        code: expected.code,
        environment: 'staging',
        apps: [appSlug],
        steps: [],
        triggers: [refusedNode],
      });
      for (const door of ['publish', 'restore']) {
        const refused = await asA(
          http().post(`/api/workflows/${wf}/${door}`).set('X-Org-Id', org).send({ version_number: 1 }),
        ).expect(428);
        expect(refused.body).toMatchObject({
          detail: expected.promote('production', appSlug, name),
          code: expected.code,
          triggers: [refusedNode],
        });
      }
      const pointers = await db.query(
        `SELECT 1 FROM workflow_env_pointers WHERE workflow_id = $1 AND environment_id = $2`,
        [wf, staging],
      );
      expect(pointers.rows).toHaveLength(0);

      const serving = await fitting(rail);
      await assignSlot(org, staging, appSlug, serving);
      await assignSlot(org, production, appSlug, serving);
      await asA(
        http()
          .post(`/api/workflows/${wf}/promote`)
          .set('X-Org-Id', org)
          .send({ environment: 'staging', version_id: v1 }),
      ).expect(201);
      await asA(
        http().post(`/api/workflows/${wf}/publish`).set('X-Org-Id', org).send({ version_number: 1 }),
      ).expect(201);
    },
  );

  it('a held-back trigger that lost its reason is given it again, written once', async () => {
    const { app: appSlug, nodeType, props } = TRIGGERS.polling;
    const { org, production } = await workspace('reconcile lost reason');
    const { wf } = await deploy(org, triggerDoc(nodeType, 'Lost reason', props));
    await db.query(`UPDATE runtime_trigger_activations SET last_error = NULL WHERE workflow_id = $1`, [wf]);
    await reconcile(wf);

    const stored = await activation(wf, production);
    expect(stored.last_error).toBe(LAST_ERROR.empty('production', appSlug));
    const updated = async (): Promise<unknown> =>
      (await db.query(`SELECT updated_at FROM runtime_trigger_activations WHERE id = $1`, [stored.id]))
        .rows[0];
    const before = await updated();
    await reconcile(wf);
    expect(await updated()).toEqual(before);
  });

  it.each(RAILS.flatMap((rail) => FAULTS.map((fault): [Rail, Fault] => [rail, fault])))(
    'a %s trigger whose slot is %s is not stood up, asking nothing of any app, says why on its activation, and stands up once a slot move serves it',
    async (rail, fault) => {
      const { app: appSlug, name, nodeType, props } = TRIGGERS[rail];
      const { org, production } = await workspace(`reconcile ${rail} ${fault}`);
      await breakSlot(rail, fault, [production]);
      const refusal = LAST_ERROR[fault]('production', appSlug, otherApp(rail));
      const before = standUps();
      const { wf, created } = await deploy(org, triggerDoc(nodeType, name, props));
      expect(created).toMatchObject({ is_live: true, activated: false, activation_error: refusal });

      const held = await activation(wf, production);
      expect(held).toMatchObject({
        connection_id: null,
        held: false,
        composio_trigger_instance_id: null,
        last_error: refusal,
        materialized: { connection: null },
      });
      expect(await storeOf(held.id)).toEqual({});
      await reconcile(wf);
      expect(await activation(wf, production)).toMatchObject({ id: held.id, last_error: refusal });
      expect(standUps()).toBe(before);
      expect(await shownOn(org, wf, production)).toMatchObject({
        held_back_by_slot: true,
        listening: false,
        last_error: refusal,
      });

      const serving = await fitting(rail);
      await assignSlot(org, production, appSlug, serving);
      await reconcile(wf);

      const live = await activation(wf, production);
      expect(live).toMatchObject({
        id: held.id,
        connection_id: serving,
        last_error: null,
        materialized: { connection: { connectionId: serving } },
      });
      expect(await standUpsAs(rail, serving)).toBe(1);
      expect(standUps()).toBe(before + 1);
      expect(await shownOn(org, wf, production)).toMatchObject({
        held_back_by_slot: false,
        last_error: null,
      });
    },
  );

  it.each(RAILS)(
    'a live %s trigger whose account stops being active is held as it was stood up — never polled, nothing asked of its app — and picks up where it left off once the account is active again',
    async (rail) => {
      const { org, production, account, wf, live } = await liveTrigger(rail, 'held');
      const store = await storeOf(live.id);
      if (rail !== 'composio') expect(store).not.toEqual({});
      const refusal = HELD('production', rail);
      const listsAs = (): number => channelLists.filter((headers) => headers.includes(account)).length;
      const [calledUp, calledDown, lists] = [standUps(), teardowns(), listsAs()];
      if (rail === 'polling') expect(lists).toBeGreaterThan(0);

      await setStatus(account, 'expired');
      await reconcile(wf);
      await reconcile(wf, { selfHeal: true });

      expect(await activation(wf, production)).toEqual({
        ...live,
        held: true,
        last_error: refusal,
      });
      expect(await storeOf(live.id)).toEqual(store);
      expect(await shownOn(org, wf, production)).toMatchObject({
        held_back_by_slot: true,
        listening: rail !== 'polling',
        last_error: refusal,
      });

      slackChannels.push({ id: `C_NEW_${rail}`, name: `new-${rail}` });
      await poll();
      expect(await activation(wf, production)).toMatchObject({
        held: true,
        last_polled_at: null,
        last_error: refusal,
      });
      expect(listsAs()).toBe(lists);

      if (rail !== 'polling') {
        // A delivery the app still sends fires, and the trigger stays held for the reason it was.
        expect(await deliver(rail, wf, live, `D_HELD_${rail}`)).toMatchObject({ fired: 1 });
        await eventually(async () => expect(await triggerRuns(wf)).toHaveLength(1));
        expect(await activation(wf, production)).toMatchObject({ held: true, last_error: refusal });
      }
      if (rail === 'composio') {
        // One that fails to fire leaves the hold's reason, which names the fix, in place.
        jest.spyOn(app.get(RuntimeCompiler), 'compile').mockImplementationOnce(() => {
          throw new Error('the version does not compile');
        });
        expect(await deliver(rail, wf, live, 'D_HELD_UNFIRED')).toMatchObject({ fired: 0 });
        expect(await activation(wf, production)).toMatchObject({ held: true, last_error: refusal });
      }
      expect([standUps(), teardowns()]).toEqual([calledUp, calledDown]);

      await setStatus(account, 'active');
      await reconcile(wf);

      expect(await activation(wf, production)).toMatchObject({
        id: live.id,
        connection_id: account,
        held: false,
        last_error: null,
        composio_trigger_instance_id: live.composio_trigger_instance_id,
        materialized: live.materialized,
      });
      expect(await storeOf(live.id)).toMatchObject(store);
      expect([standUps(), teardowns()]).toEqual([calledUp, calledDown]);
      expect(await shownOn(org, wf, production)).toMatchObject({
        held_back_by_slot: false,
        listening: true,
        last_error: null,
      });

      if (rail === 'polling') {
        // The kept cursor never saw the channel made while it was held, so the first poll fires it.
        await poll();
        const runs = await triggerRuns(wf);
        expect(runs).toHaveLength(1);
        expect(await said(runs[0]!)).toBe('fired C_NEW_polling');
      }
    },
  );

  it('a held Composio trigger, which Composio pauses with its account, reads as not listening once an hour has brought no event, and as held again with the next one', async () => {
    const { org, production, account, wf, live } = await liveTrigger('composio', 'paused at Composio');
    await setStatus(account, 'expired');
    await reconcile(wf);
    const trouble = async () => (await shownOn(org, wf, production)).trouble;
    expect(await trouble()).toMatchObject({ kind: 'held', fix: 'account', lasting: false });
    await db.query(
      `UPDATE runtime_trigger_activations SET fault = fault || jsonb_build_object('since', $2::text) WHERE workflow_id = $1`,
      [wf, new Date(Date.now() - 3_600_000).toISOString()],
    );
    expect(await trouble()).toMatchObject({ kind: 'not_listening', fix: 'account', lasting: true });
    expect(await deliver('composio', wf, live, 'D_AFTER_AN_HOUR')).toMatchObject({ fired: 1 });
    expect(await trouble()).toMatchObject({ kind: 'held', fix: 'account', lasting: false });
  });

  const LAPSES = [
    'a check finds its credential unreadable',
    'its OAuth token lapses with no way to renew it',
    'its provider refuses to renew its lapsed OAuth token',
  ] as const;

  it.each(LAPSES)(
    'a live webhook whose account stops being active because %s is held, and what its app sends still starts runs, verified without that account',
    async (lapse) => {
      const tokens = await tokenEndpoint(400);
      try {
        const { app: appSlug, name, nodeType, props } = TRIGGERS.webhook;
        const { org, production } = await workspace(`lapses: ${lapse}`);
        const byToken = lapse === LAPSES[0];
        const account = byToken ? await tokenConnection(appSlug) : await oauthConnection(appSlug, tokens.url);
        await assignSlot(org, production, appSlug, account);
        const { wf } = await deploy(org, triggerDoc(nodeType, name, props));
        const held = HELD('production', 'webhook', false, byToken ? 'unreadable' : 'ended');
        const live = await activation(wf, production);
        expect(live).toMatchObject({ connection_id: account, held: false, last_error: null });

        const lapsed = { ...oauthToken(-60_000), ...(lapse === LAPSES[1] ? { refresh_token: null } : {}) };
        const credential = byToken ? '' : app.get(EncryptionService).encryptToken(JSON.stringify(lapsed));
        await db.query(`UPDATE connections SET credential = $2 WHERE id = $1`, [account, credential]);
        // Its intake asks nothing of the account, so a delivery fires before any check finds it lapsed.
        expect(await deliver('webhook', wf, live, `D_LAPSED_${lapse}`)).toMatchObject({ fired: 1 });
        expect(tokens.grants()).toBe(0);

        const checked = await asA(http().post(`/api/connections/${account}/test`)).expect(200);
        expect(checked.body).toMatchObject({ ok: false, status: byToken ? 'failed' : 'expired' });
        const grants = tokens.grants();
        await eventually(async () =>
          expect(await activation(wf, production)).toMatchObject({
            held: true,
            last_error: held,
          }),
        );
        expect(await shownOn(org, wf, production)).toMatchObject({
          held_back_by_slot: true,
          listening: true,
          last_error: held,
        });

        for (const n of [1, 2]) {
          expect(await deliver('webhook', wf, live, `D_HELD_${n}_${lapse}`)).toMatchObject({ fired: 1 });
        }
        await eventually(async () => expect(await triggerRuns(wf)).toHaveLength(3));
        expect(tokens.grants()).toBe(grants);
        expect(await activation(wf, production)).toMatchObject({
          held: true,
          last_error: held,
        });
      } finally {
        await tokens.close();
      }
    },
  );

  it('a poll that finds its account ended says so in its own words, and the trigger is then held', async () => {
    const tokens = await tokenEndpoint(400);
    try {
      const { app: appSlug, name, nodeType, props } = TRIGGERS.polling;
      const { org, production } = await workspace('ends at a poll');
      const account = await oauthConnection(appSlug, tokens.url);
      await assignSlot(org, production, appSlug, account);
      const { wf } = await deploy(org, triggerDoc(nodeType, name, props));
      expect(await activation(wf, production)).toMatchObject({ connection_id: account, last_error: null });
      const lapsed = app.get(EncryptionService).encryptToken(JSON.stringify(oauthToken(-60_000)));
      await db.query(`UPDATE connections SET credential = $2 WHERE id = $1`, [account, lapsed]);

      const written: Array<string | null | undefined> = [];
      const update = jest.spyOn(app.get(DataSource).manager, 'update');
      try {
        await poll();
        for (const [entity, , values] of update.mock.calls) {
          if (entity === RuntimeTriggerActivationEntity) {
            written.push((values as { lastError?: string | null }).lastError);
          }
        }
      } finally {
        update.mockRestore();
      }
      expect(tokens.grants()).toBe(1);
      expect(written).toContain(
        `This ${appNamed(appSlug)} account isn't active — its owner tests it under Integrations once it works again, or reconnects it there`,
      );
      await eventually(async () =>
        expect(await activation(wf, production)).toMatchObject({
          held: true,
          last_error: HELD('production', 'polling', false, 'ended'),
        }),
      );
    } finally {
      await tokens.close();
    }
  });

  it('a held ClickUp webhook, whose trigger reads the task each delivery names, still starts a run for each, reading with no credential while its account is not active', async () => {
    const name = 'On a new task';
    const { org, production } = await workspace('held clickup');
    const account = await tokenConnection('clickup');
    await assignSlot(org, production, 'clickup', account);
    const { wf } = await deploy(org, triggerDoc('clickup.new_task', name, { teamId: 'T_SLOTFIT' }));
    const live = await activation(wf, production);
    expect(live).toMatchObject({ connection_id: account, held: false, last_error: null });
    const record = (await storeOf(live.id))['webhook.registration'] as {
      registration: { signingSecret: string };
    };
    const created = async (taskId: string): Promise<Record<string, unknown>> => {
      const raw = JSON.stringify({ event: 'taskCreated', task_id: taskId, webhook_id: 'cu_slotfit' });
      const sent = await http()
        .post(`/api/hooks/${wf}/production`)
        .set('Content-Type', 'application/json')
        .set('x-signature', createHmac('sha256', record.registration.signingSecret).update(raw).digest('hex'))
        .send(raw)
        .expect(202);
      return sent.body as Record<string, unknown>;
    };
    const reads = clickupTaskReads.length;
    expect(await created('T_LIVE')).toMatchObject({ fired: 1 });
    expect(clickupTaskReads.slice(reads)).toEqual([`tok-clickup-${account}`]);

    await db.query(`UPDATE connections SET credential = '' WHERE id = $1`, [account]);
    const checked = await asA(http().post(`/api/connections/${account}/test`)).expect(200);
    expect(checked.body).toMatchObject({ ok: false, status: 'failed' });
    await eventually(async () =>
      expect(await activation(wf, production)).toMatchObject({
        held: true,
        last_error: HELD_AS('production', 'clickup', FIRES, 'unreadable'),
      }),
    );
    expect(await shownOn(org, wf, production)).toMatchObject({ held_back_by_slot: true, listening: true });

    expect(await created('T_HELD')).toMatchObject({ fired: 1 });
    expect(clickupTaskReads.slice(reads)).toEqual([`tok-clickup-${account}`, '']);
    await eventually(async () => expect(await triggerRuns(wf)).toHaveLength(2));
  });

  it.each(RAILS)(
    'a live %s trigger whose slot moves to another account that is not active is torn down and held back, as an emptied slot tears one down',
    async (rail) => {
      const { app: appSlug } = TRIGGERS[rail];
      const { org, production, account, wf, live } = await liveTrigger(rail, 'moved');
      const [calledUp, calledDown] = [standUps(), teardowns()];

      const other = await fitting(rail);
      await setStatus(other, 'expired');
      await assignSlot(org, production, appSlug, other);
      await reconcile(wf);

      expect(await activation(wf, production)).toMatchObject({
        id: live.id,
        connection_id: null,
        held: false,
        composio_trigger_instance_id: null,
        last_error: LAST_ERROR.inactive('production', appSlug),
        materialized: { connection: null },
      });
      expect(await storeOf(live.id)).toEqual({});
      expect(standUps()).toBe(calledUp);
      expect(teardowns()).toBe(calledDown + (rail === 'polling' ? 0 : 1));
      expect(await standUpsAs(rail, account)).toBe(1);
    },
  );

  it.each(RAILS)(
    'a change to a held %s trigger that its app must be asked about waits, holding what is live and saying it starts no run, and is made once the account is active again',
    async (rail) => {
      const { name, changed } = TRIGGERS[rail];
      const { org, production, account, wf, live } = await liveTrigger(rail, 'waits');
      const store = await storeOf(live.id);
      await publishUnreconciled(org, wf, triggerDoc(changed.nodeType, name, changed.props));
      const [calledUp, calledDown] = [standUps(), teardowns()];

      await setStatus(account, 'expired');
      await reconcile(wf);

      const waiting = HELD('production', rail, true);
      expect(await activation(wf, production)).toEqual({ ...live, held: true, last_error: waiting });
      expect(await storeOf(live.id)).toEqual(store);
      expect([standUps(), teardowns()]).toEqual([calledUp, calledDown]);
      expect(await shownOn(org, wf, production)).toMatchObject({
        held_back_by_slot: true,
        listening: false,
        last_error: waiting,
      });
      if (rail === 'polling') {
        slackChannels.push({ id: 'C_WAITED', name: 'made-while-a-change-waited' });
      } else {
        // What the old trigger's app still sends is for the old trigger, never the version waiting to replace it.
        const delivered = await deliver(rail, wf, live, `D_OLD_${rail}`, 'charge.succeeded');
        expect(delivered).toMatchObject({ fired: 0 });
        expect(await triggerRuns(wf)).toEqual([]);
        expect(await activation(wf, production)).toMatchObject({ held: true, last_error: waiting });
      }

      await setStatus(account, 'active');
      await reconcile(wf);

      expect(await activation(wf, production)).toMatchObject({
        id: live.id,
        connection_id: account,
        trigger_type: changed.nodeType,
        props: changed.props,
        held: false,
        last_error: null,
        materialized: { connection: { connectionId: account }, props: changed.props },
      });
      expect(await standUpsAs(rail, account)).toBe(2);
      expect(teardowns()).toBe(calledDown + (rail === 'polling' ? 0 : 1));
      if (rail === 'polling') {
        // It started afresh: the channel made while its change waited is behind it, as the reason said.
        const listsAs = (): number => channelLists.filter((headers) => headers.includes(account)).length;
        const lists = listsAs();
        await poll();
        expect(listsAs()).toBeGreaterThan(lists);
        expect(await triggerRuns(wf)).toEqual([]);
      }
    },
  );

  it('a held webhook whose intake URL a new public base URL moves still starts a run for each delivery that reaches the service at its old URL, saying its move waits and reading as held, and moves once the account is active again', async () => {
    const { app: appSlug } = TRIGGERS.webhook;
    const { org, production, account, wf, live } = await liveTrigger('webhook', 'base moves');
    const store = await storeOf(live.id);
    const hook = (store['webhook.registration'] as { registration: { subscriptionId: string } }).registration
      .subscriptionId;
    await setStatus(account, 'expired');
    await reconcile(wf);
    expect(await activation(wf, production)).toMatchObject({
      held: true,
      last_error: HELD('production', 'webhook'),
    });
    const [calledUp, calledDown] = [standUps(), teardowns()];
    const registeredAt = await webhookUrlOf(live.id);
    expect(registeredAt).toMatch(new RegExp(`/api/hooks/${wf}/production$`));

    const env = app.get<ConfigService<{ env: EnvConfig }, true>>(ConfigService).get('env', { infer: true });
    const previous = env.publicBaseUrl;
    env.publicBaseUrl = 'https://new-tunnel.example.com';
    try {
      await reconcile(wf);
      const moving = HELD_AS('production', appSlug, MOVES(appSlug));
      expect(await activation(wf, production)).toEqual({ ...live, held: true, last_error: moving });
      expect(await webhookUrlOf(live.id)).toBe(registeredAt);
      expect(await storeOf(live.id)).toEqual(store);
      expect([standUps(), teardowns()]).toEqual([calledUp, calledDown]);
      expect(await shownOn(org, wf, production)).toMatchObject({
        held_back_by_slot: true,
        listening: true,
        last_error: moving,
      });

      // The intake routes by path alone, so a delivery the old host still forwards there fires.
      expect(await deliver('webhook', wf, live, 'D_OLD_BASE')).toMatchObject({ fired: 1 });
      await eventually(async () => expect(await triggerRuns(wf)).toHaveLength(1));
      expect(await said((await triggerRuns(wf))[0]!)).toMatch(/^fired /);
      expect(await activation(wf, production)).toMatchObject({ held: true, last_error: moving });
      expect([standUps(), teardowns()]).toEqual([calledUp, calledDown]);

      await setStatus(account, 'active');
      await reconcile(wf);
      expect(await webhookUrlOf(live.id)).toBe(`https://new-tunnel.example.com/api/hooks/${wf}/production`);
      expect(stripeEndpoints.has(hook)).toBe(false);
      expect(await shownOn(org, wf, production)).toMatchObject({
        held_back_by_slot: false,
        listening: true,
        last_error: null,
      });
    } finally {
      env.publicBaseUrl = previous;
    }
  });

  it('a held webhook whose environment was renamed while its account was still active waits at its old URL, which serves nothing, saying it starts no run and reading as not listening, and moves once the account is active again', async () => {
    const { app: appSlug, name, nodeType, props } = TRIGGERS.webhook;
    const { org, staging } = await workspace('renamed then held');
    const account = await fitting('webhook');
    await assignSlot(org, staging, appSlug, account);
    const { wf, v1 } = await deploy(org, triggerDoc(nodeType, name, props));
    await asA(
      http()
        .post(`/api/workflows/${wf}/promote`)
        .set('X-Org-Id', org)
        .send({ environment: 'staging', version_id: v1 }),
    ).expect(201);
    await reconcile(wf);
    const live = await activation(wf, staging);
    expect(live).toMatchObject({ connection_id: account, last_error: null });
    const hook = (
      (await storeOf(live.id))['webhook.registration'] as { registration: { subscriptionId: string } }
    ).registration.subscriptionId;

    // The rename passes while the account is active, and its reconcile runs only once the account no longer is.
    const parked = parkReconciles();
    try {
      await asA(
        http().patch(`/api/environments/${staging}`).set('X-Org-Id', org).send({ name: 'preview' }),
      ).expect(200);
      await setStatus(account, 'expired');
    } finally {
      parked.restore();
    }
    await reconcile(wf);

    const waiting = HELD('preview', 'webhook', true);
    expect(await activation(wf, staging)).toMatchObject({ id: live.id, held: true, last_error: waiting });
    expect(await webhookUrlOf(live.id)).toMatch(new RegExp(`/api/hooks/${wf}/staging$`));
    expect(await shownOn(org, wf, staging)).toMatchObject({
      environment: 'preview',
      held_back_by_slot: true,
      listening: false,
      last_error: waiting,
    });
    expect(
      await deliver('webhook', wf, live, 'D_OLD_NAME', 'customer.created', 'staging', 404),
    ).toMatchObject({ detail: 'Webhook not found' });
    expect(await triggerRuns(wf)).toEqual([]);

    await setStatus(account, 'active');
    await reconcile(wf);
    expect(await webhookUrlOf(live.id)).toMatch(new RegExp(`/api/hooks/${wf}/preview$`));
    expect(stripeEndpoints.has(hook)).toBe(false);
    expect(await shownOn(org, wf, staging)).toMatchObject({ held_back_by_slot: false, listening: true });
  });

  it.each(RAILS.flatMap((rail) => STAND_UPS.map((which): [Rail, string] => [rail, which])))(
    'a %s trigger whose account stops being active after %s failed is held back with the refusal, never held, and stands up once the account is active again',
    async (rail, which) => {
      const { app: appSlug, name, nodeType, props, changed } = TRIGGERS[rail];
      const { org, production } = await workspace(`never finished ${rail} ${which}`);
      const account = await fitting(rail);
      await assignSlot(org, production, appSlug, account);
      const refused = `${appSlug} refused the stand-up`;
      const failNextStandUp = (): void => {
        STAND_UP[rail]().mockRejectedValueOnce(new Error(refused));
      };
      let wf: string;
      if (which === 'its first stand-up') {
        failNextStandUp();
        ({ wf } = await deploy(org, triggerDoc(nodeType, name, props)));
      } else {
        ({ wf } = await deploy(org, triggerDoc(nodeType, name, props)));
        await publishUnreconciled(org, wf, triggerDoc(changed.nodeType, name, changed.props));
        failNextStandUp();
        await reconcile(wf);
      }
      const failed = await activation(wf, production);
      expect(failed).toMatchObject({
        connection_id: account,
        held: false,
        composio_trigger_instance_id: null,
        last_error: refused,
      });
      if (which === "its change's stand-up") {
        // What was live is torn down, and the row still records it as the last thing stood up.
        expect(failed).toMatchObject({
          trigger_type: changed.nodeType,
          props: changed.props,
          materialized: { triggerType: nodeType, props },
        });
      } else {
        expect(failed.materialized).toBeNull();
      }
      // Nothing is registered, subscribed or polled for it, so it is not listening, though nothing holds it back.
      expect(await shownOn(org, wf, production)).toMatchObject({
        held_back_by_slot: false,
        listening: false,
        last_error: refused,
      });
      const [calledUp, calledDown] = [standUps(), teardowns()];

      await setStatus(account, 'expired');
      await reconcile(wf);

      // Nothing was live to hold, so it waits as a new stand-up does, saying it can't run there.
      const refusal = LAST_ERROR.inactive('production', appSlug);
      expect(await activation(wf, production)).toMatchObject({
        id: failed.id,
        connection_id: null,
        held: false,
        last_error: refusal,
        materialized: { connection: null },
      });
      expect(await shownOn(org, wf, production)).toMatchObject({
        held_back_by_slot: true,
        listening: false,
        last_error: refusal,
      });
      expect([standUps(), teardowns()]).toEqual([calledUp, calledDown]);

      await setStatus(account, 'active');
      await reconcile(wf);

      expect(await activation(wf, production)).toMatchObject({
        id: failed.id,
        connection_id: account,
        held: false,
        last_error: null,
        materialized: { connection: { connectionId: account } },
      });
      expect(standUps()).toBe(calledUp + 1);
      expect(await shownOn(org, wf, production)).toMatchObject({ held_back_by_slot: false, listening: true });
    },
  );

  it('a held GitHub webhook whose slot an owner reassigns, as its reason says, is registered anew as that account, which deletes the hook GitHub would refuse a second one beside', async () => {
    const name = 'On push';
    const { org, production } = await workspace('reassign held github');
    const first = await tokenConnection('github');
    await assignSlot(org, production, 'github', first);
    const { wf } = await deploy(org, triggerDoc('github.new_push', name, { owner: 'acme', repo: 'held' }));
    const live = await activation(wf, production);
    const registeredAs = async (): Promise<{ hook: string; secret: string }> => {
      const store = await storeOf(live.id);
      const record = store['webhook.registration'] as { registration: { subscriptionId: string } };
      return {
        hook: `/repos/acme/held/hooks/${record.registration.subscriptionId}`,
        secret: store['webhook.secret'] as string,
      };
    };
    const held = await registeredAs();
    expect(githubHooks.has(held.hook)).toBe(true);

    await setStatus(first, 'expired');
    await reconcile(wf);
    expect(await activation(wf, production)).toMatchObject({ held: true, last_error: expect.any(String) });
    expect(await push(wf, held.secret, 'sha-held')).toMatchObject({ fired: 1 });

    const second = await tokenConnection('github');
    await assignSlot(org, production, 'github', second);
    await reconcile(wf);
    await app.get(TriggerReconcilerService).retriesSettled();

    expect(await activation(wf, production)).toMatchObject({
      id: live.id,
      connection_id: second,
      held: false,
      last_error: null,
      materialized: { connection: { connectionId: second } },
    });
    const moved = await registeredAs();
    expect([...githubHooks.keys()].filter((hook) => hook.startsWith('/repos/acme/held/'))).toEqual([
      moved.hook,
    ]);
    // The old hook was deleted once, with the account the slot now holds, never the one that isn't active.
    const deletes = githubDeletes.filter((d) => d.hook === held.hook);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.headers).toContain(`tok-github-${second}`);
    expect(githubDeletes.some((d) => d.headers.includes(`tok-github-${first}`))).toBe(false);
    expect(await pendingDeletes(wf)).toEqual([]);
    expect(await shownOn(org, wf, production)).toMatchObject({
      held_back_by_slot: false,
      listening: true,
      last_error: null,
    });
    expect(await push(wf, moved.secret, 'sha-moved')).toMatchObject({ fired: 1 });
  });

  it('a held GitHub webhook whose slot is reassigned to an account that cannot reach its repository keeps the old hook, whose delete waits for the account that registered it and is made once it is active again', async () => {
    const name = 'On push';
    const { org, production } = await workspace('reassign held github outsider');
    const first = await tokenConnection('github');
    await assignSlot(org, production, 'github', first);
    const { wf } = await deploy(org, triggerDoc('github.new_push', name, { owner: 'acme', repo: 'held' }));
    const live = await activation(wf, production);
    const record = (await storeOf(live.id))['webhook.registration'] as {
      webhookUrl: string;
      registration: { subscriptionId: string };
    };
    const id = record.registration.subscriptionId;
    const hook = `/repos/acme/held/hooks/${id}`;
    const deletedAs = (): string[] =>
      githubDeletes
        .filter((d) => d.hook === hook)
        .map((d) => (d.headers.includes(`tok-github-${first}`) ? 'first' : 'other'));
    const hooksHere = (): string[] =>
      [...githubHooks].filter(([, url]) => url === record.webhookUrl).map(([at]) => at);

    await setStatus(first, 'expired');
    await reconcile(wf);
    expect(await activation(wf, production)).toMatchObject({ held: true });

    const outsider = await tokenConnection('github');
    githubOutsiders.add(outsider);
    await assignSlot(org, production, 'github', outsider);
    await reconcile(wf);
    await app.get(TriggerReconcilerService).retriesSettled();

    // The outsider's delete answered 404, which proves nothing, so the hook stays and its delete waits for its own account.
    expect(await activation(wf, production)).toMatchObject({
      id: live.id,
      connection_id: outsider,
      held: false,
      last_error: expect.stringContaining('404'),
    });
    expect(hooksHere()).toEqual([hook]);
    const outsiderDeletes = deletedAs();
    expect(outsiderDeletes.length).toBeGreaterThan(0);
    expect(outsiderDeletes).not.toContain('first');
    expect(await pendingDeletes(wf)).toEqual([
      { hook: id, last_error: "the account it was registered with isn't active" },
    ]);

    await app.get(ConnectionsService).setStatus(first, 'active');
    await eventually(async () => expect(await pendingDeletes(wf)).toEqual([]));
    expect(deletedAs().filter((by) => by === 'first')).toEqual(['first']);
    expect(deletedAs().at(-1)).toBe('first');
    expect(hooksHere()).toEqual([]);

    await assignSlot(org, production, 'github', first);
    await reconcile(wf);
    expect(await activation(wf, production)).toMatchObject({
      id: live.id,
      connection_id: first,
      held: false,
      last_error: null,
    });
    expect(hooksHere()).toHaveLength(1);
    expect(hooksHere()).not.toContain(hook);
  });

  it('a held GitHub webhook whose slot is reassigned to an account that stops being active while it stands up keeps the old hook, which no account that is not active deletes, and moves once that account is active again', async () => {
    const name = 'On push';
    const { org, production } = await workspace('reassign held github lapsing');
    const first = await tokenConnection('github');
    await assignSlot(org, production, 'github', first);
    const { wf } = await deploy(org, triggerDoc('github.new_push', name, { owner: 'acme', repo: 'lapsing' }));
    const live = await activation(wf, production);
    const record = (await storeOf(live.id))['webhook.registration'] as {
      webhookUrl: string;
      registration: { subscriptionId: string };
    };
    const id = record.registration.subscriptionId;
    const hook = `/repos/acme/lapsing/hooks/${id}`;
    const deletesWith = (account: string): number =>
      githubDeletes.filter((d) => d.hook === hook && d.headers.includes(`tok-github-${account}`)).length;
    const hooksHere = (): string[] =>
      [...githubHooks].filter(([, url]) => url === record.webhookUrl).map(([at]) => at);

    await setStatus(first, 'expired');
    await reconcile(wf);
    expect(await activation(wf, production)).toMatchObject({ held: true });

    const second = await tokenConnection('github');
    const sdk = app.get(SdkWebhookProvider);
    // A check finds the new account failed while its stand-up is at GitHub, which refuses a second hook at the address.
    registered.mockImplementationOnce(async (ctx: Parameters<SdkWebhookProvider['enable']>[0]) => {
      await setStatus(second, 'failed');
      return SdkWebhookProvider.prototype.enable.call(sdk, ctx);
    });
    await assignSlot(org, production, 'github', second);
    await reconcile(wf);
    await app.get(TriggerReconcilerService).retriesSettled();

    expect(deletesWith(second)).toBe(0);
    expect(deletesWith(first)).toBe(0);
    expect(hooksHere()).toEqual([hook]);
    expect(await pendingDeletes(wf)).toEqual([
      { hook: id, last_error: "the account it was registered with isn't active" },
    ]);
    expect(await standUpsAs('webhook', second)).toBe(1);
    expect(await shownOn(org, wf, production)).toMatchObject({ listening: false });

    await setStatus(second, 'active');
    await reconcile(wf);
    await app.get(TriggerReconcilerService).retriesSettled();

    expect(await activation(wf, production)).toMatchObject({
      id: live.id,
      connection_id: second,
      held: false,
      last_error: null,
    });
    expect(await standUpsAs('webhook', second)).toBe(3);
    expect(deletesWith(second)).toBe(1);
    expect(deletesWith(first)).toBe(0);
    expect(hooksHere()).toHaveLength(1);
    expect(hooksHere()).not.toContain(hook);
    expect(await pendingDeletes(wf)).toEqual([]);
    expect(await shownOn(org, wf, production)).toMatchObject({ listening: true });
  });

  it.each(['held', 'held back', 'released'] as const)(
    'a Composio delivery that read its row before its trigger was %s leaves the reason that change wrote, or records its own failed fire',
    async (change) => {
      const { app: appSlug } = TRIGGERS.composio;
      const { production, account, wf, live } = await liveTrigger('composio', `read before ${change}`);
      const written = {
        held: HELD('production', 'composio'),
        'held back': LAST_ERROR.empty('production', appSlug),
        released: null,
      }[change];
      if (change === 'released') {
        await setStatus(account, 'expired');
        await reconcile(wf);
      }
      const parked = parkPointerRead(wf);
      try {
        const sent = http()
          .post('/api/hooks/composio')
          .set('Content-Type', 'application/json')
          .set('webhook-id', `msg_read_before_${change}`)
          .send({ metadata: { trigger_id: live.composio_trigger_instance_id }, data: { id: change } })
          .then((res) => res);
        await parked.reached;
        if (change === 'held') await setStatus(account, 'expired');
        if (change === 'released') await setStatus(account, 'active');
        if (change === 'held back') {
          await db.query(`DELETE FROM environment_connections WHERE environment_id = $1 AND app = $2`, [
            production,
            appSlug,
          ]);
        }
        await reconcile(wf);
        expect(await activation(wf, production)).toMatchObject({ last_error: written });
        if (change === 'released') {
          jest.spyOn(app.get(RuntimeCompiler), 'compile').mockImplementationOnce(() => {
            throw new Error('the version does not compile');
          });
        }

        parked.release();
        expect((await sent).status).toBe(202);
        expect(await activation(wf, production)).toMatchObject({
          last_error: change === 'released' ? 'the version does not compile' : written,
        });
      } finally {
        parked.restore();
      }
    },
  );

  it('a Composio delivery that read its row to record its fire before its trigger was held writes nothing over the hold, so its reason stands', async () => {
    const { production, account, wf, live } = await liveTrigger('composio', 'read row before held');
    // Parks the delivery once it has read its row to decide what it records, before it writes.
    const parked = parkActivationRead(live.id);
    try {
      const sent = composioEvent(live, 'read_row_before_held');
      await parked.reached;
      await setStatus(account, 'expired');
      await reconcile(wf);
      expect(await activation(wf, production)).toMatchObject({
        held: true,
        last_error: HELD('production', 'composio'),
      });
      parked.release();
      expect((await sent).body).toMatchObject({ fired: 1 });
      expect(await activation(wf, production)).toMatchObject({
        held: true,
        last_error: HELD('production', 'composio'),
      });
    } finally {
      parked.restore();
    }
  });

  it('a Composio delivery whose row another delivery records after it read it reads the row again and records its own failed fire', async () => {
    const { org, production, wf, live } = await liveTrigger('composio', 'recorded after another');
    jest.spyOn(app.get(RuntimeCompiler), 'compile').mockImplementationOnce(() => {
      throw new Error('the version does not compile');
    });
    const parked = parkActivationRead(live.id);
    try {
      const failed = composioEvent(live, 'failed_then_parked');
      await parked.reached;
      expect((await composioEvent(live, 'fired_meanwhile')).body).toMatchObject({ fired: 1 });
      const meanwhile = await activation(wf, production);
      expect(meanwhile).toMatchObject({ last_error: null });
      expect(meanwhile.last_polled_at).not.toBeNull();
      // The parked delivery stamps its fire after release: past the first fire's millisecond, it is strictly later.
      while (Date.now() <= meanwhile.last_polled_at!.getTime())
        await new Promise((tick) => setTimeout(tick, 1));
      parked.release();
      expect((await failed).body).toMatchObject({ fired: 0 });
      const recorded = await activation(wf, production);
      expect(recorded).toMatchObject({ last_error: 'the version does not compile' });
      expect(recorded.last_polled_at!.getTime()).toBeGreaterThan(meanwhile.last_polled_at!.getTime());
      expect(await shownOn(org, wf, production)).toMatchObject({
        status: 'error',
        last_error: 'the version does not compile',
      });
    } finally {
      parked.restore();
    }
  });

  it('a Composio delivery after the service’s clock steps back records its failed fire, and the next delivery’s fire clears it', async () => {
    const { org, production, wf, live } = await liveTrigger('composio', 'clock steps back');
    expect((await composioEvent(live, 'before_the_step')).body).toMatchObject({ fired: 1 });
    expect(await shownOn(org, wf, production)).toMatchObject({ status: 'ok', last_error: null });
    const behind = jest.spyOn(ids, 'now').mockImplementation(() => new Date(Date.now() - 30_000));
    try {
      jest.spyOn(app.get(RuntimeCompiler), 'compile').mockImplementationOnce(() => {
        throw new Error('the version does not compile');
      });
      expect((await composioEvent(live, 'failed_behind')).body).toMatchObject({ fired: 0 });
      expect(await shownOn(org, wf, production)).toMatchObject({
        status: 'error',
        last_error: 'the version does not compile',
      });
      expect((await composioEvent(live, 'fired_behind')).body).toMatchObject({ fired: 1 });
      expect(await shownOn(org, wf, production)).toMatchObject({ status: 'ok', last_error: null });
    } finally {
      behind.mockRestore();
    }
  });

  it('a burst of Composio deliveries while a reconcile holds their activation’s lock never waits for it: each answers, readiness stays up, and their fires are recorded', async () => {
    const { org, production, wf, live } = await liveTrigger('composio', 'burst under reconcile');
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let arrive = (): void => undefined;
    const reached = new Promise<void>((resolve) => (arrive = resolve));
    // The sweep's self-heal re-subscribes under the activation's lock; Composio answers it only at the gate.
    subscribed.mockImplementationOnce(async () => {
      arrive();
      await gate;
      return live.composio_trigger_instance_id!;
    });
    const healing = reconcile(wf, { selfHeal: true });
    try {
      await reached;
      expect(await activationLocked(live.id)).toBe(true);
      // More deliveries than the service's pool has connections.
      const BURST = 25;
      let answered = 0;
      const sent = Array.from({ length: BURST }, (_, i) =>
        composioEvent(live, `burst_${i}`).then((res) => {
          answered += 1;
          return res;
        }),
      );
      await eventually(() => Promise.resolve(expect(answered).toBe(BURST)));
      const answers = await Promise.all(sent);
      expect(answers.map((res) => [res.status, (res.body as { fired: number }).fired])).toEqual(
        Array.from({ length: BURST }, () => [202, 1]),
      );
      expect(await advisoryWaits()).toBe(0);
      await http().get('/api/ready').expect(200);
      expect(await withActivationLock(app.get(PG_POOL), randomUUID(), () => Promise.resolve('ran'))).toBe(
        'ran',
      );
      expect(await activationLocked(live.id)).toBe(true);
      expect((await activation(wf, production)).last_polled_at).not.toBeNull();
      expect(await shownOn(org, wf, production)).toMatchObject({ status: 'ok', last_error: null });
    } finally {
      release();
      await healing;
    }
  });

  it('a Composio delivery that read its row to record its failed fire before a reconcile took its activation’s lock records it while that reconcile holds it, and the next delivery’s fire clears it', async () => {
    const { org, production, wf, live } = await liveTrigger('composio', 'read row before reconcile');
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let arrive = (): void => undefined;
    const reached = new Promise<void>((resolve) => (arrive = resolve));
    // The sweep's self-heal re-subscribes under the activation's lock; Composio answers it only at the gate.
    subscribed.mockImplementationOnce(async () => {
      arrive();
      await gate;
      return live.composio_trigger_instance_id!;
    });
    jest.spyOn(app.get(RuntimeCompiler), 'compile').mockImplementationOnce(() => {
      throw new Error('the version does not compile');
    });
    const parked = parkActivationRead(live.id);
    let healing: Promise<void> | undefined;
    try {
      const sent = composioEvent(live, 'read_row_before_reconcile');
      await parked.reached;
      healing = reconcile(wf, { selfHeal: true });
      await reached;
      expect(await activationLocked(live.id)).toBe(true);
      parked.release();
      expect((await sent).body).toMatchObject({ fired: 0 });
      const failed = await activation(wf, production);
      expect(failed).toMatchObject({ last_error: 'the version does not compile' });
      expect(failed.last_polled_at).not.toBeNull();
      expect(await shownOn(org, wf, production)).toMatchObject({
        status: 'error',
        last_error: 'the version does not compile',
      });
      expect((await composioEvent(live, 'fired_during_reconcile')).body).toMatchObject({ fired: 1 });
      expect(await activationLocked(live.id)).toBe(true);
      expect(await shownOn(org, wf, production)).toMatchObject({ status: 'ok', last_error: null });
    } finally {
      parked.restore();
      release();
      await healing;
    }
    expect(await shownOn(org, wf, production)).toMatchObject({ status: 'ok', last_error: null });
  });

  it('Composio deliveries recording their fires while every data-source connection is busy take none of the pool readiness, reconciles and polls share, so readiness stays up', async () => {
    const { production, wf, live } = await liveTrigger('composio', 'busy connections');
    const BURST = 25;
    const manager = app.get(DataSource).manager;
    const own = (app.get(DataSource).driver as unknown as { master: Pool }).master;
    const shared = app.get<Pool>(PG_POOL);
    // Each delivery is held once it has read the version it fires, so it records only after every connection is taken.
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let read = 0;
    const findNow = manager.findOne.bind(manager) as (entity: unknown, options: unknown) => Promise<unknown>;
    const versionRead = jest.spyOn(manager, 'findOne').mockImplementation((async (
      entity: unknown,
      options: unknown,
    ) => {
      const found = await findNow(entity, options);
      if (entity === WorkflowVersionEntity) {
        read += 1;
        await gate;
      }
      return found;
    }) as unknown as typeof manager.findOne);
    const dispatched = jest.spyOn(app.get(RunsService), 'admit');
    const checkouts = jest.spyOn(shared, 'connect');
    const BUSY = 914_601;
    let busy: Array<Promise<unknown>> = [];
    try {
      const sent = Array.from({ length: BURST }, (_, i) => composioEvent(live, `busy_${i}`));
      await eventually(() => Promise.resolve(expect(read).toBe(BURST)));
      await db.query('SELECT pg_advisory_lock($1)', [BUSY]);
      busy = Array.from({ length: own.options.max ?? 20 }, () =>
        app.get(DataSource).query('SELECT pg_advisory_xact_lock_shared($1)', [BUSY]),
      );
      await eventually(async () => expect(await advisoryWaits()).toBe(busy.length));
      open();
      await eventually(() => Promise.resolve(expect(dispatched).toHaveBeenCalledTimes(BURST)));
      await eventually(() => Promise.resolve(expect(own.waitingCount).toBeGreaterThanOrEqual(BURST)));
      expect(shared.totalCount - shared.idleCount).toBe(0);
      expect(shared.waitingCount).toBe(0);
      await http().get('/api/ready').expect(200);
      await db.query('SELECT pg_advisory_unlock($1)', [BUSY]);
      const answers = await Promise.all(sent);
      expect(answers.map((res) => [res.status, (res.body as { fired: number }).fired])).toEqual(
        Array.from({ length: BURST }, () => [202, 1]),
      );
      // Readiness's own check is the one connection taken.
      expect(checkouts).toHaveBeenCalledTimes(1);
      expect(await activation(wf, production)).toMatchObject({ last_error: null });
      expect((await activation(wf, production)).last_polled_at).not.toBeNull();
    } finally {
      open();
      await db.query('SELECT pg_advisory_unlock_all()');
      await Promise.all(busy);
      versionRead.mockRestore();
      dispatched.mockRestore();
      checkouts.mockRestore();
    }
  });

  it('a Composio delivery to a subscription two activations share fires both, though one’s fire is not recorded', async () => {
    const first = await liveTrigger('composio', 'shared first');
    const second = await liveTrigger('composio', 'shared second');
    // Composio dedupes on account, trigger and config, so two activations can hold one instance.
    await db.query(`UPDATE runtime_trigger_activations SET composio_trigger_instance_id = $1 WHERE id = $2`, [
      first.live.composio_trigger_instance_id,
      second.live.id,
    ]);
    const manager = app.get(DataSource).manager;
    const queryNow = manager.query.bind(manager) as (sql: string, params?: unknown[]) => Promise<unknown>;
    let failed = false;
    const recording = jest.spyOn(manager, 'query').mockImplementation((async (
      sql: string,
      params?: unknown[],
    ) => {
      if (!failed && sql.includes('SET last_polled_at')) {
        failed = true;
        throw new Error('the connection was lost');
      }
      return queryNow(sql, params);
    }) as unknown as typeof manager.query);
    try {
      const sent = await composioEvent(first.live, 'shared_instance');
      expect(sent.status).toBe(202);
      expect(sent.body).toMatchObject({ fired: 2 });
      expect(failed).toBe(true);
    } finally {
      recording.mockRestore();
    }
    await eventually(async () => {
      expect(await triggerRuns(first.wf)).toHaveLength(1);
      expect(await triggerRuns(second.wf)).toHaveLength(1);
    });
    const polled = [
      await activation(first.wf, first.production),
      await activation(second.wf, second.production),
    ];
    expect(polled.filter((row) => row.last_polled_at !== null)).toHaveLength(1);
  });

  it.each(['retyped to a schedule', 'deleted with its workflow'])(
    'a held webhook trigger %s asks nothing of its app with the account that is not active, and its webhook is deleted once that account is active again',
    async (removal) => {
      const { org, production, account, wf, live } = await liveTrigger('webhook', `removed ${removal}`);
      const hook = (
        (await storeOf(live.id))['webhook.registration'] as { registration: { subscriptionId: string } }
      ).registration.subscriptionId;
      await setStatus(account, 'expired');
      await reconcile(wf);
      expect(await activation(wf, production)).toMatchObject({ held: true });
      const deletes = stripeDeletes.length;

      if (removal === 'deleted with its workflow') {
        await asA(http().delete(`/api/workflows/${wf}`).set('X-Org-Id', org)).expect(200);
      } else {
        await publish(org, wf, triggerDoc('orchestr:schedule', 'Every hour', { interval_minutes: 60 }));
        expect(await activation(wf, production)).toMatchObject({
          trigger_type: 'orchestr:schedule',
          held: false,
        });
      }
      // A later reconcile retries the pending delete, and still asks nothing of the app.
      await reconcile(wf);
      await app.get(TriggerReconcilerService).retriesSettled();

      expect(stripeDeletes.length).toBe(deletes);
      expect(stripeEndpoints.has(hook)).toBe(true);
      expect(await pendingDeletes(wf)).toEqual([
        { hook, last_error: "the account it was registered with isn't active" },
      ]);

      await app.get(ConnectionsService).setStatus(account, 'active');
      await eventually(async () => expect(await pendingDeletes(wf)).toEqual([]));
      expect(stripeDeletes.slice(deletes)).toEqual([hook]);
      expect(stripeEndpoints.has(hook)).toBe(false);
    },
  );

  it.each(RAILS)(
    "a %s trigger held back or held follows its slot's state through every unfit state and an environment rename, standing nothing up",
    async (rail) => {
      const { app: appSlug, name, nodeType, props } = TRIGGERS[rail];
      const { org, production, staging } = await workspace(`restates ${rail}`);
      const account = await fitting(rail);
      await assignSlot(org, production, appSlug, account);
      await assignSlot(org, staging, appSlug, account);
      const { wf, v1 } = await deploy(org, triggerDoc(nodeType, name, props));
      await asA(
        http()
          .post(`/api/workflows/${wf}/promote`)
          .set('X-Org-Id', org)
          .send({ environment: 'staging', version_id: v1 }),
      ).expect(201);
      await reconcile(wf);
      const live = await activation(wf, staging);
      expect(live).toMatchObject({ connection_id: account, last_error: null });
      const calledUp = standUps();

      const heldSaying = async (words: string, listeningAs: string | null): Promise<void> => {
        await reconcile(wf);
        expect(await activation(wf, staging)).toMatchObject({
          id: live.id,
          connection_id: listeningAs,
          held: listeningAs !== null,
          composio_trigger_instance_id: listeningAs === null ? null : live.composio_trigger_instance_id,
          last_error: words,
        });
        expect(await shownOn(org, wf, staging)).toMatchObject({
          status: 'error',
          held_back_by_slot: true,
          listening: listeningAs !== null && rail !== 'polling',
          last_error: words,
        });
      };

      await setStatus(account, 'expired');
      await heldSaying(HELD('staging', rail), account);

      // A held webhook can't move to the new URL, so its environment keeps its name.
      const renamed = rail === 'webhook' ? 'staging' : 'preview';
      await asA(
        http().patch(`/api/environments/${staging}`).set('X-Org-Id', org).send({ name: 'preview' }),
      ).expect(rail === 'webhook' ? 409 : 200);
      await heldSaying(HELD(renamed, rail), account);

      await asA(http().delete(`/api/environments/${staging}/slots/${appSlug}`).set('X-Org-Id', org)).expect(
        200,
      );
      await heldSaying(LAST_ERROR.empty(renamed, appSlug), null);

      const expired = await fitting(rail);
      await setStatus(expired, 'expired');
      await assignSlot(org, staging, appSlug, expired);
      await heldSaying(LAST_ERROR.inactive(renamed, appSlug), null);

      await putSlot(staging, appSlug, await tokenConnection(otherApp(rail)));
      await heldSaying(LAST_ERROR.wrong_app(renamed, appSlug, otherApp(rail)), null);

      await asA(
        http().patch(`/api/environments/${staging}`).set('X-Org-Id', org).send({ name: 'qa' }),
      ).expect(200);
      await heldSaying(LAST_ERROR.wrong_app('qa', appSlug, otherApp(rail)), null);

      expect(standUps()).toBe(calledUp);
    },
  );

  it.each(RAILS)(
    'a live %s trigger whose slot is given an account of the wrong kind is torn down with the account it was stood up with, and stands up again once the slot serves it',
    async (rail) => {
      const { app: appSlug } = TRIGGERS[rail];
      const { org, production, account, wf, live } = await liveTrigger(rail, 'wrong kind');
      const store = await storeOf(live.id);
      const [calledUp, calledDown] = [standUps(), teardowns()];
      const refusal =
        rail === 'composio' ? NEEDS_MANAGED('production', appSlug) : NEEDS_OWN('production', appSlug);

      const wrongKind =
        rail === 'composio' ? await tokenConnection(appSlug) : await oneClickConnection(appSlug);
      await assignSlot(org, production, appSlug, wrongKind);
      await eventually(async () =>
        expect(await activation(wf, production)).toMatchObject({
          id: live.id,
          connection_id: null,
          held: false,
          composio_trigger_instance_id: null,
          last_error: refusal,
          materialized: { connection: null },
        }),
      );
      expect(await storeOf(live.id)).toEqual({});
      expect(standUps()).toBe(calledUp);
      expect(teardowns()).toBe(calledDown + (rail === 'polling' ? 0 : 1));
      if (rail === 'composio') {
        expect(unsubscribed.mock.calls.at(-1)?.[1]).toBe(live.composio_trigger_instance_id);
      }
      if (rail === 'webhook') {
        const hook = (store['webhook.registration'] as { registration: { subscriptionId: string } })
          .registration.subscriptionId;
        expect(stripeDeletes.at(-1)).toBe(hook);
        expect(await pendingDeletes(wf)).toEqual([]);
      }
      expect(await shownOn(org, wf, production)).toMatchObject({
        held_back_by_slot: true,
        listening: false,
        last_error: refusal,
      });

      await assignSlot(org, production, appSlug, account);
      await eventually(async () =>
        expect(await activation(wf, production)).toMatchObject({
          id: live.id,
          connection_id: account,
          last_error: null,
          materialized: { connection: { connectionId: account } },
        }),
      );
      expect(await standUpsAs(rail, account)).toBe(2);
    },
  );

  it("renaming an environment is refused while a webhook registered there was registered with an account that isn't active, naming each, and moves them once it is active again", async () => {
    const { app: appSlug, name, nodeType, props } = TRIGGERS.webhook;
    const { org, staging } = await workspace('rename held');
    const account = await fitting('webhook');
    await db.query(`UPDATE connections SET display_name = 'Billing' WHERE id = $1`, [account]);
    await assignSlot(org, staging, appSlug, account);
    const promoted = async (label: string): Promise<{ wf: string; live: ActivationRow; hook: string }> => {
      const { wf, v1 } = await deploy(org, { ...triggerDoc(nodeType, name, props), name: label });
      await asA(
        http()
          .post(`/api/workflows/${wf}/promote`)
          .set('X-Org-Id', org)
          .send({ environment: 'staging', version_id: v1 }),
      ).expect(201);
      await reconcile(wf);
      const live = await activation(wf, staging);
      expect(live).toMatchObject({ connection_id: account, last_error: null });
      const record = (await storeOf(live.id))['webhook.registration'] as {
        webhookUrl: string;
        registration: { subscriptionId: string };
      };
      expect(record.webhookUrl).toMatch(new RegExp(`/api/hooks/${wf}/staging$`));
      return { wf, live, hook: record.registration.subscriptionId };
    };
    const billing = await promoted('Billing');
    const refunds = await promoted('Refunds');
    const code = await tokenConnection('github');
    await db.query(`UPDATE connections SET display_name = 'Code' WHERE id = $1`, [code]);
    await assignSlot(org, staging, 'github', code);
    const { wf: pushes, v1: pushesV1 } = await deploy(org, {
      ...triggerDoc('github.new_push', 'On push', { owner: 'acme', repo: 'rename' }),
      name: 'Pushes',
    });
    await asA(
      http()
        .post(`/api/workflows/${pushes}/promote`)
        .set('X-Org-Id', org)
        .send({ environment: 'staging', version_id: pushesV1 }),
    ).expect(201);
    await reconcile(pushes);
    expect(await activation(pushes, staging)).toMatchObject({ connection_id: code, last_error: null });
    const rename = (to: string): request.Test =>
      asA(http().patch(`/api/environments/${staging}`).set('X-Org-Id', org).send({ name: to }));
    // Named as a promote's 428 names a trigger under `triggers`.
    const entry = (wf: string, workflowName: string): Record<string, unknown> => ({
      workflow_id: wf,
      workflow_name: workflowName,
      node_id: 'watch',
      node_name: name,
      app: 'stripe',
      connection_id: account,
      account_label: 'Billing',
    });
    const [calledUp, calledDown] = [standUps(), teardowns()];

    // Refused as soon as the accounts aren't active, before a reconcile has held any trigger.
    await setStatus(account, 'expired');
    await setStatus(code, 'expired');
    const three = await rename('qa').expect(409);
    expect(three.body).toMatchObject({
      detail: `Renaming 'staging' would leave 3 webhooks registered at their old URLs, which serve nothing, because the accounts they were registered with no longer work: "${name}" in "Billing" (Stripe account Billing), "On push" in "Pushes" (GitHub account Code), "${name}" in "Refunds" (Stripe account Billing). The owners of the Stripe and GitHub keys replace them under Integrations. Then it can be renamed.`,
      held_webhooks: [
        entry(billing.wf, 'Billing'),
        {
          workflow_id: pushes,
          workflow_name: 'Pushes',
          node_id: 'watch',
          node_name: 'On push',
          app: 'github',
          connection_id: code,
          account_label: 'Code',
        },
        entry(refunds.wf, 'Refunds'),
      ],
    });
    expect(three.body).not.toHaveProperty('url_changes');

    // Two webhooks registered with one account name it once.
    await asA(http().delete(`/api/workflows/${pushes}`).set('X-Org-Id', org)).expect(200);
    const both = await rename('qa').expect(409);
    expect(both.body).toMatchObject({
      detail: `Renaming 'staging' would leave 2 webhooks registered at their old URLs, which serve nothing, because the Stripe account they were registered with (Billing) no longer works: "${name}" in "Billing", "${name}" in "Refunds". ${MENDED('stripe')} Then it can be renamed.`,
      held_webhooks: [entry(billing.wf, 'Billing'), entry(refunds.wf, 'Refunds')],
    });

    // A webhook taken down meanwhile waits for its delete apart from the environment, so it no longer stops a rename.
    await reconcile(billing.wf);
    expect(await activation(billing.wf, staging)).toMatchObject({ held: true });
    await asA(http().delete(`/api/workflows/${refunds.wf}`).set('X-Org-Id', org)).expect(200);
    expect(await pendingDeletes(refunds.wf)).toEqual([
      { hook: refunds.hook, last_error: "the account it was registered with isn't active" },
    ]);
    const one = await rename('qa').expect(409);
    expect(one.body).toMatchObject({
      detail: `Renaming 'staging' would leave "${name}" in "Billing" registered at its old URL, which serves nothing, because the Stripe account it was registered with (Billing) no longer works. ${MENDED('stripe')} Then it can be renamed.`,
      held_webhooks: [entry(billing.wf, 'Billing')],
    });
    expect((await db.query(`SELECT name FROM environments WHERE id = $1`, [staging])).rows).toEqual([
      { name: 'staging' },
    ]);
    expect([standUps(), teardowns()]).toEqual([calledUp, calledDown]);
    expect(
      await deliver('webhook', billing.wf, billing.live, 'D_STILL_STAGING', 'customer.created', 'staging'),
    ).toMatchObject({
      fired: 1,
    });

    await app.get(ConnectionsService).setStatus(account, 'active');
    await eventually(async () => {
      expect(await activation(billing.wf, staging)).toMatchObject({ held: false, last_error: null });
      expect(await pendingDeletes(refunds.wf)).toEqual([]);
    });
    await rename('qa').expect(200);
    await reconcile(billing.wf);

    const moved = (await storeOf(billing.live.id))['webhook.registration'] as {
      webhookUrl: string;
      registration: { subscriptionId: string };
    };
    expect(moved.webhookUrl).toMatch(new RegExp(`/api/hooks/${billing.wf}/qa$`));
    expect(stripeEndpoints.has(billing.hook)).toBe(false);
    expect(stripeEndpoints.has(moved.registration.subscriptionId)).toBe(true);
    expect(await activation(billing.wf, staging)).toMatchObject({
      id: billing.live.id,
      held: false,
      last_error: null,
    });
    expect(
      await deliver(
        'webhook',
        billing.wf,
        await activation(billing.wf, staging),
        'D_MOVED',
        'customer.created',
        'qa',
      ),
    ).toMatchObject({ fired: 1 });
  });

  it('renaming an environment is refused for a webhook whose account a check found failed, before any URL change is asked to be confirmed and with them confirmed, and asks for them once the account works again', async () => {
    const { app: appSlug, name, nodeType, props } = TRIGGERS.webhook;
    const { org, staging } = await workspace('rename failed');
    const account = await fitting('webhook');
    await db.query(`UPDATE connections SET display_name = 'Payments' WHERE id = $1`, [account]);
    await assignSlot(org, staging, appSlug, account);
    const promoted = async (doc: Record<string, unknown>): Promise<string> => {
      const { wf, v1 } = await deploy(org, doc);
      await asA(
        http()
          .post(`/api/workflows/${wf}/promote`)
          .set('X-Org-Id', org)
          .send({ environment: 'staging', version_id: v1 }),
      ).expect(201);
      await reconcile(wf);
      return wf;
    };
    const charges = await promoted({ ...triggerDoc(nodeType, name, props), name: 'Charges' });
    const live = await activation(charges, staging);
    expect(live).toMatchObject({ connection_id: account, last_error: null });
    const hook = (
      (await storeOf(live.id))['webhook.registration'] as { registration: { subscriptionId: string } }
    ).registration.subscriptionId;
    const inbox = await promoted({ ...triggerDoc('orchestr:webhook', 'Incoming', {}), name: 'Inbox' });
    const urlChanges = [
      {
        workflow_id: inbox,
        trigger: 'webhook',
        from: `/api/hooks/${inbox}/staging`,
        to: `/api/hooks/${inbox}/qa`,
      },
    ];
    const rename = (confirmed?: typeof urlChanges): request.Test =>
      asA(
        http()
          .patch(`/api/environments/${staging}`)
          .set('X-Org-Id', org)
          .send({ name: 'qa', ...(confirmed ? { confirm_url_changes: confirmed } : {}) }),
      );
    const refusal = {
      detail: `Renaming 'staging' would leave "${name}" in "Charges" registered at its old URL, which serves nothing, because the Stripe account it was registered with (Payments) no longer works. ${MENDED('stripe')} Then it can be renamed.`,
      held_webhooks: [
        {
          workflow_id: charges,
          workflow_name: 'Charges',
          node_id: 'watch',
          node_name: name,
          app: 'stripe',
          connection_id: account,
          account_label: 'Payments',
        },
      ],
    };
    const check = async (): Promise<unknown> =>
      (await asA(http().post(`/api/connections/${account}/test`)).expect(200)).body;
    const [calledUp, calledDown] = [standUps(), teardowns()];

    const credential = (
      await db.query<{ credential: string }>(`SELECT credential FROM connections WHERE id = $1`, [account])
    ).rows[0]!.credential;
    await db.query(`UPDATE connections SET credential = '' WHERE id = $1`, [account]);
    expect(await check()).toMatchObject({ ok: false, status: 'failed' });

    const unconfirmed = await rename().expect(409);
    expect(unconfirmed.body).toMatchObject(refusal);
    expect(unconfirmed.body).not.toHaveProperty('url_changes');
    expect((await rename(urlChanges).expect(409)).body).toMatchObject(refusal);
    expect((await db.query(`SELECT name FROM environments WHERE id = $1`, [staging])).rows).toEqual([
      { name: 'staging' },
    ]);
    expect([standUps(), teardowns()]).toEqual([calledUp, calledDown]);

    await db.query(`UPDATE connections SET credential = $2 WHERE id = $1`, [account, credential]);
    expect(await check()).toMatchObject({ ok: true, status: 'active' });
    const asked = await rename().expect(409);
    expect(asked.body).toMatchObject({ url_changes: urlChanges });
    expect(asked.body).not.toHaveProperty('held_webhooks');
    await rename(urlChanges).expect(200);
    await reconcile(charges);
    const moved = (await storeOf(live.id))['webhook.registration'] as { webhookUrl: string };
    expect(moved.webhookUrl).toMatch(new RegExp(`/api/hooks/${charges}/qa$`));
    expect(stripeEndpoints.has(hook)).toBe(false);
  });

  it('a rename refused for a webhook whose account no longer works goes once another account is picked, which registers that webhook anew', async () => {
    const { app: appSlug, name, nodeType, props } = TRIGGERS.webhook;
    const { org, staging } = await workspace('rename replaced');
    const lost = await fitting('webhook');
    await db.query(`UPDATE connections SET display_name = 'Lost' WHERE id = $1`, [lost]);
    await assignSlot(org, staging, appSlug, lost);
    const { wf, v1 } = await deploy(org, { ...triggerDoc(nodeType, name, props), name: 'Orders' });
    await asA(
      http()
        .post(`/api/workflows/${wf}/promote`)
        .set('X-Org-Id', org)
        .send({ environment: 'staging', version_id: v1 }),
    ).expect(201);
    await reconcile(wf);
    const registered = async (): Promise<{
      webhookUrl: string;
      registration: { subscriptionId: string };
    }> =>
      (await storeOf((await activation(wf, staging)).id))['webhook.registration'] as {
        webhookUrl: string;
        registration: { subscriptionId: string };
      };
    const { subscriptionId: oldHook } = (await registered()).registration;
    const rename = (): request.Test =>
      asA(http().patch(`/api/environments/${staging}`).set('X-Org-Id', org).send({ name: 'qa' }));

    await setStatus(lost, 'expired');
    expect((await rename().expect(409)).body.detail).toBe(
      `Renaming 'staging' would leave "${name}" in "Orders" registered at its old URL, which serves nothing, because the Stripe account it was registered with (Lost) no longer works. ${MENDED('stripe')} Then it can be renamed.`,
    );

    const picked = await fitting('webhook');
    await assignSlot(org, staging, appSlug, picked);
    await reconcile(wf);
    expect(await activation(wf, staging)).toMatchObject({
      connection_id: picked,
      held: false,
      last_error: null,
    });
    await rename().expect(200);
    await reconcile(wf);

    const moved = await registered();
    expect(moved.webhookUrl).toMatch(new RegExp(`/api/hooks/${wf}/qa$`));
    expect(moved.registration.subscriptionId).not.toBe(oldHook);
    expect(await pendingDeletes(wf)).toEqual([
      { hook: oldHook, last_error: "the account it was registered with isn't active" },
    ]);
    expect(
      await deliver('webhook', wf, await activation(wf, staging), 'D_REPLACED', 'customer.created', 'qa'),
    ).toMatchObject({ fired: 1 });
  });

  const POLLED = [
    { nodeType: 'slack.new_channel', app: 'slack', name: 'When a channel is created', other: 'github' },
    {
      nodeType: 'gmail.gmail_new_email_received',
      app: 'gmail',
      name: 'When new mail arrives',
      other: 'slack',
    },
  ] as const;

  it.each(
    POLLED.flatMap((trigger) =>
      FAULTS.map((fault): [string, Fault, (typeof POLLED)[number]] => [trigger.nodeType, fault, trigger]),
    ),
  )(
    "a %s trigger held back by a slot that is %s is never polled, so its last_error stays the rule's refusal",
    async (_type, fault, { nodeType, app: appSlug, name, other }) => {
      const { org, production } = await workspace(`never polled ${nodeType} ${fault}`);
      if (fault === 'inactive') {
        // The hand-polled Composio rail runs only on one-click accounts; the SDK poll on its own credentials.
        const held = appSlug === 'gmail' ? await oneClickConnection(appSlug) : await tokenConnection(appSlug);
        await setStatus(held, 'expired');
        await putSlot(production, appSlug, held);
      } else if (fault === 'wrong_app') {
        await putSlot(production, appSlug, await tokenConnection(other));
      }
      const refusal = LAST_ERROR[fault]('production', appSlug, other);
      const { wf } = await deploy(org, triggerDoc(nodeType, name, {}));
      const held = await activation(wf, production);
      expect(held).toMatchObject({ connection_id: null, last_error: refusal, last_polled_at: null });

      await poll();
      expect(await activation(wf, production)).toMatchObject({ last_error: refusal, last_polled_at: null });
      expect(await shownOn(org, wf, production)).toMatchObject({ status: 'error', last_error: refusal });

      // A row a poll overwrote before this release says why again at its next reconcile.
      await db.query(
        `UPDATE runtime_trigger_activations SET last_error = 'connect the app first' WHERE id = $1`,
        [held.id],
      );
      await reconcile(wf);
      expect(await activation(wf, production)).toMatchObject({ last_error: refusal, last_polled_at: null });
    },
  );

  it.each([
    ['slack.reaction_added', 'slack', 'On a reaction'],
    ['gmail.gmail_new_email_received', 'gmail', 'When new mail arrives'],
  ])(
    'a Composio %s trigger whose slot holds an own-credentials account is refused as a one-click-only step is, and held back in the same words',
    async (nodeType, appSlug, name) => {
      const { org, production, staging } = await workspace(`needs one-click ${nodeType}`);
      const own = await tokenConnection(appSlug);
      await putSlot(production, appSlug, own);
      await putSlot(staging, appSlug, own);
      const remind = {
        id: 'remind',
        name: 'Remind me',
        node_type: 'slack.create_a_reminder',
        type_version: 1,
        parameters: { text: 'Standup', time: 'in 5 minutes' },
        position: { x: 600, y: 0 },
        metadata: {},
      };
      const steps = appSlug === 'slack' ? [remind] : [];
      const before = standUps();
      const { wf, v1, created } = await deploy(org, triggerDoc(nodeType, name, {}, steps));
      const refusal = NEEDS_MANAGED('production', appSlug);
      expect(created).toMatchObject({ activated: false, activation_error: refusal });
      expect(await activation(wf, production)).toMatchObject({ connection_id: null, last_error: refusal });

      const refusedTrigger = {
        node_id: 'watch',
        node_name: name,
        app: appSlug,
        reason: 'needs_managed_slot',
      };
      const refusedSteps =
        steps.length > 0
          ? [{ node_id: 'remind', node_name: 'Remind me', app: 'slack', reason: 'needs_managed_slot' }]
          : [];
      const names = steps.length > 0 ? `"${name}" and "Remind me" run` : `"${name}" runs`;
      const promoted = await asA(
        http()
          .post(`/api/workflows/${wf}/promote`)
          .set('X-Org-Id', org)
          .send({ environment: 'staging', version_id: v1 }),
      ).expect(428);
      expect(promoted.body).toMatchObject({
        detail: `The ${appNamed(appSlug)} account for staging uses its own credentials, and ${names} only on a one-click (managed) one, so ${steps.length > 0 ? 'they' : 'it'} can't run there. ${PUT_RIGHT(`picks a one-click ${appNamed(appSlug)} account of their own`)}`,
        code: 'environment_slots_unfit',
        environment: 'staging',
        triggers: [refusedTrigger],
        steps: refusedSteps,
      });
      for (const door of ['publish', 'restore']) {
        const refused = await asA(
          http().post(`/api/workflows/${wf}/${door}`).set('X-Org-Id', org).send({ version_number: 1 }),
        ).expect(428);
        expect(refused.body).toMatchObject({ code: 'environment_slots_unfit', triggers: [refusedTrigger] });
      }

      await poll();
      expect(await activation(wf, production)).toMatchObject({ last_error: refusal, last_polled_at: null });
      expect(standUps()).toBe(before);

      const oneClick = await oneClickConnection(appSlug);
      await assignSlot(org, production, appSlug, oneClick);
      await reconcile(wf);
      expect(await activation(wf, production)).toMatchObject({ connection_id: oneClick, last_error: null });
    },
  );

  it.each(['polling', 'webhook'] as const)(
    'an SDK %s trigger whose slot holds a one-click account is refused as needing its own credentials, and held back in the same words',
    async (rail) => {
      const { app: appSlug, name, nodeType, props } = TRIGGERS[rail];
      const { org, production, staging } = await workspace(`needs own credentials ${rail}`);
      const oneClick = await oneClickConnection(appSlug);
      await putSlot(production, appSlug, oneClick);
      await putSlot(staging, appSlug, oneClick);
      const before = standUps();
      const { wf, v1, created } = await deploy(org, triggerDoc(nodeType, name, props));
      const refusal = NEEDS_OWN('production', appSlug);
      expect(created).toMatchObject({ activated: false, activation_error: refusal });
      expect(await activation(wf, production)).toMatchObject({ connection_id: null, last_error: refusal });
      expect(await shownOn(org, wf, production)).toMatchObject({
        held_back_by_slot: true,
        listening: false,
        last_error: refusal,
      });

      const refusedTrigger = {
        node_id: 'watch',
        node_name: name,
        app: appSlug,
        reason: 'needs_own_credentials_slot',
      };
      const promoted = await asA(
        http()
          .post(`/api/workflows/${wf}/promote`)
          .set('X-Org-Id', org)
          .send({ environment: 'staging', version_id: v1 }),
      ).expect(428);
      expect(promoted.body).toMatchObject({
        detail: `The ${appNamed(appSlug)} account for staging is one-click (managed), and "${name}" runs only on one that uses its own credentials, so it can't run there. ${OWN_CREDENTIALS(appSlug)}`,
        code: 'environment_slots_unfit',
        environment: 'staging',
        triggers: [refusedTrigger],
        steps: [],
      });
      for (const door of ['publish', 'restore']) {
        const refused = await asA(
          http().post(`/api/workflows/${wf}/${door}`).set('X-Org-Id', org).send({ version_number: 1 }),
        ).expect(428);
        expect(refused.body).toMatchObject({ code: 'environment_slots_unfit', triggers: [refusedTrigger] });
      }
      expect(standUps()).toBe(before);

      const own = await tokenConnection(appSlug);
      await assignSlot(org, production, appSlug, own);
      await reconcile(wf);
      expect(await activation(wf, production)).toMatchObject({ connection_id: own, last_error: null });
      expect(await standUpsAs(rail, own)).toBe(1);
    },
  );

  it('holds back no trigger for a slot the preflight asks no slot for: one whose type names no app', async () => {
    const { org, staging } = await workspace('names no app');
    // The author gate refuses such a type at save, so only a version saved before it can hold one.
    const { wf, v1 } = await deploy(org, triggerDoc('orchestr:trigger', 'Nameless', {}));
    await db.query(
      `UPDATE workflow_versions SET workflow_json = $1, workflow_ir = $1 WHERE workflow_id = $2`,
      [JSON.stringify(triggerDoc('Acme.new_deal', 'Nameless', {})), wf],
    );
    await asA(
      http()
        .post(`/api/workflows/${wf}/promote`)
        .set('X-Org-Id', org)
        .send({ environment: 'staging', version_id: v1 }),
    ).expect(201);
    const subscribes = subscribed.mock.calls.length;
    await reconcile(wf);

    expect(await activation(wf, staging)).toMatchObject({
      connection_id: null,
      last_error: 'The trigger type "Acme.new_deal" names no app, so no environment\'s account can serve it',
      materialized: null,
    });
    expect(subscribed.mock.calls.length).toBe(subscribes);
  });

  it('promotes a trigger that signs in to nothing, and a native one, with no slot at all, and stands the poll up without an account', async () => {
    const { org, staging } = await workspace('needs no slot');
    for (const [nodeType, props] of [
      ['http.new_item', { url: 'http://127.0.0.1/items' }],
      ['orchestr:schedule', { interval_minutes: 60 }],
    ] as const) {
      const { wf, v1 } = await deploy(org, triggerDoc(nodeType, 'Listens as nobody', props));
      await asA(
        http()
          .post(`/api/workflows/${wf}/promote`)
          .set('X-Org-Id', org)
          .send({ environment: 'staging', version_id: v1 }),
      ).expect(201);
      await reconcile(wf);
      expect(await activation(wf, staging)).toMatchObject({ connection_id: null, last_error: null });
    }
  });

  describe('a change to an account reconciles the triggers listening as it, unasked', () => {
    // Its owner's Test under Integrations: the app or Composio says that it works, or it can't be asked, which takes an old mark off as well.
    const tested = async (rail: Rail, account: string): Promise<void> => {
      const checked = await asA(http().post(`/api/connections/${account}/test`)).expect(200);
      expect(checked.body).toMatchObject({ status: 'active', ...ANSWER[rail] });
    };

    it.each(RAILS)(
      'a live %s trigger is held when its account stops being active, and resumes when a test takes the account’s mark off',
      async (rail) => {
        const { production, account, wf, live } = await liveTrigger(rail, 'status held');
        const calledUp = standUps();

        await app.get(ConnectionsService).setStatus(account, 'expired', 'Access has expired');
        await eventually(async () =>
          expect(await activation(wf, production)).toMatchObject({
            held: true,
            connection_id: account,
            last_error: HELD('production', rail),
          }),
        );

        await tested(rail, account);
        await eventually(async () =>
          expect(await activation(wf, production)).toMatchObject({
            id: live.id,
            held: false,
            connection_id: account,
            last_error: null,
          }),
        );
        expect(standUps()).toBe(calledUp);
      },
    );

    it.each(RAILS)(
      'a %s trigger held back by an account that is not active stands up when a test takes the account’s mark off',
      async (rail) => {
        const { app: appSlug, name, nodeType, props } = TRIGGERS[rail];
        const { org, production } = await workspace(`status stands up ${rail}`);
        const account = await breakSlot(rail, 'inactive', [production]);
        const { wf } = await deploy(org, triggerDoc(nodeType, name, props));
        expect(await activation(wf, production)).toMatchObject({
          connection_id: null,
          last_error: LAST_ERROR.inactive('production', appSlug),
        });

        await tested(rail, account!);
        await eventually(async () =>
          expect(await activation(wf, production)).toMatchObject({
            connection_id: account,
            last_error: null,
            materialized: { connection: { connectionId: account } },
          }),
        );
        expect(await standUpsAs(rail, account)).toBe(1);
      },
    );

    it.each(RAILS)(
      'deleting the account a live %s trigger listens as tears it down and says its slot is empty',
      async (rail) => {
        const { app: appSlug } = TRIGGERS[rail];
        const { production, account, wf } = await liveTrigger(rail, 'deleted');

        await asA(http().delete(`/api/connections/${account}?force=true`)).expect(200);
        await eventually(async () =>
          expect(await activation(wf, production)).toMatchObject({
            connection_id: null,
            held: false,
            composio_trigger_instance_id: null,
            last_error: LAST_ERROR.empty('production', appSlug),
          }),
        );
      },
    );

    it.each(RAILS)(
      'a %s trigger tells an account it lost from one it was never given, which nobody is emailed about, and is well as soon as an owner assigns one',
      async (rail) => {
        const { app: appSlug, name, nodeType, props } = TRIGGERS[rail];
        const { org, production } = await workspace(`trouble ${rail}`);
        const { wf } = await deploy(org, triggerDoc(nodeType, name, props));
        // As it stands once what is wrong with it has been so for two hours.
        const trouble = async (): Promise<unknown> => {
          await db.query(
            `UPDATE runtime_trigger_activations SET fault = fault || jsonb_build_object('since', to_char(now() AT TIME ZONE 'UTC' - interval '2 hours', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))
              WHERE workflow_id = $1 AND fault IS NOT NULL`,
            [wf],
          );
          return (await shownOn(org, wf, production)).trouble;
        };
        const becomes = (expected: unknown): Promise<void> =>
          eventually(async () =>
            expect(await trouble()).toEqual(expected && expect.objectContaining(expected)),
          );
        const gone = { kind: 'not_listening', fix: 'account', lasting: true };
        // Straight in the database, as a publish is refused while the slot serves nothing.
        const nextVersion = async (): Promise<void> => {
          await db.query(
            `WITH next AS (
               INSERT INTO workflow_versions SELECT (jsonb_populate_record(v, jsonb_build_object('id', gen_random_uuid(), 'version_number', v.version_number + 1))).*
                 FROM workflow_versions v WHERE v.workflow_id = $1 ORDER BY v.version_number DESC LIMIT 1
               RETURNING id)
             UPDATE workflow_env_pointers SET version_id = (SELECT id FROM next) WHERE workflow_id = $1 AND environment_id = $2`,
            [wf, production],
          );
          await reconcile(wf);
        };
        const assignNew = async (): Promise<string> => {
          const account = await fitting(rail);
          await assignSlot(org, production, appSlug, account);
          await becomes(null);
          return account;
        };

        await becomes({ ...gone, lasting: false });
        await nextVersion();
        await becomes({ ...gone, lasting: false });

        const first = await assignNew();
        await app.get(ConnectionsService).setStatus(first, 'expired', 'Access has expired');
        // Only a webhook registered at the app itself is still sent events.
        const fix = rail === 'composio' ? 'account' : 'key';
        await becomes(rail === 'webhook' ? { kind: 'held', fix, lasting: false } : { ...gone, fix });
        await asA(http().delete(`/api/connections/${first}?force=true`)).expect(200);
        await becomes(gone);
        await nextVersion();
        await becomes(gone);
        await assignNew();
      },
    );

    it('a trigger whose account an earlier release found gone is said to have lost it since at least then, by the first reconcile after the upgrade', async () => {
      const { production, org, account, wf } = await liveTrigger('polling', 'before the upgrade');
      await asA(http().delete(`/api/connections/${account}?force=true`)).expect(200);
      await eventually(async () =>
        expect((await shownOn(org, wf, production)).trouble).toMatchObject({ fix: 'account' }),
      );
      await db.query(
        `UPDATE runtime_trigger_activations SET fault = NULL, last_error = $2, last_polled_at = '2026-12-18T09:00:00Z', updated_at = '2026-12-20T09:12:00Z'
          WHERE workflow_id = $1`,
        [wf, EARLIER_EMPTY('production', TRIGGERS.polling)],
      );
      expect((await shownOn(org, wf, production)).trouble).toMatchObject({ fix: null, lasting: false });
      await reconcile(wf);
      const trouble = {
        kind: 'not_listening',
        fix: 'account',
        since: '2026-12-20T09:12:00.000Z',
        since_at_least: true,
        lasting: false,
      };
      expect((await shownOn(org, wf, production)).trouble).toEqual(trouble);
      await reconcile(wf);
      expect((await shownOn(org, wf, production)).trouble).toEqual(trouble);
      await db.query(
        `UPDATE runtime_trigger_activations SET fault = fault || jsonb_build_object('first_seen_at', $2::text) WHERE workflow_id = $1`,
        [wf, new Date(Date.now() - 3_600_000).toISOString()],
      );
      expect((await shownOn(org, wf, production)).trouble).toEqual({ ...trouble, lasting: true });
    });

    it('a trigger that listened until its account went after the upgrade is said to have lost it then, whatever error of an event an earlier release left on it', async () => {
      const { production, org, account, wf } = await liveTrigger('webhook', 'after the upgrade');
      await db.query(
        `UPDATE runtime_trigger_activations SET fault = NULL, last_error = 'this event', last_polled_at = '2026-12-18T09:00:00Z' WHERE workflow_id = $1`,
        [wf],
      );
      const before = new Date().toISOString();
      await asA(http().delete(`/api/connections/${account}?force=true`)).expect(200);
      await eventually(async () =>
        expect((await shownOn(org, wf, production)).trouble).toMatchObject({
          kind: 'not_listening',
          fix: 'account',
          since_at_least: false,
        }),
      );
      const { since } = (await shownOn(org, wf, production)).trouble as { since: string };
      expect(since >= before).toBe(true);
    });

    // An account of `org`'s production cluster, as an earlier release's connect made one, found working.
    const clusterAccount = async (org: string): Promise<string> => {
      const id = randomUUID();
      const credential = app
        .get(EncryptionService)
        .encryptToken(JSON.stringify({ connected_account_id: `ca_${randomUUID()}` }));
      await db.query(
        `INSERT INTO connections (id, user_id, provider, auth_type, credential, created_at, status, org_id, environment)
         VALUES ($1, $2, $3, 'managed', $4, now(), 'pending', $5, 'production')`,
        [id, userA, TRIGGERS.composio.app, credential, org],
      );
      await app.get(ConnectionsService).setStatus(id, 'active');
      return id;
    };

    const listeningAs = (wf: string, production: string, account: string): Promise<void> =>
      eventually(async () =>
        expect(await activation(wf, production)).toMatchObject({ connection_id: account, last_error: null }),
      );

    const emptied = (wf: string, envId: string, env: string): Promise<void> =>
      eventually(async () =>
        expect(await activation(wf, envId)).toMatchObject({
          connection_id: null,
          held: false,
          composio_trigger_instance_id: null,
          last_error: LAST_ERROR.empty(env, TRIGGERS.composio.app),
        }),
      );

    it('deleting the org cluster account a live trigger listens as tears it down and says its slot is empty', async () => {
      const { app: appSlug, nodeType, name, props } = TRIGGERS.composio;
      const { org, production } = await workspace('cluster account');
      const account = await clusterAccount(org);
      await assignSlot(org, production, appSlug, account);
      const { wf } = await deploy(org, triggerDoc(nodeType, name, props));
      await listeningAs(wf, production, account);

      await asA(
        http().delete(`/api/orgs/${org}/clusters/connections/${account}`).set('X-Org-Id', org),
      ).expect(200);
      await emptied(wf, production, 'production');
    });

    it("deleting the org whose cluster account fills a live trigger's slot in another org's environment tears it down there and says its slot is empty", async () => {
      const { app: appSlug, nodeType, name, props } = TRIGGERS.composio;
      const owner = await workspace('cluster account owner');
      const { org, production } = await workspace('cluster account borrower');
      const account = await clusterAccount(owner.org);
      await assignSlot(org, production, appSlug, account);
      const { wf } = await deploy(org, triggerDoc(nodeType, name, props));
      await listeningAs(wf, production, account);

      await asA(http().delete(`/api/orgs/${owner.org}`)).expect(200);
      await emptied(wf, production, 'production');
    });

    type Removal = 'its delete' | 'its cluster delete' | "its org's delete";

    // Each way an account leaves its slots; a cluster account is `owner`'s.
    const REMOVALS: Record<Removal, (account: string, owner: string) => request.Test> = {
      'its delete': (account) => asA(http().delete(`/api/connections/${account}?force=true`)),
      'its cluster delete': (account, owner) =>
        asA(http().delete(`/api/orgs/${owner}/clusters/connections/${account}`).set('X-Org-Id', owner)),
      "its org's delete": (_account, owner) => asA(http().delete(`/api/orgs/${owner}`)),
    };

    // Holds `removal` of `account` once its transaction has deleted the account, before it commits, until `release`.
    const removalHeld = async (
      removal: Removal,
      account: string,
      owner: string,
    ): Promise<{ release: () => Promise<number>; restore: () => void }> => {
      const run = PostgresQueryRunner.prototype.query;
      const arrived = deferred();
      const released = deferred();
      let held = false;
      const spy = jest.spyOn(PostgresQueryRunner.prototype, 'query').mockImplementation(async function (
        this: PostgresQueryRunner,
        ...args
      ) {
        const result: unknown = await run.apply(this, args);
        if (!held && args[0].startsWith('DELETE FROM "connections"')) {
          held = true;
          arrived.resolve();
          await released.promise;
        }
        return result;
      });
      const removing = REMOVALS[removal](account, owner).then((res) => res.status);
      await arrived.promise;
      return {
        release: () => {
          released.resolve();
          return removing;
        },
        restore: () => {
          released.resolve();
          spy.mockRestore();
        },
      };
    };

    it.each(
      (Object.keys(REMOVALS) as Removal[]).flatMap((removal) =>
        ["a workflow's create", 'a promote'].map((write): [string, Removal] => [write, removal]),
      ),
    )(
      '%s standing a trigger up as an account while %s is in flight leaves the trigger torn down once that commits, saying its slot is empty',
      async (write, removal) => {
        const { app: appSlug, nodeType, name, props } = TRIGGERS.composio;
        const owner = await workspace(`removal in flight owner ${removal}`);
        const { org, production, staging } = await workspace(`removal in flight ${write} ${removal}`);
        const account =
          removal === 'its delete' ? await oneClickConnection(appSlug) : await clusterAccount(owner.org);
        const [envId, env] = write === 'a promote' ? [staging, 'staging'] : [production, 'production'];
        await assignSlot(org, envId, appSlug, account);
        const earlier = write === 'a promote' ? await deploy(org, triggerDoc(nodeType, name, props)) : null;

        const held = await removalHeld(removal, account, owner.org);
        try {
          let wf: string;
          if (earlier) {
            wf = earlier.wf;
            await asA(
              http()
                .post(`/api/workflows/${wf}/promote`)
                .set('X-Org-Id', org)
                .send({ environment: 'staging', version_id: earlier.v1 }),
            ).expect(201);
            await eventually(async () =>
              expect(await activation(wf, staging)).toMatchObject({
                connection_id: account,
                last_error: null,
              }),
            );
          } else {
            const created = await deploy(org, triggerDoc(nodeType, name, props));
            wf = created.wf;
            expect(created.created).toMatchObject({ is_live: true, activated: true });
            expect(await activation(wf, production)).toMatchObject({
              connection_id: account,
              last_error: null,
            });
          }

          expect(await held.release()).toBe(200);
          expect((await db.query(`SELECT 1 FROM connections WHERE id = $1`, [account])).rows).toHaveLength(0);
          await emptied(wf, envId, env);
        } finally {
          held.restore();
        }
      },
    );

    it("a promote standing a trigger up as the account its slot was given while the promote was in flight, while that account's delete is in flight too, leaves the trigger torn down once the delete commits", async () => {
      const { app: appSlug, nodeType, name, props } = TRIGGERS.composio;
      const { org, staging } = await workspace('slot moved under a promote');
      const first = await oneClickConnection(appSlug);
      const second = await oneClickConnection(appSlug);
      await assignSlot(org, staging, appSlug, first);
      const { wf, v1 } = await deploy(org, triggerDoc(nodeType, name, props));

      const promotes = lockProbes(
        () => app,
        () => db,
      ).gateEmits('workflow.promoted', 'before');
      let held: Awaited<ReturnType<typeof removalHeld>> | null = null;
      try {
        const promoting = asA(
          http()
            .post(`/api/workflows/${wf}/promote`)
            .set('X-Org-Id', org)
            .send({ environment: 'staging', version_id: v1 }),
        ).then((res) => res.status);
        await promotes.arrived(0);
        await assignSlot(org, staging, appSlug, second);
        held = await removalHeld('its delete', second, org);

        promotes.release(0);
        expect(await promoting).toBe(201);
        await eventually(async () =>
          expect(await activation(wf, staging)).toMatchObject({ connection_id: second, last_error: null }),
        );

        expect(await held.release()).toBe(200);
        await emptied(wf, staging, 'staging');
      } finally {
        promotes.restore();
        held?.restore();
      }
    });

    it('a delete that cannot read what listens as the account once it commits still answers that it deleted it, and logs that it reconciled nothing', async () => {
      const { app: appSlug } = TRIGGERS.polling;
      const { production, account, wf } = await liveTrigger('polling', 'listeners unread');
      const query = EntityManager.prototype.query;
      const unread = jest.spyOn(EntityManager.prototype, 'query').mockImplementation(function (
        this: EntityManager,
        text: string,
        params?: Parameters<EntityManager['query']>[1],
      ) {
        return /UNION\s+SELECT workflow_id FROM trigger_retired_webhooks/.test(text)
          ? Promise.reject(new Error('connection lost'))
          : query.call(this, text, params);
      });
      const warned = jest.spyOn(Logger.prototype, 'warn');
      try {
        await asA(http().delete(`/api/connections/${account}?force=true`)).expect(200);
        expect(warned).toHaveBeenCalledWith(
          `Connections ${account}: what listens as them could not be read, so their removal reconciled nothing: connection lost`,
        );
      } finally {
        unread.mockRestore();
        warned.mockRestore();
      }
      expect((await db.query(`SELECT 1 FROM connections WHERE id = $1`, [account])).rows).toHaveLength(0);
      expect(await activation(wf, production)).toMatchObject({ connection_id: account });

      await reconcile(wf);
      expect(await activation(wf, production)).toMatchObject({
        connection_id: null,
        last_error: LAST_ERROR.empty('production', appSlug),
      });
    });

    it('of two changes to an account made at once, the later one reconciles its triggers by the status the earlier one wrote', async () => {
      const { production, account, wf, live } = await liveTrigger('polling', 'two changes');
      const earlier = new Client({ connectionString: process.env.DATABASE_URL });
      const behind = new Client({ connectionString: process.env.DATABASE_URL });
      await earlier.connect();
      await behind.connect();
      try {
        // The earlier change's write, uncommitted, and a lock queued behind it, so the later change still waits once it commits.
        await earlier.query('BEGIN');
        await earlier.query(`UPDATE connections SET status = 'expired' WHERE id = $1`, [account]);
        await behind.query('BEGIN');
        const queued = behind.query(`SELECT 1 FROM connections WHERE id = $1 FOR UPDATE`, [account]);
        await lockWaiters(1, 'connections');
        const later = app.get(ConnectionsService).setStatus(account, 'active');
        await lockWaiters(2, 'connections');
        await earlier.query('COMMIT');
        await queued;

        // The earlier change, written in SQL, asks for no reconcile, so the test runs the one a status change asks for, which holds the trigger.
        await reconcile(wf);
        expect(await activation(wf, production)).toMatchObject({
          held: true,
          last_error: HELD('production', 'polling'),
        });

        await behind.query('COMMIT');
        await later;
        await eventually(async () =>
          expect(await activation(wf, production)).toMatchObject({
            id: live.id,
            held: false,
            connection_id: account,
            last_error: null,
          }),
        );
      } finally {
        await earlier.end();
        await behind.end();
      }
    });

    it("a status change does not wait for a write holding the account's key, as a slot assign does", async () => {
      const { account } = await liveTrigger('polling', 'key share');
      const assign = new Client({ connectionString: process.env.DATABASE_URL });
      await assign.connect();
      try {
        await assign.query('BEGIN');
        await assign.query(`SELECT 1 FROM connections WHERE id = $1 FOR KEY SHARE`, [account]);
        const written = app.get(ConnectionsService).setStatus(account, 'expired');
        // Read while the key is still held: a status write that waited for it could not have landed yet.
        await eventually(async () => {
          const { rows } = await db.query<{ status: string }>(
            `SELECT status FROM connections WHERE id = $1`,
            [account],
          );
          expect(rows).toEqual([{ status: 'expired' }]);
        });
        await assign.query('ROLLBACK');
        await written;
      } finally {
        await assign.end();
      }
    });

    it('an account that flaps while its trigger is reconciled queues one more reconcile of it, not one per change', async () => {
      const { production, account, wf, live } = await liveTrigger('polling', 'flaps');
      const parked = parkReconciles();
      try {
        for (const status of [
          'expired',
          'active',
          'expired',
          'active',
          'expired',
          'active',
          'expired',
        ] as const) {
          await app.get(ConnectionsService).setStatus(account, status);
        }
        await eventually(() => Promise.resolve(expect(parked.started(wf)).toBeGreaterThan(0)));
        expect(parked.started(wf)).toBe(1);

        parked.release();
        await eventually(async () => {
          expect(parked.started(wf)).toBe(2);
          expect(await activation(wf, production)).toMatchObject({
            id: live.id,
            held: true,
            last_error: HELD('production', 'polling'),
          });
        });
      } finally {
        parked.restore();
      }
    });

    it('a live webhook held by an OAuth account is released when a health check renews the account’s token, and a delivery meanwhile fires without renewing it', async () => {
      const tokens = await tokenEndpoint(200);
      try {
        const { app: appSlug, name, nodeType, props } = TRIGGERS.webhook;
        const { org, production } = await workspace('renewed by a health check');
        const account = await oauthConnection(appSlug, tokens.url);
        await assignSlot(org, production, appSlug, account);
        const { wf } = await deploy(org, triggerDoc(nodeType, name, props));
        const live = await activation(wf, production);
        expect(live).toMatchObject({ connection_id: account, last_error: null });

        await app.get(ConnectionsService).setStatus(account, 'expired', 'Access has expired');
        await eventually(async () =>
          expect(await activation(wf, production)).toMatchObject({
            held: true,
            last_error: HELD('production', 'webhook', false, 'ended'),
          }),
        );
        const calledUp = standUps();
        const expired = app.get(EncryptionService).encryptToken(JSON.stringify(oauthToken(-60_000)));
        await db.query(`UPDATE connections SET credential = $2 WHERE id = $1`, [account, expired]);
        expect(await deliver('webhook', wf, live, 'D_UNRENEWED')).toMatchObject({ fired: 1 });
        expect(tokens.grants()).toBe(0);
        expect(await activation(wf, production)).toMatchObject({ held: true });

        const checked = await asA(http().post(`/api/connections/${account}/test`)).expect(200);
        expect(checked.body).toMatchObject({
          ok: true,
          status: 'active',
          detail: 'Access was renewed with the provider.',
        });
        expect(tokens.grants()).toBe(1);
        await eventually(async () =>
          expect(await activation(wf, production)).toMatchObject({
            id: live.id,
            held: false,
            connection_id: account,
            last_error: null,
          }),
        );
        expect(standUps()).toBe(calledUp);
      } finally {
        await tokens.close();
      }
    });
  });
});

describe('a change to an account reconciles the triggers listening as it through the pg-boss queue (e2e, isolated DB, pg-boss on)', () => {
  beforeAll(() => boot(true), 60_000);
  afterAll(shutdown, 60_000);

  const queued = async (): Promise<number> =>
    Number(
      (await db.query<{ n: string }>(`SELECT count(*) AS n FROM pgboss.job WHERE name = 'trigger-reconcile'`))
        .rows[0]!.n,
    );

  it.each(['composio', 'polling'] as const)(
    'a live %s trigger is held and resumed by the queued reconciles its account changes ask for',
    async (rail) => {
      const { production, account, wf, live } = await liveTrigger(rail, 'queued');
      const jobs = await queued();

      if (rail === 'composio') accountStatus.mockResolvedValueOnce('expired');
      const checked = await asA(http().post(`/api/connections/${account}/test`)).expect(200);
      if (rail === 'polling') {
        expect(checked.body).toMatchObject(ANSWER.polling);
        await app.get(ConnectionsService).setStatus(account, 'expired', 'Access has expired');
      }
      await eventually(
        async () =>
          expect(await activation(wf, production)).toMatchObject({
            id: live.id,
            held: true,
            last_error: HELD('production', rail),
          }),
        20_000,
      );

      await asA(http().post(`/api/connections/${account}/test`)).expect(200);
      await eventually(
        async () =>
          expect(await activation(wf, production)).toMatchObject({
            id: live.id,
            held: false,
            last_error: null,
          }),
        20_000,
      );
      expect(await queued()).toBeGreaterThanOrEqual(jobs + 2);
      expect(await standUpsAs(rail, account)).toBe(1);
    },
    60_000,
  );

  it('an account that flaps while its triggers are reconciled leaves one job waiting for each of them, not one per change', async () => {
    const { name, nodeType, props } = TRIGGERS.polling;
    const { org, production, account, wf } = await liveTrigger('polling', 'flaps queued');
    const { wf: other } = await deploy(org, { ...triggerDoc(nodeType, name, props), name: 'listens too' });
    expect(await activation(other, production)).toMatchObject({ connection_id: account, last_error: null });
    const workflows = [wf, other];
    const parked = parkReconciles();
    const waiting = async (wfId: string): Promise<number> =>
      Number(
        (
          await db.query<{ n: string }>(
            `SELECT count(*) AS n FROM pgboss.job
              WHERE name = 'trigger-reconcile' AND state = 'created' AND data ->> 'workflowId' = $1`,
            [wfId],
          )
        ).rows[0]!.n,
      );
    try {
      const connections = app.get(ConnectionsService);
      await connections.setStatus(account, 'expired');
      // The worker takes one workflow's job and parks on it, so every later change finds the other's still waiting.
      await eventually(
        () => Promise.resolve(expect(workflows.map((id) => parked.started(id)).sort()).toEqual([0, 1])),
        20_000,
      );
      const [first, second] = parked.started(wf) === 1 ? [wf, other] : [other, wf];
      for (const status of ['active', 'expired', 'active', 'expired', 'active', 'expired'] as const) {
        await connections.setStatus(account, status);
      }
      expect([await waiting(first), await waiting(second)]).toEqual([1, 1]);

      parked.release();
      await eventually(async () => {
        expect([parked.started(first), parked.started(second)]).toEqual([2, 1]);
        expect([await waiting(first), await waiting(second)]).toEqual([0, 0]);
        for (const id of workflows) {
          expect(await activation(id, production)).toMatchObject({
            held: true,
            last_error: HELD('production', 'polling'),
          });
        }
      }, 20_000);
    } finally {
      parked.restore();
    }
  }, 60_000);
});

// Constitution #11: an account's status can change while no build of this one runs — on an earlier release, which never holds a trigger, or between a status write and its reconcile, at a crash.
describe('a service that starts judges each trigger listening as a slot by its account again (e2e, isolated DB, fake providers, pg-boss off)', () => {
  beforeAll(() => boot(false), 30_000);
  afterAll(shutdown);

  it.each(RAILS)(
    'a live %s trigger whose account stopped being active while the service was down is held as it starts, with no sweep to wait for, and listens again as it next starts once the account is active again',
    async (rail) => {
      const { production, account, wf, live } = await liveTrigger(rail, 'boot held');
      const store = await storeOf(live.id);
      const listsAs = (): number => channelLists.filter((headers) => headers.includes(account)).length;
      const [lists, deletes] = [listsAs(), stripeDeletes.length];

      await restart(() => setStatus(account, 'expired'));

      expect(await activation(wf, production)).toEqual({
        ...live,
        held: true,
        last_error: HELD('production', rail),
      });
      expect(await storeOf(live.id)).toEqual(store);
      expect([standUps(), teardowns()]).toEqual([0, deletes]);
      await poll();
      expect(listsAs()).toBe(lists);

      await restart(() => setStatus(account, 'active'));

      expect(await activation(wf, production)).toEqual(live);
      expect(await storeOf(live.id)).toMatchObject(store);
      expect([standUps(), teardowns()]).toEqual([0, deletes]);
    },
    60_000,
  );

  it.each(RAILS)(
    'a %s trigger held back by an account that is not active stands up as that account as the service starts, once it became active while the service was down',
    async (rail) => {
      const { app: appSlug, name, nodeType, props } = TRIGGERS[rail];
      const { org, production } = await workspace(`boot stands up ${rail}`);
      const account = await breakSlot(rail, 'inactive', [production]);
      const { wf } = await deploy(org, triggerDoc(nodeType, name, props));
      expect(await activation(wf, production)).toMatchObject({
        connection_id: null,
        last_error: LAST_ERROR.inactive('production', appSlug),
      });

      await restart(() => setStatus(account!, 'active'));

      expect(await activation(wf, production)).toMatchObject({
        connection_id: account,
        held: false,
        last_error: null,
      });
      expect(await standUpsAs(rail, account)).toBe(1);
    },
    60_000,
  );
});
