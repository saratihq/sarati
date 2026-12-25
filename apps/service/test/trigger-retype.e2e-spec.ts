import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { type INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import type { FetchLike, FetchLikeResponse } from '@sarati/actions-sdk';
import { Client } from 'pg';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { ComposioProvider } from '../src/connections/composio.provider';
import { AppModule } from '../src/app.module';
import { sessionFor } from './support/accounts';
import { configureApp } from '../src/bootstrap';
import { EncryptionService } from '../src/common/crypto/encryption.service';
import type { EnvConfig } from '../src/config/env.config';
import { ConnectionsService } from '../src/connections/connections.service';
import { ACTIVATION_LOCK_SPACE } from '../src/database/advisory-lock-spaces';
import { PG_POOL } from '../src/database/tokens';
import { ComposioTriggerProvider } from '../src/providers/composio-trigger.provider';
import { SDK_POLLING_FETCH, SdkPollingProvider } from '../src/providers/sdk-polling.provider';
import { SDK_WEBHOOK_FETCH, SdkWebhookProvider } from '../src/providers/sdk-webhook.provider';
import { withActivationLock } from '../src/triggers/activation-lock';
import { TriggerReconcilerJob } from '../src/triggers/canvas/trigger-reconciler.job';
import {
  TriggerReconcilerService,
  WEBHOOK_DELETE_WAIT_MS,
} from '../src/triggers/canvas/trigger-reconciler.service';
import { TriggerSignalsService } from '../src/triggers/trigger-signals.service';
import { TriggersService } from '../src/triggers/triggers.service';
import { listComposioTriggers } from './support/composio-trigger-listing';
import { listenOnLoopback } from './support/listen';
import { bounded, lockProbes, orAfter, reached } from './support/lock-probes';
import { seedPlatformKeyEverywhere, setPlatformKey } from './support/platform-keys';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

// An allowlisted host, so the SDK's SSRF guard skips its DNS lookup; the fetch itself is stubbed.
const FEED_URL = 'http://localhost/retype-feed';
const SECRET_KEY = 'an-e2e-secret-key-for-retype-sessions';

function respond(
  status: number,
  contentType: string,
  text: string,
  headers: Record<string, string> = {},
): FetchLikeResponse {
  return {
    status,
    headers: {
      forEach: (cb) => {
        cb(contentType, 'content-type');
        for (const [name, value] of Object.entries(headers)) cb(value, name);
      },
    },
    text: () => Promise.resolve(text),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  };
}

const json = (status: number, body: unknown): FetchLikeResponse =>
  respond(status, 'application/json', JSON.stringify(body));

const headerOf = (headers: Record<string, string> | undefined, name: string): string =>
  Object.entries(headers ?? {}).find(([key]) => key.toLowerCase() === name)?.[1] ?? '';

const nowSec = (): number => Math.floor(Date.now() / 1000);

const RECONCILE_POINTER_READ = /SELECT p\.environment_id, e\.name AS environment, p\.version_id/;
const ACTIVATION_POINTER_FENCE =
  /FROM workflow_env_pointers WHERE workflow_id = \$1 AND environment_id = \$2 FOR KEY SHARE/;

const providerCalls: Array<{ method: string; url: string; body: string; authorization: string }> = [];

// Live Stripe endpoints → the key that created them; another account's key cannot see one, so it 404s.
const stripeEndpoints = new Map<string, string>();
let endpointSeq = 0;
let stripeRefuses: { method: string; status: number } | null = null;
// When set, a DELETE of this handle, in any app, waits for `release`, reporting through `reached` that it has started.
let deleteGate: { handle: string; reached: () => void; release: Promise<void> } | null = null;

// Live GitHub hooks, by their `/repos/<owner>/<repo>/hooks/<id>` path, and the URL each delivers to.
const githubHooks = new Set<string>();
const githubHookUrls = new Map<string, string>();
let hookSeq = 100;
let githubRefuses: {
  method: string;
  status: number;
  message: string;
  headers?: Record<string, string>;
} | null = null;

// Live Typeform webhooks, `<formId>/<tag>` → the key that last wrote them; a PUT is an upsert, as the real one is.
const typeformHooks = new Map<string, string>();
let typeformRefuses: { method: string; status: number } | null = null;

function stripe(method: string, path: string, authorization: string): FetchLikeResponse {
  if (stripeRefuses?.method === method) {
    return json(stripeRefuses.status, { error: { message: 'Stripe refused the request' } });
  }
  if (method === 'POST' && path === '/v1/webhook_endpoints') {
    endpointSeq += 1;
    const id = `we_retype_${endpointSeq}`;
    stripeEndpoints.set(id, authorization);
    return json(200, { id, secret: `whsec_retype_${endpointSeq}` });
  }
  const id = decodeURIComponent(path.slice('/v1/webhook_endpoints/'.length));
  if (method === 'DELETE' && stripeEndpoints.get(id) === authorization) {
    stripeEndpoints.delete(id);
    return json(200, { id, deleted: true });
  }
  return json(404, { error: { message: 'No such webhook endpoint' } });
}

function github(method: string, path: string, body: string): FetchLikeResponse {
  if (githubRefuses?.method === method) {
    const { status, message, headers } = githubRefuses;
    return respond(status, 'application/json', JSON.stringify({ message }), headers);
  }
  if (method === 'POST' && path.endsWith('/hooks')) {
    // One repository holds one hook per URL, as GitHub does.
    const url = String((JSON.parse(body) as { config?: { url?: string } }).config?.url);
    if ([...githubHooks].some((h) => h.startsWith(`${path}/`) && githubHookUrls.get(h) === url)) {
      return json(422, {
        message: 'Validation Failed',
        errors: [{ message: 'Hook already exists on this repository' }],
      });
    }
    hookSeq += 1;
    githubHooks.add(`${path}/${hookSeq}`);
    githubHookUrls.set(`${path}/${hookSeq}`, url);
    return json(201, { id: hookSeq });
  }
  if (method === 'DELETE' && githubHooks.delete(path)) return respond(204, 'application/json', '');
  return json(404, { message: 'Not Found' });
}

function typeform(method: string, path: string, authorization: string): FetchLikeResponse {
  if (typeformRefuses?.method === method) return json(typeformRefuses.status, { code: 'REFUSED' });
  const hook = /^\/forms\/([^/]+)\/webhooks\/([^/]+)$/.exec(path);
  const key = hook ? `${decodeURIComponent(hook[1]!)}/${decodeURIComponent(hook[2]!)}` : '';
  if (method === 'PUT' && hook) {
    typeformHooks.set(key, authorization);
    return json(200, { tag: decodeURIComponent(hook[2]!), enabled: true });
  }
  if (method === 'DELETE' && typeformHooks.delete(key)) return respond(204, 'application/json', '');
  return json(404, { code: 'NOT_FOUND' });
}

// Live Linear webhooks → the URL each delivers to; the SDK's Linear trigger swallows a failed delete.
const linearHooks = new Map<string, string>();
let linearSeq = 0;
let linearRefusesDelete = false;
// When set, the next Linear webhook delete waits for it.
let linearDeleteGate: Promise<void> | null = null;

function linear(body: string): FetchLikeResponse {
  const { query, variables } = JSON.parse(body) as {
    query: string;
    variables: { input?: { url: string }; id?: string };
  };
  if (query.includes('webhookCreate')) {
    linearSeq += 1;
    const id = `lin_${linearSeq}`;
    linearHooks.set(id, String(variables.input?.url));
    return json(200, {
      data: { webhookCreate: { success: true, webhook: { id, enabled: true, secret: `lsec_${linearSeq}` } } },
    });
  }
  if (linearRefusesDelete) return json(503, { errors: [{ message: 'Service unavailable' }] });
  linearHooks.delete(String(variables.id));
  return json(200, { data: { webhookDelete: { success: true } } });
}

function answer(method: string, url: URL, authorization: string, body: string): FetchLikeResponse {
  if (url.host === 'api.stripe.com') return stripe(method, url.pathname, authorization);
  if (url.host === 'api.github.com') return github(method, url.pathname, body);
  if (url.host === 'api.linear.app') return linear(body);
  if (url.host === 'api.typeform.com') return typeform(method, url.pathname, authorization);
  return json(404, {});
}

const webhookFetch: FetchLike = (input, init) => {
  const method = (init?.method ?? 'GET').toUpperCase();
  const url = new URL(String(input));
  const authorization = headerOf(init?.headers, 'authorization');
  const body = typeof init?.body === 'string' ? init.body : '';
  providerCalls.push({ method, url: url.toString(), body, authorization });
  const linearGate = linearDeleteGate;
  if (linearGate && url.host === 'api.linear.app' && body.includes('webhookDelete')) {
    linearDeleteGate = null;
    return linearGate.then(() => answer(method, url, authorization, body));
  }
  const gate = deleteGate;
  if (method === 'DELETE' && gate && url.pathname.endsWith(`/${gate.handle}`)) {
    deleteGate = null;
    gate.reached();
    return gate.release.then(() => answer(method, url, authorization, body));
  }
  return Promise.resolve(answer(method, url, authorization, body));
};

let feed = { contentType: 'application/json', body: '[]' };
let feedDown = false;

const rss = (items: Array<{ guid: string; title: string }>): typeof feed => ({
  contentType: 'application/rss+xml',
  body: `<rss><channel>${items
    .map((i) => `<item><guid>${i.guid}</guid><title>${i.title}</title></item>`)
    .join('')}</channel></rss>`,
});

const conversations: Array<{ id: string; created_at: number }> = [];

// Intercom's search applies the `created_at >` filter it is sent, as the real one does.
function intercomSearch(body: unknown): FetchLikeResponse {
  const search = JSON.parse(String(body)) as { query: { value: Array<{ value: string }> } };
  const since = Number(search.query.value[0]!.value);
  const matched = conversations
    .filter((c) => c.created_at > since)
    .sort((a, b) => a.created_at - b.created_at);
  return json(200, { conversations: matched, pages: {} });
}

const contacts: Array<{ id: string; createdAt: string }> = [];

// When set, the next HubSpot search waits for `release`, reporting through `reached` that it has started.
let hubspotGate: { reached: () => void; release: Promise<void> } | null = null;

// HubSpot's search applies the `createdate GT` filter (epoch ms) it is sent, as the real one does.
function hubspotSearch(body: unknown): Promise<FetchLikeResponse> {
  const search = JSON.parse(String(body)) as { filterGroups: Array<{ filters: Array<{ value: string }> }> };
  const since = Number(search.filterGroups[0]!.filters[0]!.value);
  const results = contacts
    .filter((c) => Date.parse(c.createdAt) > since)
    .map((c) => ({ ...c, properties: {} }));
  const gate = hubspotGate;
  hubspotGate = null;
  if (!gate) return Promise.resolve(json(200, { results }));
  gate.reached();
  return gate.release.then(() => json(200, { results }));
}

const pollingFetch: FetchLike = (input, init) => {
  const url = String(input);
  if (url === 'https://api.intercom.io/conversations/search')
    return Promise.resolve(intercomSearch(init?.body));
  if (url === 'https://api.hubapi.com/crm/v3/objects/contacts/search') return hubspotSearch(init?.body);
  if (feedDown) return Promise.resolve(respond(503, 'text/plain', 'unavailable'));
  return Promise.resolve(respond(200, feed.contentType, feed.body));
};

function triggerDoc(
  nodeType: string,
  parameters: Record<string, unknown>,
  name: string,
  echo = 'title',
  triggerId = 'trigger',
): Record<string, unknown> {
  return {
    version: '1.0',
    name,
    description: '',
    nodes: [
      {
        id: triggerId,
        name: 'When it happens',
        node_type: nodeType,
        type_version: 1,
        parameters,
        position: { x: 0, y: 0 },
        metadata: { trigger: true },
      },
      {
        id: 'announce',
        name: 'Announce',
        node_type: 'text.concat',
        type_version: 1,
        parameters: { texts: ['fired: ', `{{trigger.${echo}}}`], separator: '' },
        position: { x: 300, y: 0 },
        metadata: {},
      },
    ],
    edges: [
      {
        id: 'e-trigger-announce',
        source_node_id: triggerId,
        source_port: 0,
        target_node_id: 'announce',
        target_port: 0,
        port_type: 'main',
      },
    ],
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

// A schedule whose run sits in a six-second wait before it announces.
function waitingScheduleDoc(intervalMinutes: number): Record<string, unknown> {
  const doc = triggerDoc(
    'orchestr:schedule',
    { interval_minutes: intervalMinutes },
    'waiting run',
    'scheduled_at',
  );
  const [trigger, announce] = doc.nodes as Array<Record<string, unknown>>;
  const edge = (from: string, to: string): Record<string, unknown> => ({
    id: `e-${from}-${to}`,
    source_node_id: from,
    source_port: 0,
    target_node_id: to,
    target_port: 0,
    port_type: 'main',
  });
  return {
    ...doc,
    nodes: [
      trigger,
      {
        id: 'pause',
        name: 'Pause',
        node_type: 'orchestr:wait_for_duration',
        type_version: 1,
        parameters: { amount: 0.1, unit: 'minutes' },
        position: { x: 150, y: 0 },
        metadata: {},
      },
      announce,
    ],
    edges: [edge('trigger', 'pause'), edge('pause', 'announce')],
  };
}

describe('changing a live trigger (e2e, isolated DB, fake providers)', () => {
  let app: INestApplication;
  let db: Client;
  let dbUrl = '';

  const userA = randomUUID();
  const personalA = randomUUID();
  // The owner acts in several workspaces, which only a signed-in session does: a key acts in one.
  let sessionA = '';

  let orgId = '';
  let createSpy: jest.SpyInstance;
  let deleteSpy: jest.SpyInstance;
  let listSpy: jest.SpyInstance;
  const warnSpy = jest.spyOn(Logger.prototype, 'warn');
  const warnings = (since = 0): string[] => warnSpy.mock.calls.slice(since).map((call) => String(call[0]));

  const asA = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${sessionA}`);
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const converge = (wfId: string): Promise<void> => app.get(TriggerReconcilerService).reconcile(wfId);
  const retried = (): Promise<void> => app.get(TriggerReconcilerService).retriesSettled();
  const reconcile = async (wfId: string): Promise<void> => {
    await converge(wfId);
    await retried();
  };

  const deploy = async (doc: Record<string, unknown>, org = orgId): Promise<string> => {
    const res = await asA(
      http().post('/api/deploy').set('X-Org-Id', org).send({ workflow_json: doc }),
    ).expect(201);
    return res.body.workflow_id as string;
  };

  const publish = async (wfId: string, doc: Record<string, unknown>, org = orgId): Promise<void> => {
    const versions = await asA(http().get(`/api/workflows/${wfId}/versions`).set('X-Org-Id', org)).expect(
      200,
    );
    const head = (versions.body.versions as Array<{ id: string; version_number: number }>).reduce((a, b) =>
      b.version_number > a.version_number ? b : a,
    );
    await asA(
      http()
        .post(`/api/workflows/${wfId}/commit`)
        .set('X-Org-Id', org)
        .send({ workflow_ir: doc, commit_message: 'retype', base_version_id: head.id }),
    ).expect(201);
    await asA(http().post(`/api/workflows/${wfId}/publish`).set('X-Org-Id', org).send({})).expect(201);
  };

  const commitAndPublish = async (wfId: string, doc: Record<string, unknown>, org = orgId): Promise<void> => {
    await publish(wfId, doc, org);
    await reconcile(wfId);
  };

  interface ActivationRow {
    id: string;
    environment_id: string;
    kind: string;
    trigger_type: string;
    composio_trigger_instance_id: string | null;
    last_error: string | null;
    webhook_url: string | null;
    materialized: Record<string, unknown> | null;
  }

  const activations = async (wfId: string): Promise<ActivationRow[]> =>
    (
      await db.query<ActivationRow>(
        `SELECT id, environment_id, kind, trigger_type, composio_trigger_instance_id, last_error, webhook_url,
                materialized
           FROM runtime_trigger_activations WHERE workflow_id = $1`,
        [wfId],
      )
    ).rows;

  const activationIn = async (wfId: string, envId: string): Promise<ActivationRow> => {
    const rows = (await activations(wfId)).filter((r) => r.environment_id === envId);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };

  const activation = async (wfId: string): Promise<ActivationRow> => {
    const rows = await activations(wfId);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };

  const stored = async <T>(activationId: string, key: string): Promise<T | null> => {
    const rows = await db.query<{ value: T }>(
      `SELECT value FROM runtime_activation_store WHERE activation_id = $1 AND key = $2`,
      [activationId, key],
    );
    return rows.rows[0]?.value ?? null;
  };

  // The app's handle inside the stored record (a bare handle where an earlier build stored one).
  const registration = async (activationId: string): Promise<Record<string, unknown> | null> => {
    const value = await stored<Record<string, unknown>>(activationId, 'webhook.registration');
    return (value?.registration as Record<string, unknown> | undefined) ?? value;
  };

  const endpointOf = async (activationId: string): Promise<string> =>
    String((await registration(activationId))?.subscriptionId);

  const typeformHookOf = async (activationId: string): Promise<string> => {
    const handle = await registration(activationId);
    return `${String(handle?.formId)}/${String(handle?.subscriptionId)}`;
  };

  const typeformDeletes = (since = 0): string[] =>
    providerCalls
      .slice(since)
      .filter((c) => c.method === 'DELETE' && c.url.includes('api.typeform.com'))
      .map((c) => c.url);

  const hookUrls = (since = 0): string[] =>
    providerCalls
      .slice(since)
      .filter(
        (c) => c.method === 'POST' && c.url.startsWith('https://api.github.com/') && c.url.endsWith('/hooks'),
      )
      .map((c) => String((JSON.parse(c.body) as { config: { url: string } }).config.url));

  const hookOf = async (repo: string, activationId: string): Promise<string> =>
    `/repos/acme/${repo}/hooks/${await endpointOf(activationId)}`;

  const subscribedEvents = (since = 0): string[] =>
    providerCalls
      .slice(since)
      .filter((c) => c.method === 'POST' && c.url.endsWith('/v1/webhook_endpoints'))
      .map((c) => new URLSearchParams(c.body).get('enabled_events[0]') ?? '');

  const deletedEndpoints = (since = 0): string[] =>
    providerCalls
      .slice(since)
      .filter((c) => c.method === 'DELETE' && c.url.includes('/v1/webhook_endpoints/'))
      .map((c) => decodeURIComponent(c.url.slice(c.url.lastIndexOf('/') + 1)));

  const retired = async (wfId: string): Promise<Array<{ hook: string; last_error: string | null }>> =>
    (
      await db.query<{ hook: string; last_error: string | null }>(
        `SELECT webhook->'registration'->>'subscriptionId' AS hook, last_error
           FROM trigger_retired_webhooks WHERE workflow_id = $1 ORDER BY created_at`,
        [wfId],
      )
    ).rows;

  // A DELETE of `handle` that waits until `release()`; `reached` resolves once it has been sent.
  const gateDelete = (handle: string): { reached: Promise<void>; release: () => void } => {
    let sent = (): void => undefined;
    let release = (): void => undefined;
    const reached = new Promise<void>((resolve) => (sent = resolve));
    deleteGate = { handle, reached: sent, release: new Promise<void>((resolve) => (release = resolve)) };
    return { reached, release: () => release() };
  };

  const deliverStripe = (wfId: string, secret: unknown, event: Record<string, unknown>): request.Test => {
    const raw = JSON.stringify({ object: 'event', created: 1700000000, livemode: false, ...event });
    const t = '1700000000';
    const sig = createHmac('sha256', String(secret)).update(`${t}.${raw}`).digest('hex');
    return http()
      .post(`/api/hooks/${wfId}/production`)
      .set('Content-Type', 'application/json')
      .set('stripe-signature', `t=${t},v1=${sig}`)
      .send(raw);
  };

  // A signed Typeform submission to the workflow's production intake, answered with the run it started.
  const fireTypeform = async (
    wfId: string,
    activationId: string,
    token: string,
    env = 'production',
  ): Promise<Record<string, unknown>> => {
    const record = await stored<{ secret: string }>(activationId, 'webhook.registration');
    const raw = JSON.stringify({
      event_id: `evt_${token}`,
      event_type: 'form_response',
      form_response: { form_id: 'form', token, answers: [] },
    });
    const sig = `sha256=${createHmac('sha256', String(record?.secret)).update(raw).digest('base64')}`;
    const fired = await http()
      .post(`/api/hooks/${wfId}/${env}`)
      .set('Content-Type', 'application/json')
      .set('typeform-signature', sig)
      .send(raw)
      .expect(202);
    return awaitRun(fired.body.run_id as string);
  };

  // Resolves once a two-key advisory lock in this database has a waiter: a reconcile queued behind a poll.
  const activationLockWaiter = async (): Promise<void> => {
    for (let i = 0; i < 400; i++) {
      const { rows } = await db.query(
        `SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database
          WHERE l.locktype = 'advisory' AND l.objsubid = 2 AND NOT l.granted AND d.datname = current_database()`,
      );
      if (rows.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };

  const poll = async (): Promise<void> => {
    await app.get(TriggersService).checkSchedules();
    await app.get(TriggersService).checkAppTriggers();
  };

  // Publish while the publish's own reconcile is held back, as a busy queue holds it.
  const publishUnreconciled = async (wfId: string, doc: Record<string, unknown>): Promise<void> => {
    const held = jest.spyOn(app.get(TriggerReconcilerService), 'reconcile').mockResolvedValue();
    try {
      await commitAndPublish(wfId, doc);
    } finally {
      held.mockRestore();
    }
  };

  const announced = async (runId: string): Promise<unknown> =>
    ((await awaitRun(runId)).outputs as Record<string, unknown>).announce;

  const triggerRuns = async (wfId: string): Promise<Array<{ run_id: string }>> => {
    const rows = await db.query<{ run_id: string }>(
      `SELECT run_id FROM runtime_runs WHERE workflow_id = $1 AND source = 'trigger' ORDER BY started_at`,
      [wfId],
    );
    return rows.rows;
  };

  async function awaitRun(runId: string): Promise<Record<string, unknown>> {
    let run: Record<string, unknown> = {};
    for (let i = 0; i < 50; i++) {
      const r = await asA(http().get(`/api/runs/${runId}`)).expect(200);
      run = r.body as Record<string, unknown>;
      if (run.status === 'completed' || run.status === 'error') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return run;
  }

  const tokenConnection = async (provider: string, token: string, org: string): Promise<string> => {
    const id = randomUUID();
    const credential = app.get(EncryptionService).encryptToken(JSON.stringify({ value: token }));
    await db.query(
      `INSERT INTO connections (id, user_id, provider, auth_type, credential, created_at, status, org_id)
       VALUES ($1, $2, $3, 'token', $4, now(), 'active', $5)`,
      [id, userA, provider, credential, org],
    );
    return id;
  };

  const productionOf = async (org: string): Promise<string> => {
    const env = await db.query<{ id: string }>(
      `SELECT id FROM environments WHERE org_id = $1 AND lower(name) = 'production'`,
      [org],
    );
    return env.rows[0]!.id;
  };

  // A workspace of its own, so moving its slots reconciles no other test's workflows.
  const workspace = async (name: string): Promise<{ org: string; production: string }> => {
    const created = await asA(http().post('/api/orgs').send({ name })).expect(201);
    const org = created.body.id as string;
    return { org, production: await productionOf(org) };
  };

  const assignSlot = (org: string, envId: string, appSlug: string, connectionId: string): request.Test =>
    asA(
      http()
        .put(`/api/environments/${envId}/slots/${appSlug}`)
        .set('X-Org-Id', org)
        .send({ connection_id: connectionId }),
    ).expect(200);

  const createEnv = async (org: string, name: string): Promise<string> => {
    const res = await asA(http().post('/api/environments').set('X-Org-Id', org).send({ name })).expect(201);
    return res.body.id as string;
  };

  const promoteOnly = async (org: string, wfId: string, environment: string): Promise<void> => {
    const versions = await asA(http().get(`/api/workflows/${wfId}/versions`).set('X-Org-Id', org)).expect(
      200,
    );
    const head = (versions.body.versions as Array<{ id: string; version_number: number }>).reduce((a, b) =>
      b.version_number > a.version_number ? b : a,
    );
    await asA(
      http()
        .post(`/api/workflows/${wfId}/promote`)
        .set('X-Org-Id', org)
        .send({ environment, version_id: head.id }),
    ).expect(201);
  };

  const promote = async (org: string, wfId: string, environment: string): Promise<void> => {
    await promoteOnly(org, wfId, environment);
    await reconcile(wfId);
  };

  const { gateEmits, holdQuery, lockWaiters } = lockProbes(
    () => app,
    () => db,
  );

  const eventually = async (done: () => Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 50; i++) {
      if (await done()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('never converged');
  };

  const renameEnv = (org: string, envId: string, name: string, confirmed?: unknown): request.Test =>
    asA(
      http()
        .patch(`/api/environments/${envId}`)
        .set('X-Org-Id', org)
        .send({ name, ...(confirmed ? { confirm_url_changes: confirmed } : {}) }),
    );

  // No reconcile from the test: the rename itself must start the one that moves the webhook.
  const movedTo = async (
    wfId: string,
    envId: string,
    name: string,
    settle = true,
  ): Promise<ActivationRow> => {
    await eventually(async () =>
      String((await activationIn(wfId, envId)).materialized?.webhookUrl).endsWith(`/${name}`),
    );
    if (settle) await retried();
    return activationIn(wfId, envId);
  };

  const typeformUrls = (since = 0): string[] =>
    providerCalls
      .slice(since)
      .filter((c) => c.method === 'PUT' && c.url.includes('api.typeform.com'))
      .map((c) => String((JSON.parse(c.body) as { url: string }).url));

  const pointersAt = async (envId: string): Promise<unknown[]> =>
    (await db.query(`SELECT 1 FROM workflow_env_pointers WHERE environment_id = $1`, [envId])).rows;

  const envExists = async (envId: string): Promise<boolean> =>
    (await db.query(`SELECT 1 FROM environments WHERE id = $1`, [envId])).rows.length === 1;

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    dbUrl = e2eUrl;
    db = new Client({ connectionString: e2eUrl });
    await db.connect();

    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'retype@e2e.local', 'Retype', now(), now())`,
      [userA],
    );
    await insertPersonalOrgs(db, { id: personalA, userId: userA, name: 'Retype' });
    sessionA = await sessionFor(db, userA, SECRET_KEY);

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SDK_WEBHOOK_FETCH)
      .useValue(webhookFetch)
      .overrideProvider(SDK_POLLING_FETCH)
      .useValue(pollingFetch)
      .overrideProvider(WEBHOOK_DELETE_WAIT_MS)
      .useValue(1_000)
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: () =>
          Promise.resolve({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }),
      })
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);

    const org = await asA(http().post('/api/orgs').send({ name: 'Acme' })).expect(201);
    orgId = org.body.id as string;
    await seedPlatformKeyEverywhere(app, 'composio_api_key', 'ck_e2e_fake_key');
    listComposioTriggers(
      app.get(ComposioProvider),
      'acmecrm.new_deal',
      'acmecrm.deal_won',
      'acmecrm.deal_lost',
      'stripe.subscription_created',
    );

    const composio = app.get(ComposioTriggerProvider);
    createSpy = jest
      .spyOn(composio, 'createTriggerInstance')
      .mockImplementation((_scope, input: { slug: string }) =>
        Promise.resolve(`ti_${input.slug.toLowerCase()}`),
      );
    deleteSpy = jest.spyOn(composio, 'deleteTriggerInstance').mockResolvedValue();
    listSpy = jest.spyOn(composio, 'listInstances').mockResolvedValue([]);

    const production = await productionOf(orgId);
    // Registered webhooks and SDK polling run on the direct rail: a token connection per app slot.
    for (const [appSlug, token] of [
      ['stripe', 'sk_test_e2e'],
      ['github', 'ghp_e2e'],
      ['hubspot', 'pat-e2e'],
      ['intercom', 'ic_e2e'],
      ['typeform', 'tfp_e2e'],
    ]) {
      const conn = await tokenConnection(appSlug!, token!, orgId);
      await db.query(
        `INSERT INTO environment_connections (environment_id, app, connection_id) VALUES ($1, $2, $3)`,
        [production, appSlug, conn],
      );
    }
    // The Composio subscription rail needs a managed, active connection.
    const managed = await app.get(ConnectionsService).createManaged(userA, 'acmecrm', 'ca_retype');
    await app.get(ConnectionsService).setStatus(managed.id, 'active');
    await db.query(
      `INSERT INTO environment_connections (environment_id, app, connection_id) VALUES ($1, 'acmecrm', $2)`,
      [production, managed.id],
    );
  }, 30_000);

  afterAll(async () => {
    createSpy.mockRestore();
    deleteSpy.mockRestore();
    listSpy.mockRestore();
    warnSpy.mockRestore();
    await app.close();
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  afterEach(() => {
    deleteGate = null;
    stripeRefuses = null;
    githubRefuses = null;
    typeformRefuses = null;
    feedDown = false;
  });

  it('registered webhook: the old endpoint is deleted and the new event type is registered', async () => {
    const mark = providerCalls.length;
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'retype stripe', 'chargeId'));
    const before = await activation(wfId);
    const oldEndpoint = await endpointOf(before.id);
    expect(oldEndpoint).toMatch(/^we_retype_/);
    expect(subscribedEvents(mark)).toEqual(['customer.created']);

    await commitAndPublish(wfId, triggerDoc('stripe.payment_succeeded', {}, 'retype stripe', 'chargeId'));

    const after = await activation(wfId);
    expect(after).toMatchObject({ kind: 'registered_webhook', trigger_type: 'stripe.payment_succeeded' });
    expect(after.last_error).toBeNull();
    expect(deletedEndpoints(mark)).toEqual([oldEndpoint]);
    expect(subscribedEvents(mark)).toEqual(['customer.created', 'charge.succeeded']);
    const fresh = await registration(after.id);
    expect(fresh?.subscriptionId).not.toBe(oldEndpoint);

    // A delivery for the NEW event, signed with the NEW endpoint's secret, verifies and fires.
    const raw = JSON.stringify({
      id: 'evt_retype_1',
      object: 'event',
      type: 'charge.succeeded',
      created: 1700000000,
      livemode: false,
      data: { object: { id: 'ch_retype_1', amount: 100, currency: 'usd', status: 'succeeded', paid: true } },
    });
    const t = '1700000000';
    const sig = createHmac('sha256', String(fresh?.signingSecret)).update(`${t}.${raw}`).digest('hex');
    const fired = await http()
      .post(`/api/hooks/${wfId}/production`)
      .set('Content-Type', 'application/json')
      .set('stripe-signature', `t=${t},v1=${sig}`)
      .send(raw)
      .expect(202);
    const run = await awaitRun(fired.body.run_id as string);
    expect(run.status).toBe('completed');
    expect((run.outputs as Record<string, unknown>).announce).toBe('fired: ch_retype_1');
  });

  it('registered webhook: changed props delete the hook from the OLD repository and register it on the new one', async () => {
    const wfId = await deploy(
      triggerDoc('github.new_push', { owner: 'acme', repo: 'old' }, 'retarget github'),
    );
    const before = await activation(wfId);
    const oldHook = `/repos/acme/old/hooks/${await endpointOf(before.id)}`;
    expect(githubHooks.has(oldHook)).toBe(true);

    await commitAndPublish(
      wfId,
      triggerDoc('github.new_push', { owner: 'globex', repo: 'new' }, 'retarget github'),
    );

    expect(githubHooks.has(oldHook)).toBe(false);
    expect(githubHooks.has(`/repos/globex/new/hooks/${await endpointOf(before.id)}`)).toBe(true);
    expect((await activation(wfId)).last_error).toBeNull();
  });

  it.each([
    ['half an emoji', 'cut \ud83d', 'cut �'],
    ['a NUL', 'a\0b', 'a�b'],
  ])(
    'registered webhook: %s in a setting of one trigger is made whole as it is sent, so it is set up like any other and stops none from being changed or deleted',
    async (_what, text, whole) => {
      const cut = await deploy(
        triggerDoc('github.new_push', { owner: 'acme', repo: 'cut', branch: text }, 'cut github'),
      );
      const { rows } = await db.query(
        `SELECT last_error, materialized -> 'props' ->> 'branch' AS branch FROM runtime_trigger_activations WHERE workflow_id = $1`,
        [cut],
      );
      expect(rows).toEqual([{ last_error: null, branch: whole }]);
      const wfId = await deploy(triggerDoc('github.new_push', { owner: 'acme', repo: 'beside' }, 'beside'));
      const oldHook = `/repos/acme/beside/hooks/${await endpointOf((await activation(wfId)).id)}`;

      await commitAndPublish(
        wfId,
        triggerDoc('github.new_push', { owner: 'globex', repo: 'beside' }, 'beside'),
      );

      const changed = await activation(wfId);
      expect(changed.last_error).toBeNull();
      expect(githubHooks.has(oldHook)).toBe(false);
      const newHook = `/repos/globex/beside/hooks/${await endpointOf(changed.id)}`;
      expect(githubHooks.has(newHook)).toBe(true);
      for (const id of [wfId, cut])
        await asA(http().delete(`/api/workflows/${id}`).set('X-Org-Id', orgId)).expect(200);
      expect(githubHooks.has(newHook)).toBe(false);
    },
  );

  it('a webhook whose setting an earlier release saved cut inside an emoji never stops another being deleted', async () => {
    const old = await deploy(
      triggerDoc('github.new_push', { owner: 'acme', repo: 'first', branch: 'CUT' }, 'cut earlier'),
    );
    await db.query('DELETE FROM runtime_trigger_activations WHERE workflow_id = $1', [old]);
    await db.query(
      `UPDATE workflow_versions SET workflow_ir = replace(replace(workflow_ir::text, 'CUT', $2), '"first"', '"earlier"')::json,
              workflow_json = replace(replace(workflow_json::text, 'CUT', $2), '"first"', '"earlier"')::json WHERE workflow_id = $1`,
      [old, String.raw`cut \ud83d`],
    );
    await reconcile(old);
    expect((await registration((await activation(old)).id))?.subscriptionId).toBeDefined();

    const wfId = await deploy(triggerDoc('github.new_push', { owner: 'acme', repo: 'beside' }, 'beside'));
    const hook = `/repos/acme/beside/hooks/${await endpointOf((await activation(wfId)).id)}`;
    expect(githubHooks.has(hook)).toBe(true);
    await commitAndPublish(
      wfId,
      triggerDoc('github.new_push', { owner: 'globex', repo: 'beside' }, 'beside'),
    );
    expect(githubHooks.has(hook)).toBe(false);
  });

  it("a slot swap deletes the endpoint with the OLD connection's key and registers anew with the new one", async () => {
    const { org, production } = await workspace('Slot swap');
    const first = await tokenConnection('stripe', 'sk_test_first', org);
    const second = await tokenConnection('stripe', 'sk_test_second', org);
    await assignSlot(org, production, 'stripe', first);
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'slot swap'), org);
    const { id } = await activation(wfId);
    const oldEndpoint = await endpointOf(id);
    expect(stripeEndpoints.get(oldEndpoint)).toBe('Bearer sk_test_first');

    await assignSlot(org, production, 'stripe', second);
    await reconcile(wfId);

    expect(stripeEndpoints.has(oldEndpoint)).toBe(false);
    expect(stripeEndpoints.get(await endpointOf(id))).toBe('Bearer sk_test_second');
    expect((await activation(wfId)).last_error).toBeNull();
  });

  it('an emptied slot deletes the endpoint with the connection that registered it', async () => {
    const { org, production } = await workspace('Emptied slot');
    await assignSlot(org, production, 'stripe', await tokenConnection('stripe', 'sk_test_only', org));
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'emptied slot'), org);
    const { id } = await activation(wfId);
    const endpoint = await endpointOf(id);

    await asA(http().delete(`/api/environments/${production}/slots/stripe`).set('X-Org-Id', org)).expect(200);
    await reconcile(wfId);

    expect(stripeEndpoints.has(endpoint)).toBe(false);
    expect(await registration(id)).toBeNull();
    expect((await activation(wfId)).last_error).toBe(
      'production has no Stripe account yet, so this trigger starts no runs. An owner or admin of the workspace picks one of their own under Integrations → Environments.',
    );
  });

  it('a retype whose new registration failed stands it up on the next reconcile', async () => {
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'failed retype'));
    const { id } = await activation(wfId);
    const mark = providerCalls.length;

    stripeRefuses = { method: 'POST', status: 500 };
    await commitAndPublish(wfId, triggerDoc('stripe.payment_succeeded', {}, 'failed retype'));
    stripeRefuses = null;
    expect((await activation(wfId)).last_error).toEqual(expect.any(String));
    expect(await registration(id)).toBeNull();

    await reconcile(wfId);

    expect(subscribedEvents(mark).at(-1)).toBe('charge.succeeded');
    expect(stripeEndpoints.has(await endpointOf(id))).toBe(true);
    expect(await activation(wfId)).toMatchObject({
      last_error: null,
      materialized: { kind: 'registered_webhook', triggerType: 'stripe.payment_succeeded' },
    });
  });

  it('a row an earlier build left pointing at the new type, with the old registration live, is repaired once', async () => {
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'left by an earlier build'));
    const { id } = await activation(wfId);
    const oldEndpoint = await endpointOf(id);

    // What a released build's promote left: the row retyped, nothing torn down, nothing recorded as live.
    await publishUnreconciled(wfId, triggerDoc('stripe.payment_succeeded', {}, 'left by an earlier build'));
    await db.query(
      `UPDATE runtime_trigger_activations a
          SET trigger_type = 'stripe.payment_succeeded', materialized = NULL, version_id = p.version_id
         FROM workflow_env_pointers p
        WHERE a.id = $1 AND p.workflow_id = a.workflow_id AND p.environment_id = a.environment_id`,
      [id],
    );
    await db.query(
      `UPDATE runtime_activation_store SET value = (value::jsonb -> 'registration')::json
        WHERE activation_id = $1 AND key = 'webhook.registration'`,
      [id],
    );
    const mark = providerCalls.length;

    await reconcile(wfId);
    await reconcile(wfId);

    expect(deletedEndpoints(mark)).toEqual([oldEndpoint]);
    expect(subscribedEvents(mark)).toEqual(['charge.succeeded']);
    expect(stripeEndpoints.has(oldEndpoint)).toBe(false);
    expect((await activation(wfId)).materialized).toMatchObject({ triggerType: 'stripe.payment_succeeded' });
  });

  it('an old webhook whose delete fails moves off the trigger, which goes live, and a later reconcile deletes it', async () => {
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'stubborn endpoint'));
    const { id } = await activation(wfId);
    const oldEndpoint = await endpointOf(id);

    stripeRefuses = { method: 'DELETE', status: 500 };
    await commitAndPublish(wfId, triggerDoc('stripe.payment_succeeded', {}, 'stubborn endpoint'));
    stripeRefuses = null;

    const fresh = await endpointOf(id);
    expect(fresh).not.toBe(oldEndpoint);
    expect(stripeEndpoints.has(oldEndpoint)).toBe(true);
    expect(stripeEndpoints.has(fresh)).toBe(true);
    expect(await activation(wfId)).toMatchObject({
      last_error: null,
      materialized: { triggerType: 'stripe.payment_succeeded' },
    });
    expect(await retired(wfId)).toEqual([
      { hook: oldEndpoint, last_error: expect.stringMatching(/HTTP 500/) },
    ]);

    await reconcile(wfId);

    expect(stripeEndpoints.has(oldEndpoint)).toBe(false);
    expect(stripeEndpoints.has(fresh)).toBe(true);
    expect(await retired(wfId)).toEqual([]);
    expect((await activation(wfId)).last_error).toBeNull();
  });

  it('a removed trigger whose webhook delete fails is gone at once, and adding it back stands up a live registration', async () => {
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'removed and re-added', 'customerId'));
    const oldEndpoint = await endpointOf((await activation(wfId)).id);

    stripeRefuses = { method: 'DELETE', status: 500 };
    await commitAndPublish(wfId, triggerDoc('orchestr:trigger', {}, 'removed and re-added'));
    expect(await activations(wfId)).toEqual([]);
    expect(stripeEndpoints.has(oldEndpoint)).toBe(true);
    expect(await retired(wfId)).toEqual([
      { hook: oldEndpoint, last_error: expect.stringMatching(/HTTP 500/) },
    ]);

    // The identical trigger comes back while the old delete is still refused.
    await commitAndPublish(wfId, triggerDoc('stripe.new_customer', {}, 'removed and re-added', 'customerId'));
    stripeRefuses = null;
    await reconcile(wfId);

    const back = await activation(wfId);
    const live = await registration(back.id);
    expect(live?.subscriptionId).not.toBe(oldEndpoint);
    expect(stripeEndpoints.has(String(live?.subscriptionId))).toBe(true);
    expect(stripeEndpoints.has(oldEndpoint)).toBe(false);
    expect(await retired(wfId)).toEqual([]);
    expect(back).toMatchObject({
      last_error: null,
      materialized: { kind: 'registered_webhook', triggerType: 'stripe.new_customer' },
    });

    const fired = await deliverStripe(wfId, live?.signingSecret, {
      id: 'evt_back_1',
      type: 'customer.created',
      data: { object: { id: 'cus_back_1' } },
    }).expect(202);
    const run = await awaitRun(fired.body.run_id as string);
    expect(run.status).toBe('completed');
    expect((run.outputs as Record<string, unknown>).announce).toBe('fired: cus_back_1');
  });

  it('a removed schedule never fires while the webhook it replaced still awaits its delete', async () => {
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'removed schedule'));
    const endpoint = await endpointOf((await activation(wfId)).id);

    stripeRefuses = { method: 'DELETE', status: 500 };
    await commitAndPublish(
      wfId,
      triggerDoc('orchestr:schedule', { interval_minutes: 5 }, 'removed schedule'),
    );
    expect(await activation(wfId)).toMatchObject({ kind: 'schedule' });
    await commitAndPublish(wfId, triggerDoc('orchestr:trigger', {}, 'removed schedule'));

    // Long past due, were anything still scheduled.
    await db.query(
      `UPDATE runtime_trigger_activations SET created_at = now() - interval '1 day' WHERE workflow_id = $1`,
      [wfId],
    );
    await poll();

    expect(await triggerRuns(wfId)).toEqual([]);
    expect(await activations(wfId)).toEqual([]);
    expect(await retired(wfId)).toEqual([{ hook: endpoint, last_error: expect.any(String) }]);
  });

  it("a pending delete whose account was deleted is given up, and the trigger on the slot's new account is healthy", async () => {
    const { org, production } = await workspace('Deleted account');
    const first = await tokenConnection('stripe', 'sk_test_deleted', org);
    await assignSlot(org, production, 'stripe', first);
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'deleted account'), org);
    const { id } = await activation(wfId);
    const original = await endpointOf(id);

    stripeRefuses = { method: 'DELETE', status: 500 };
    await commitAndPublish(wfId, triggerDoc('stripe.payment_succeeded', {}, 'deleted account'), org);
    stripeRefuses = null;
    const replaced = await endpointOf(id);

    const mark = warnSpy.mock.calls.length;
    await asA(http().delete(`/api/orgs/${org}/clusters/connections/${first}`)).expect(200);
    const second = await tokenConnection('stripe', 'sk_test_replacement', org);
    await assignSlot(org, production, 'stripe', second);
    await reconcile(wfId);

    expect(await activation(wfId)).toMatchObject({
      last_error: null,
      materialized: { triggerType: 'stripe.payment_succeeded', connection: { connectionId: second } },
    });
    expect(stripeEndpoints.get(await endpointOf(id))).toBe('Bearer sk_test_replacement');
    expect(await retired(wfId)).toEqual([]);
    // Nothing can delete the first account's endpoints any more, so the operator is told which they are.
    expect(stripeEndpoints.has(original)).toBe(true);
    expect(stripeEndpoints.has(replaced)).toBe(true);
    const abandoned = warnings(mark).filter((w) => w.includes('can never be deleted'));
    expect(abandoned).toEqual(
      expect.arrayContaining([expect.stringContaining(original), expect.stringContaining(replaced)]),
    );
  });

  it('a pending delete the app answers with 403 is named in the log and shows nowhere on the trigger, and the app is asked again only with a later key', async () => {
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'rejected credential'));
    const { id } = await activation(wfId);
    const original = await endpointOf(id);
    stripeRefuses = { method: 'DELETE', status: 403 };
    const mark = warnSpy.mock.calls.length;
    await commitAndPublish(wfId, triggerDoc('stripe.payment_succeeded', {}, 'rejected credential'));
    await reconcile(wfId);

    expect(warnings(mark)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(new RegExp(`${original} .*was not deleted, and its delete is kept.*HTTP 403`)),
      ]),
    );
    const kept = [{ hook: original, last_error: expect.stringMatching(/HTTP 403/) }];
    expect(await retired(wfId)).toEqual(kept);
    const { body } = await asA(http().get(`/api/triggers/activations?workflow_id=${wfId}`)).expect(200);
    expect(body.activations).toEqual([
      expect.objectContaining({ listening: true, last_error: null, trouble: null }),
    ]);
    expect((await db.query(`SELECT 1 FROM failure_alerts WHERE workflow_id = $1`, [wfId])).rows).toEqual([]);

    const asked = providerCalls.length;
    stripeRefuses = null;
    await reconcile(wfId);
    await app.get(TriggerReconcilerService).sweepAll();
    await retried();
    expect(providerCalls.slice(asked).filter((call) => call.url.endsWith(original))).toEqual([]);
    expect(await retired(wfId)).toEqual(kept);

    await db.query(
      `UPDATE connections SET key_revision = key_revision + 1
        WHERE id = (SELECT connection_id FROM runtime_trigger_activations WHERE id = $1)`,
      [id],
    );
    await reconcile(wfId);
    expect(stripeEndpoints.has(original)).toBe(false);
    expect(await retired(wfId)).toEqual([]);
  });

  it('a GitHub hook delete refused by a rate limit is retried, never given up', async () => {
    const wfId = await deploy(
      triggerDoc('github.new_push', { owner: 'acme', repo: 'limited' }, 'rate limited'),
    );
    const hookId = await endpointOf((await activation(wfId)).id);
    const hook = `/repos/acme/limited/hooks/${hookId}`;

    githubRefuses = {
      method: 'DELETE',
      status: 403,
      message: 'API rate limit exceeded',
      headers: { 'x-ratelimit-remaining': '0' },
    };
    await commitAndPublish(
      wfId,
      triggerDoc('github.new_issue', { owner: 'acme', repo: 'limited' }, 'rate limited'),
    );
    githubRefuses = null;
    expect(githubHooks.has(hook)).toBe(true);
    expect(await retired(wfId)).toEqual([{ hook: hookId, last_error: expect.stringMatching(/HTTP 403/) }]);

    await reconcile(wfId);

    expect(githubHooks.has(hook)).toBe(false);
    expect(await retired(wfId)).toEqual([]);
  });

  it('a delete that failed is kept and retried whatever the text of its error, which can quote what an app answered to renewing a sign-in', async () => {
    const at = (nodeType: string) => triggerDoc(nodeType, { owner: 'acme', repo: 'odd' }, 'odd answer');
    const wfId = await deploy(at('github.new_push'));
    const hookId = await endpointOf((await activation(wfId)).id);
    const disable = jest.spyOn(app.get(SdkWebhookProvider), 'disable');
    const kept = (word: string) => [{ hook: hookId, last_error: `\ufffd ${word} \ufffd` }];

    disable.mockRejectedValue(new Error('\0 first \ud83d'));
    await commitAndPublish(wfId, at('github.new_issue'));
    expect(await retired(wfId)).toEqual(kept('first'));
    disable.mockRejectedValue(new Error('\0 again \ud83d'));
    await reconcile(wfId);
    expect(await retired(wfId)).toEqual(kept('again'));
    disable.mockRestore();
    await reconcile(wfId);

    expect(githubHooks.has(`/repos/acme/odd/hooks/${hookId}`)).toBe(false);
    expect(await retired(wfId)).toEqual([]);
  });

  it('a GitHub hook its key may not delete is named in the log with its repository, and given up only once its account is gone', async () => {
    const wfId = await deploy(
      triggerDoc('github.new_push', { owner: 'acme', repo: 'revoked' }, 'revoked github'),
    );
    const hookId = await endpointOf((await activation(wfId)).id);

    githubRefuses = { method: 'DELETE', status: 401, message: 'Bad credentials' };
    const mark = warnSpy.mock.calls.length;
    await commitAndPublish(
      wfId,
      triggerDoc('github.new_issue', { owner: 'acme', repo: 'revoked' }, 'revoked github'),
    );

    expect(warnings(mark)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          new RegExp(
            `github.new_push webhook ${hookId} .*acme.*revoked.*was not deleted, and its delete is kept`,
          ),
        ),
      ]),
    );
    expect(await retired(wfId)).toEqual([{ hook: hookId, last_error: expect.stringMatching(/HTTP 401/) }]);
  });

  it('a Typeform slot swap whose delete fails keeps the webhook the new account upserted under the same tag', async () => {
    const { org, production } = await workspace('Typeform swap');
    const first = await tokenConnection('typeform', 'tfp_first', org);
    const second = await tokenConnection('typeform', 'tfp_second', org);
    await assignSlot(org, production, 'typeform', first);
    const wfId = await deploy(
      triggerDoc('typeform.new_response', { formId: 'F1' }, 'typeform swap', 'token'),
      org,
    );
    const { id } = await activation(wfId);
    const hook = await typeformHookOf(id);
    expect(typeformHooks.get(hook)).toBe('Bearer tfp_first');

    typeformRefuses = { method: 'DELETE', status: 500 };
    // One reconcile: the old delete fails, and the new account upserts the same tag.
    const held = jest.spyOn(app.get(TriggerReconcilerService), 'reconcile').mockResolvedValue();
    try {
      await assignSlot(org, production, 'typeform', second);
    } finally {
      held.mockRestore();
    }
    await reconcile(wfId);
    typeformRefuses = null;

    expect(await typeformHookOf(id)).toBe(hook);
    expect(typeformHooks.get(hook)).toBe('Bearer tfp_second');
    expect(await retired(wfId)).toEqual([]);

    await reconcile(wfId);

    expect(typeformHooks.get(hook)).toBe('Bearer tfp_second');
    expect(await activation(wfId)).toMatchObject({
      last_error: null,
      materialized: { kind: 'registered_webhook', connection: { connectionId: second } },
    });

    // What a crash between the stand-up and dropping the old delete leaves: a pending delete of the live webhook.
    await db.query(
      `INSERT INTO trigger_retired_webhooks
              (id, workflow_id, environment_id, trigger_node_id, webhook, last_error, created_at, updated_at)
       SELECT gen_random_uuid(), a.workflow_id, a.environment_id, a.trigger_node_id,
              jsonb_set(s.value::jsonb, '{connection,connectionId}', to_jsonb($2::text)), 'HTTP 500', now(), now()
         FROM runtime_activation_store s JOIN runtime_trigger_activations a ON a.id = s.activation_id
        WHERE s.activation_id = $1 AND s.key = 'webhook.registration'`,
      [id, first],
    );
    expect(await retired(wfId)).toHaveLength(1);
    const mark = providerCalls.length;

    await reconcile(wfId);

    expect(typeformDeletes(mark)).toEqual([]);
    expect(typeformHooks.get(hook)).toBe('Bearer tfp_second');
    expect(await retired(wfId)).toEqual([]);
  });

  it('a Typeform slot swap whose old credential is rejected never names the webhook the new account took over for deletion', async () => {
    const { org, production } = await workspace('Typeform revoked');
    const revoked = await tokenConnection('typeform', 'tfp_revoked', org);
    const fresh = await tokenConnection('typeform', 'tfp_fresh', org);
    await assignSlot(org, production, 'typeform', revoked);
    const wfId = await deploy(
      triggerDoc('typeform.new_response', { formId: 'FR' }, 'typeform revoked', 'token'),
      org,
    );
    const { id } = await activation(wfId);
    const hook = await typeformHookOf(id);
    const tag = hook.split('/')[1]!;

    typeformRefuses = { method: 'DELETE', status: 401 };
    const mark = warnSpy.mock.calls.length;
    const held = jest.spyOn(app.get(TriggerReconcilerService), 'reconcile').mockResolvedValue();
    try {
      await assignSlot(org, production, 'typeform', fresh);
    } finally {
      held.mockRestore();
    }
    await reconcile(wfId);
    await reconcile(wfId);

    expect(warnings(mark).filter((w) => w.includes(tag) && w.includes('delete it there'))).toEqual([]);
    expect(typeformHooks.get(hook)).toBe('Bearer tfp_fresh');
    expect(await typeformHookOf(id)).toBe(hook);
    expect(await retired(wfId)).toEqual([]);
    expect(await activation(wfId)).toMatchObject({
      last_error: null,
      materialized: { kind: 'registered_webhook', connection: { connectionId: fresh } },
    });
    typeformRefuses = null;
    const run = await fireTypeform(wfId, id, 'tok_fresh');
    expect((run.outputs as Record<string, unknown>).announce).toBe('fired: tok_fresh');
  });

  it('a removed Typeform trigger whose delete fails, added back on the same form, ends live and fires', async () => {
    const wfId = await deploy(
      triggerDoc('typeform.new_response', { formId: 'F2' }, 'typeform back', 'token'),
    );
    const hook = await typeformHookOf((await activation(wfId)).id);

    typeformRefuses = { method: 'DELETE', status: 500 };
    await commitAndPublish(wfId, triggerDoc('orchestr:trigger', {}, 'typeform back'));
    expect(await retired(wfId)).toEqual([
      { hook: hook.split('/')[1], last_error: expect.stringMatching(/HTTP 500/) },
    ]);
    await commitAndPublish(
      wfId,
      triggerDoc('typeform.new_response', { formId: 'F2' }, 'typeform back', 'token'),
    );
    typeformRefuses = null;
    await reconcile(wfId);

    const back = await activation(wfId);
    expect(await typeformHookOf(back.id)).toBe(hook);
    expect(typeformHooks.has(hook)).toBe(true);
    expect(await retired(wfId)).toEqual([]);
    expect(back).toMatchObject({ last_error: null, materialized: { kind: 'registered_webhook' } });
    const run = await fireTypeform(wfId, back.id, 'tok_back');
    expect((run.outputs as Record<string, unknown>).announce).toBe('fired: tok_back');
  });

  it('a Typeform trigger replaced by a new node on the same form keeps the webhook the new node registered', async () => {
    const wfId = await deploy(
      triggerDoc('typeform.new_response', { formId: 'F3' }, 'typeform replaced', 'token'),
    );
    const hook = await typeformHookOf((await activation(wfId)).id);

    await commitAndPublish(
      wfId,
      triggerDoc('typeform.new_response', { formId: 'F3' }, 'typeform replaced', 'token', 'trigger2'),
    );

    const replaced = await activation(wfId);
    expect(await typeformHookOf(replaced.id)).toBe(hook);
    expect(typeformHooks.has(hook)).toBe(true);
    expect(replaced.last_error).toBeNull();
    const run = await fireTypeform(wfId, replaced.id, 'tok_replaced');
    expect((run.outputs as Record<string, unknown>).announce).toBe('fired: tok_replaced');
  });

  it('Composio subscription: the old instance is deleted and the new trigger is subscribed', async () => {
    const props = { pipeline: 'default' };
    const wfId = await deploy(triggerDoc('acmecrm.new_deal', props, 'retype composio'));
    expect((await activation(wfId)).composio_trigger_instance_id).toBe('ti_new_deal');
    deleteSpy.mockClear();
    createSpy.mockClear();

    await commitAndPublish(wfId, triggerDoc('acmecrm.deal_won', props, 'retype composio'));

    expect(deleteSpy).toHaveBeenCalledWith(expect.any(Object), 'ti_new_deal');
    expect(createSpy).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ slug: 'DEAL_WON', triggerConfig: props }),
    );
    expect(await activation(wfId)).toMatchObject({
      kind: 'composio_subscription',
      trigger_type: 'acmecrm.deal_won',
      composio_trigger_instance_id: 'ti_deal_won',
      last_error: null,
    });
  });

  it('polling: the cursor resets, so the new trigger primes and fires only what is new after the retype', async () => {
    feed = { contentType: 'application/json', body: JSON.stringify([{ id: 'j1', title: 'json backlog' }]) };
    const wfId = await deploy(triggerDoc('http.new_item', { url: FEED_URL }, 'retype poll'));
    expect((await activation(wfId)).trigger_type).toBe('http.new_item');

    feed = rss([{ guid: 'r1', title: 'rss backlog' }]);
    await commitAndPublish(wfId, triggerDoc('rss.new_item', { url: FEED_URL }, 'retype poll'));
    expect(await activation(wfId)).toMatchObject({ kind: 'polling', trigger_type: 'rss.new_item' });

    feed = rss([
      { guid: 'r1', title: 'rss backlog' },
      { guid: 'r2', title: 'rss new' },
    ]);
    await poll();

    const runs = await triggerRuns(wfId);
    expect(runs).toHaveLength(1);
    expect(await announced(runs[0]!.run_id)).toBe('fired: rss new');
  });

  it("polling: a retype across apps starts the new trigger from nothing, never from the old one's cursor", async () => {
    conversations.push({ id: 'conv_backlog', created_at: nowSec() - 3600 });
    const wfId = await deploy(triggerDoc('hubspot.new_contact', {}, 'hubspot to intercom', 'id'));
    await poll();

    await commitAndPublish(wfId, triggerDoc('intercom.new_conversation', {}, 'hubspot to intercom', 'id'));
    expect(await activation(wfId)).toMatchObject({
      trigger_type: 'intercom.new_conversation',
      last_error: null,
    });

    conversations.push({ id: 'conv_new', created_at: nowSec() });
    await poll();

    const runs = await triggerRuns(wfId);
    expect(runs).toHaveLength(1);
    expect(await announced(runs[0]!.run_id)).toBe('fired: conv_new');
  });

  it('a retype that changes the rail tears down the OLD rail and stands up the new one', async () => {
    const { org, production } = await workspace('Retype rail');
    await setPlatformKey(app, { kind: 'org', orgId: org }, 'composio_api_key', 'ck_e2e_fake_key');
    await assignSlot(org, production, 'stripe', await tokenConnection('stripe', 'sk_test_rail', org));
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'retype rail'), org);
    const before = await activation(wfId);
    const oldEndpoint = await endpointOf(before.id);
    createSpy.mockClear();
    // The new rail runs only on a one-click account, so the slot takes one, unreconciled, before the retype is published.
    const connections = app.get(ConnectionsService);
    const oneClick = await connections.createManaged(userA, 'stripe', 'ca_stripe');
    await connections.setStatus(oneClick.id, 'active');
    await db.query(
      `UPDATE environment_connections SET connection_id = $3 WHERE environment_id = $1 AND app = $2`,
      [production, 'stripe', oneClick.id],
    );
    await commitAndPublish(wfId, triggerDoc('stripe.subscription_created', {}, 'retype rail'), org);

    expect(stripeEndpoints.has(oldEndpoint)).toBe(false);
    expect(await registration(before.id)).toBeNull();
    expect(createSpy).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ slug: 'SUBSCRIPTION_CREATED' }),
    );
    expect(await activation(wfId)).toMatchObject({
      kind: 'composio_subscription',
      trigger_type: 'stripe.subscription_created',
      composio_trigger_instance_id: 'ti_subscription_created',
      last_error: null,
    });
  });
  it('a poll in flight when its trigger is retyped finishes before the old trigger is torn down', async () => {
    conversations.length = 0;
    conversations.push({ id: 'conv_gated_backlog', created_at: nowSec() - 3600 });
    const wfId = await deploy(triggerDoc('hubspot.new_contact', {}, 'gated retype', 'id'));
    await poll();

    let reached = (): void => undefined;
    let release = (): void => undefined;
    const atGate = new Promise<void>((resolve) => (reached = resolve));
    hubspotGate = { reached, release: new Promise<void>((resolve) => (release = resolve)) };
    const cycle = poll();
    await atGate;

    const retype = commitAndPublish(wfId, triggerDoc('intercom.new_conversation', {}, 'gated retype', 'id'));
    await Promise.race([retype, activationLockWaiter()]);
    release();
    await cycle;
    await retype;

    conversations.push({ id: 'conv_gated_new', created_at: nowSec() });
    await poll();

    const runs = await triggerRuns(wfId);
    expect(runs).toHaveLength(1);
    expect(await announced(runs[0]!.run_id)).toBe('fired: conv_gated_new');
  });

  it('a poll passes over an activation a reconcile is changing, and polls it on the next cycle', async () => {
    const wfId = await deploy(triggerDoc('orchestr:schedule', { interval_minutes: 5 }, 'held schedule'));
    const { id } = await activation(wfId);
    // Due since a day ago.
    await db.query(
      `UPDATE runtime_trigger_activations SET created_at = now() - interval '1 day' WHERE id = $1`,
      [id],
    );
    await db.query(`DELETE FROM runtime_activation_store WHERE activation_id = $1`, [id]);

    await withActivationLock(app.get(PG_POOL), id, poll);
    expect(await triggerRuns(wfId)).toEqual([]);

    await poll();
    expect(await triggerRuns(wfId)).toHaveLength(1);
  });

  it('a run a poll fired that sits in a wait never holds up a publish of its workflow', async () => {
    const wfId = await deploy(waitingScheduleDoc(5));
    const { id } = await activation(wfId);
    await db.query(
      `UPDATE runtime_trigger_activations SET created_at = now() - interval '1 day' WHERE id = $1`,
      [id],
    );
    await db.query(`DELETE FROM runtime_activation_store WHERE activation_id = $1`, [id]);

    const cycle = poll();
    let runs = await triggerRuns(wfId);
    for (let i = 0; i < 400 && runs.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      runs = await triggerRuns(wfId);
    }
    expect(runs).toHaveLength(1);
    const runStatus = async (): Promise<string> =>
      (
        await db.query<{ status: string }>(`SELECT status FROM runtime_runs WHERE run_id = $1`, [
          runs[0]!.run_id,
        ])
      ).rows[0]!.status;
    // This trigger's lock alone: the poll goes on to the other triggers of the suite, several at a time.
    const locked = async (): Promise<boolean> =>
      (
        await db.query(
          `SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database
            WHERE d.datname = current_database() AND l.locktype = 'advisory' AND l.granted
              AND l.classid = $2 AND l.objid = hashtext($1)::oid AND l.objsubid = 2`,
          [id, ACTIVATION_LOCK_SPACE],
        )
      ).rows.length > 0;
    // The run row is written under the poll's lock; the lock must go within half the run's six-second wait.
    for (let i = 0; i < 120 && (await locked()); i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(await locked()).toBe(false);
    expect(await runStatus()).toBe('running');

    await commitAndPublish(wfId, waitingScheduleDoc(10));

    expect(await runStatus()).toBe('running');
    expect(await activation(wfId)).toMatchObject({
      last_error: null,
      materialized: { props: { interval_minutes: 10 } },
    });
    await cycle;
    for (let i = 0; i < 400 && (await runStatus()) !== 'completed'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(await runStatus()).toBe('completed');
  });

  it("a poll of a row loaded before its trigger was retyped is skipped, never run on the new trigger's store", async () => {
    conversations.length = 0;
    contacts.length = 0;
    contacts.push({ id: 'contact_backlog', createdAt: new Date(Date.now() - 3_600_000).toISOString() });
    const wfId = await deploy(triggerDoc('hubspot.new_contact', {}, 'stale row', 'id'));
    await poll();

    // The cycle loads its rows, and the retype completes before it polls them.
    const em = app.get(DataSource).manager;
    const find = em.find.bind(em) as (...args: unknown[]) => Promise<unknown[]>;
    const loaded = jest.spyOn(em, 'find').mockImplementationOnce((async (...args: unknown[]) => {
      const rows = await find(...args);
      await commitAndPublish(wfId, triggerDoc('intercom.new_conversation', {}, 'stale row', 'id'));
      return rows;
    }) as never);
    try {
      await poll();
    } finally {
      loaded.mockRestore();
    }
    expect(await activation(wfId)).toMatchObject({
      trigger_type: 'intercom.new_conversation',
      last_error: null,
    });

    conversations.push({ id: 'conv_stale_new', created_at: nowSec() });
    await poll();

    const runs = await triggerRuns(wfId);
    expect(runs).toHaveLength(1);
    expect(await announced(runs[0]!.run_id)).toBe('fired: conv_stale_new');
  });

  it('a stand-up cut off before it was recorded tears down the webhook it registered, not the one before', async () => {
    const wfId = await deploy(triggerDoc('github.new_push', { owner: 'acme', repo: 'cut' }, 'cut off'));
    const { id, materialized } = await activation(wfId);
    await commitAndPublish(wfId, triggerDoc('github.new_push', { owner: 'globex', repo: 'cut' }, 'cut off'));
    const registered = `/repos/globex/cut/hooks/${await endpointOf(id)}`;
    // A crash between storing the new registration and recording it leaves the old trigger recorded as live.
    await db.query(`UPDATE runtime_trigger_activations SET materialized = $2 WHERE id = $1`, [
      id,
      JSON.stringify(materialized),
    ]);

    await reconcile(wfId);

    const hooksOn = (repo: string): string[] =>
      [...githubHooks].filter((h) => h.startsWith(`${repo}/hooks/`));
    expect(githubHooks.has(registered)).toBe(false);
    expect(hooksOn('/repos/globex/cut')).toEqual([`/repos/globex/cut/hooks/${await endpointOf(id)}`]);
    expect(hooksOn('/repos/acme/cut')).toEqual([]);
  });

  it('a webhook an earlier release left under a trigger it changed to another kind is named in the log', async () => {
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'left behind'));
    const { id } = await activation(wfId);
    const endpoint = await endpointOf(id);

    // What v0.2.22 left after a retype to a schedule: the row already the new kind, the bare handle still stored.
    await publishUnreconciled(wfId, triggerDoc('orchestr:schedule', { interval_minutes: 5 }, 'left behind'));
    await db.query(
      `UPDATE runtime_trigger_activations a
          SET kind = 'schedule', trigger_type = 'orchestr:schedule', props = '{"interval_minutes":5}',
              connection_id = NULL, connection_owner_user_id = NULL, materialized = NULL, version_id = p.version_id
         FROM workflow_env_pointers p
        WHERE a.id = $1 AND p.workflow_id = a.workflow_id AND p.environment_id = a.environment_id`,
      [id],
    );
    await db.query(
      `UPDATE runtime_activation_store SET value = (value::jsonb -> 'registration')::json
        WHERE activation_id = $1 AND key = 'webhook.registration'`,
      [id],
    );
    const mark = warnSpy.mock.calls.length;

    await reconcile(wfId);

    expect(warnings(mark)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(new RegExp(`webhook ${endpoint} .*delete it in the app`)),
      ]),
    );
    expect(await registration(id)).toBeNull();
    expect(await activation(wfId)).toMatchObject({ kind: 'schedule', last_error: null });
  });

  it('a webhook an earlier release left on a trigger whose slot it emptied is named in the log once, never retried', async () => {
    const { org, production } = await workspace('Emptied by an earlier release');
    await assignSlot(org, production, 'stripe', await tokenConnection('stripe', 'sk_test_emptied', org));
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'emptied earlier'), org);
    const { id } = await activation(wfId);
    const endpoint = await endpointOf(id);

    // What v0.2.22 left after the slot was emptied: the row's account cleared, the bare handle still stored.
    const held = jest.spyOn(app.get(TriggerReconcilerService), 'reconcile').mockResolvedValue();
    try {
      await asA(http().delete(`/api/environments/${production}/slots/stripe`).set('X-Org-Id', org)).expect(
        200,
      );
    } finally {
      held.mockRestore();
    }
    await db.query(
      `UPDATE runtime_trigger_activations
          SET connection_id = NULL, connection_owner_user_id = NULL, materialized = NULL
        WHERE id = $1`,
      [id],
    );
    await db.query(
      `UPDATE runtime_activation_store SET value = (value::jsonb -> 'registration')::json
        WHERE activation_id = $1 AND key = 'webhook.registration'`,
      [id],
    );
    const mark = warnSpy.mock.calls.length;

    await reconcile(wfId);
    await reconcile(wfId);
    await reconcile(wfId);

    expect(await retired(wfId)).toEqual([]);
    expect(stripeEndpoints.has(endpoint)).toBe(true);
    expect(warnings(mark).filter((w) => w.includes(endpoint))).toEqual([
      expect.stringMatching(/can never be deleted.*delete it there/),
    ]);
    expect((await activation(wfId)).last_error).toBe(
      'production has no Stripe account yet, so this trigger starts no runs. An owner or admin of the workspace picks one of their own under Integrations → Environments.',
    );
  });

  it('a pending delete outlives its workflow and is retried by the sweep', async () => {
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'deleted workflow'));
    const endpoint = await endpointOf((await activation(wfId)).id);

    stripeRefuses = { method: 'DELETE', status: 500 };
    await commitAndPublish(wfId, triggerDoc('orchestr:trigger', {}, 'deleted workflow'));
    await asA(http().delete(`/api/workflows/${wfId}`).set('X-Org-Id', orgId)).expect(200);
    expect(await retired(wfId)).toEqual([{ hook: endpoint, last_error: expect.any(String) }]);
    stripeRefuses = null;

    await app.get(TriggerReconcilerService).sweepAll();
    await retried();

    expect(stripeEndpoints.has(endpoint)).toBe(false);
    expect(await retired(wfId)).toEqual([]);
  });

  it('a trigger whose new seed failed is passed over by the poll, keeping its error, until a reconcile seeds it', async () => {
    feed = rss([{ guid: 'seed-1', title: 'backlog' }]);
    const wfId = await deploy(triggerDoc('rss.new_item', { url: FEED_URL }, 'failed seed'));
    feed = rss([
      { guid: 'seed-1', title: 'backlog' },
      { guid: 'seed-2', title: 'fired before the change' },
    ]);
    await poll();
    expect(await triggerRuns(wfId)).toHaveLength(1);

    feedDown = true;
    await commitAndPublish(wfId, triggerDoc('rss.new_item', { url: `${FEED_URL}?v=2` }, 'failed seed'));
    feedDown = false;
    expect(await activation(wfId)).toMatchObject({
      last_error: expect.stringMatching(/HTTP 503/),
      materialized: { props: { url: FEED_URL } },
    });

    await poll();

    expect(await triggerRuns(wfId)).toHaveLength(1);
    expect((await activation(wfId)).last_error).toMatch(/HTTP 503/);

    await reconcile(wfId);
    expect(await activation(wfId)).toMatchObject({
      last_error: null,
      materialized: { props: { url: `${FEED_URL}?v=2` } },
    });
    feed = rss([
      { guid: 'seed-1', title: 'backlog' },
      { guid: 'seed-2', title: 'fired before the change' },
      { guid: 'seed-3', title: 'new after the seed' },
    ]);
    await poll();

    const runs = await triggerRuns(wfId);
    expect(runs).toHaveLength(2);
    expect(await announced(runs[1]!.run_id)).toBe('fired: new after the seed');
  });

  it('a poll between a publish and its reconcile polls nothing, and the reconcile starts the new trigger fresh', async () => {
    contacts.length = 0;
    conversations.length = 0;
    const wfId = await deploy(triggerDoc('hubspot.new_contact', {}, 'publish before reconcile', 'id'));
    await poll();

    await publishUnreconciled(
      wfId,
      triggerDoc('intercom.new_conversation', {}, 'publish before reconcile', 'id'),
    );
    contacts.push({ id: 'contact_after_publish', createdAt: new Date().toISOString() });
    await poll();

    expect(await triggerRuns(wfId)).toEqual([]);
    expect(await activation(wfId)).toMatchObject({ trigger_type: 'hubspot.new_contact', last_error: null });

    await reconcile(wfId);
    conversations.push({ id: 'conv_after_reconcile', created_at: nowSec() });
    await poll();

    const runs = await triggerRuns(wfId);
    expect(runs).toHaveLength(1);
    expect(await announced(runs[0]!.run_id)).toBe('fired: conv_after_reconcile');
  });

  it('a due schedule a publish removed fires nothing before the reconcile removes it', async () => {
    const wfId = await deploy(
      triggerDoc('orchestr:schedule', { interval_minutes: 5 }, 'schedule removed', 'scheduled_at'),
    );
    const { id } = await activation(wfId);
    await db.query(
      `UPDATE runtime_trigger_activations SET created_at = now() - interval '1 day' WHERE id = $1`,
      [id],
    );
    await db.query(`DELETE FROM runtime_activation_store WHERE activation_id = $1`, [id]);

    await publishUnreconciled(wfId, triggerDoc('orchestr:trigger', {}, 'schedule removed'));
    await poll();

    expect(await triggerRuns(wfId)).toEqual([]);
    await reconcile(wfId);
    expect(await activations(wfId)).toEqual([]);
  });

  it.each([
    ['no parameters', undefined],
    ['null parameters', null],
  ])(
    'a polled trigger saved with %s is stood up once, stays live across reconciles and fires',
    async (shape, parameters) => {
      contacts.length = 0;
      const doc = triggerDoc('hubspot.new_contact', {}, `saved with ${shape}`, 'id');
      const [node] = doc.nodes as Array<Record<string, unknown>>;
      if (parameters === undefined) delete node!.parameters;
      else node!.parameters = parameters;
      const wfId = await deploy(doc);
      const seeds = jest.spyOn(app.get(SdkPollingProvider), 'enable');
      try {
        await reconcile(wfId);
        await reconcile(wfId);
        contacts.push({ id: `contact_${wfId}`, createdAt: new Date().toISOString() });
        await poll();

        const runs = await triggerRuns(wfId);
        expect(runs).toHaveLength(1);
        expect(await announced(runs[0]!.run_id)).toBe(`fired: contact_${wfId}`);
        expect(seeds).not.toHaveBeenCalled();
      } finally {
        seeds.mockRestore();
      }
      expect(await activation(wfId)).toMatchObject({ last_error: null, materialized: { props: {} } });
    },
  );

  it('a schedule saved without parameters shows why it cannot run', async () => {
    const doc = triggerDoc('orchestr:schedule', {}, 'schedule without parameters', 'scheduled_at');
    delete (doc.nodes as Array<Record<string, unknown>>)[0]!.parameters;
    const wfId = await deploy(doc);

    await poll();

    expect((await activation(wfId)).last_error).toMatch(/Set exactly one of cron or interval_minutes/);
  });

  it('a trigger with nothing recorded as live is passed over by the poll and reconciled when the service starts', async () => {
    const url = `${FEED_URL}?upgraded`;
    feed = rss([{ guid: 'up-1', title: 'before the upgrade' }]);
    const wfId = await deploy(triggerDoc('rss.new_item', { url }, 'upgraded'));
    const { id } = await activation(wfId);
    // What an upgrade from v0.2.22 finds.
    await db.query(`UPDATE runtime_trigger_activations SET materialized = NULL WHERE id = $1`, [id]);
    feed = rss([
      { guid: 'up-1', title: 'before the upgrade' },
      { guid: 'up-2', title: 'while upgrading' },
    ]);
    await poll();
    expect(await triggerRuns(wfId)).toEqual([]);

    await app.get(TriggerReconcilerJob).onModuleInit();
    for (let i = 0; i < 200 && (await activation(wfId)).materialized === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    expect(await activation(wfId)).toMatchObject({ last_error: null, materialized: { props: { url } } });
    feed = rss([
      { guid: 'up-1', title: 'before the upgrade' },
      { guid: 'up-2', title: 'while upgrading' },
      { guid: 'up-3', title: 'after the upgrade' },
    ]);
    await poll();

    const runs = await triggerRuns(wfId);
    expect(runs).toHaveLength(1);
    expect(await announced(runs[0]!.run_id)).toBe('fired: after the upgrade');
  });

  it('a publish converges while an earlier reconcile is still retrying a pending webhook delete, which is sent once', async () => {
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'retried beside a publish'));
    const pending = await endpointOf((await activation(wfId)).id);
    stripeRefuses = { method: 'DELETE', status: 500 };
    await commitAndPublish(wfId, triggerDoc('stripe.payment_succeeded', {}, 'retried beside a publish'));
    stripeRefuses = null;
    expect(await retired(wfId)).toEqual([{ hook: pending, last_error: expect.any(String) }]);

    const gate = gateDelete(pending);
    const mark = providerCalls.length;
    const sweeping = converge(wfId);
    try {
      await gate.reached;
      await publish(
        wfId,
        triggerDoc('orchestr:schedule', { interval_minutes: 5 }, 'retried beside a publish'),
      );
      const converged = await orAfter(
        converge(wfId).then(() => true),
        3000,
        false,
      );

      expect(converged).toBe(true);
      expect(await activation(wfId)).toMatchObject({
        kind: 'schedule',
        materialized: { kind: 'schedule' },
        last_error: null,
      });
    } finally {
      gate.release();
    }
    await sweeping;
    await retried();

    expect(deletedEndpoints(mark).filter((endpoint) => endpoint === pending)).toEqual([pending]);
    expect(stripeEndpoints.has(pending)).toBe(false);
    expect(await retired(wfId)).toEqual([]);
  });

  it('a Typeform trigger added back while a retry is deleting its webhook registers it again once the delete lands, and fires', async () => {
    const name = 'typeform beside a retry';
    const wfId = await deploy(triggerDoc('typeform.new_response', { formId: 'F4' }, name, 'token'));
    const hook = await typeformHookOf((await activation(wfId)).id);
    const tag = hook.split('/')[1]!;
    typeformRefuses = { method: 'DELETE', status: 500 };
    await commitAndPublish(wfId, triggerDoc('orchestr:trigger', {}, name));
    typeformRefuses = null;
    expect(await retired(wfId)).toEqual([{ hook: tag, last_error: expect.stringMatching(/HTTP 500/) }]);

    const gate = gateDelete(tag);
    await converge(wfId);
    await gate.reached;
    const mark = providerCalls.length;
    try {
      await publish(wfId, triggerDoc('typeform.new_response', { formId: 'F4' }, name, 'token'));
      const upserted = (): boolean =>
        providerCalls.slice(mark).some((c) => c.method === 'PUT' && c.url.includes(`/webhooks/${tag}`));
      for (let i = 0; i < 200 && !upserted(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
      expect(upserted()).toBe(true);
    } finally {
      gate.release();
    }
    await reconcile(wfId);

    const back = await activation(wfId);
    expect(back).toMatchObject({ last_error: null, materialized: { kind: 'registered_webhook' } });
    expect(await typeformHookOf(back.id)).toBe(hook);
    expect(typeformHooks.has(hook)).toBe(true);
    expect(await retired(wfId)).toEqual([]);
    const run = await fireTypeform(wfId, back.id, 'tok_beside');
    expect((run.outputs as Record<string, unknown>).announce).toBe('fired: tok_beside');
  });

  it('renaming an environment registers its webhook at the new URL and deletes the one at the old URL', async () => {
    const { org, production } = await workspace('Rename');
    const github = await tokenConnection('github', 'ghp_rename', org);
    await assignSlot(org, production, 'github', github);
    const qa = await createEnv(org, 'qa');
    await assignSlot(org, qa, 'github', github);
    const wfId = await deploy(
      triggerDoc('github.new_push', { owner: 'acme', repo: 'renamed' }, 'rename env', 'after'),
      org,
    );
    await promote(org, wfId, 'qa');
    const atQa = await activationIn(wfId, qa);
    expect(atQa.webhook_url).toMatch(new RegExp(`/api/hooks/${wfId}/qa$`));
    const oldHook = await hookOf('renamed', atQa.id);
    const prodHook = await hookOf('renamed', (await activationIn(wfId, production)).id);
    const mark = providerCalls.length;

    await renameEnv(org, qa, 'qa-two').expect(200);

    const renamed = await movedTo(wfId, qa, 'qa-two');
    const newUrl = String(renamed.webhook_url);
    expect(newUrl).toBe(atQa.webhook_url!.replace(/\/qa$/, '/qa-two'));
    expect(hookUrls(mark)).toEqual([newUrl]);
    expect(githubHooks.has(oldHook)).toBe(false);
    expect(githubHooks.has(await hookOf('renamed', renamed.id))).toBe(true);
    expect(githubHooks.has(prodHook)).toBe(true);
    expect(renamed).toMatchObject({
      last_error: null,
      materialized: expect.objectContaining({ webhookUrl: newUrl }),
    });

    // GitHub's next push, signed with the new hook's secret, reaches the new URL and fires.
    const raw = JSON.stringify({
      ref: 'refs/heads/main',
      before: '0000000',
      after: 'renamed-sha',
      repository: { full_name: 'acme/renamed' },
      commits: [],
    });
    const secret = String(await stored<string>(renamed.id, 'webhook.secret'));
    const push = (env: string): request.Test =>
      http()
        .post(`/api/hooks/${wfId}/${env}`)
        .set('Content-Type', 'application/json')
        .set('x-github-event', 'push')
        .set('x-github-delivery', 'delivery-renamed')
        .set('x-hub-signature-256', `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`)
        .send(raw);
    await push('qa').expect(404);
    const fired = await push('qa-two').expect(202);
    const run = await awaitRun(fired.body.run_id as string);
    expect((run.outputs as Record<string, unknown>).announce).toBe('fired: renamed-sha');
  });

  it("renaming an environment deletes its Typeform webhook by the recorded tag and registers the new URL's own", async () => {
    const { org, production } = await workspace('Typeform rename');
    const key = await tokenConnection('typeform', 'tfp_rename', org);
    await assignSlot(org, production, 'typeform', key);
    const qa = await createEnv(org, 'tf-qa');
    await assignSlot(org, qa, 'typeform', key);
    const wfId = await deploy(
      triggerDoc('typeform.new_response', { formId: 'FQ' }, 'typeform rename', 'token'),
      org,
    );
    await promote(org, wfId, 'tf-qa');
    const { id } = await activationIn(wfId, qa);
    const oldHook = await typeformHookOf(id);
    const prodHook = await typeformHookOf((await activationIn(wfId, production)).id);
    const mark = providerCalls.length;

    await renameEnv(org, qa, 'tf-qa-two').expect(200);
    const renamed = await movedTo(wfId, qa, 'tf-qa-two');

    const newHook = await typeformHookOf(id);
    expect(newHook).not.toBe(oldHook);
    expect(typeformDeletes(mark)).toEqual([
      `https://api.typeform.com/forms/FQ/webhooks/${oldHook.split('/')[1]}`,
    ]);
    expect(typeformUrls(mark)).toEqual([renamed.webhook_url]);
    expect(renamed.webhook_url).toMatch(new RegExp(`/api/hooks/${wfId}/tf-qa-two$`));
    expect([...typeformHooks.keys()].filter((h) => h.startsWith('FQ/')).sort()).toEqual(
      [newHook, prodHook].sort(),
    );
    expect(await retired(wfId)).toEqual([]);
    const run = await fireTypeform(wfId, id, 'tok_renamed', 'tf-qa-two');
    expect((run.outputs as Record<string, unknown>).announce).toBe('fired: tok_renamed');
  });

  it('a Typeform trigger renamed away while its old webhook will not delete, then renamed back, stays live and fires', async () => {
    const { org, production } = await workspace('Typeform rename back');
    const key = await tokenConnection('typeform', 'tfp_back', org);
    await assignSlot(org, production, 'typeform', key);
    const env = await createEnv(org, 'tf-back');
    await assignSlot(org, env, 'typeform', key);
    const wfId = await deploy(
      triggerDoc('typeform.new_response', { formId: 'FB' }, 'typeform rename back', 'token'),
      org,
    );
    await promote(org, wfId, 'tf-back');
    const { id } = await activationIn(wfId, env);
    const hook = await typeformHookOf(id);

    typeformRefuses = { method: 'DELETE', status: 500 };
    await renameEnv(org, env, 'tf-away').expect(200);
    await movedTo(wfId, env, 'tf-away');
    const away = await typeformHookOf(id);
    expect(await retired(wfId)).toEqual([
      { hook: hook.split('/')[1], last_error: expect.stringMatching(/HTTP 500/) },
    ]);

    await renameEnv(org, env, 'tf-back').expect(200);
    await movedTo(wfId, env, 'tf-back');
    typeformRefuses = null;
    await app.get(TriggerReconcilerService).sweepAll();
    await retried();

    expect(await typeformHookOf(id)).toBe(hook);
    expect(typeformHooks.has(hook)).toBe(true);
    expect(typeformHooks.has(away)).toBe(false);
    expect(await retired(wfId)).toEqual([]);
    expect(await activationIn(wfId, env)).toMatchObject({ last_error: null });
    const run = await fireTypeform(wfId, id, 'tok_back_again', 'tf-back');
    expect((run.outputs as Record<string, unknown>).announce).toBe('fired: tok_back_again');
  });

  it('renaming an environment whose webhook or chat URL a sender was given asks for confirmation and lists them', async () => {
    const { org } = await workspace('Rename warning');
    const env = await createEnv(org, 'hooks');
    const github = await tokenConnection('github', 'ghp_warning', org);
    await assignSlot(org, env, 'github', github);
    const webhookWf = await deploy(triggerDoc('orchestr:webhook', {}, 'hand-given webhook'), org);
    const chatWf = await deploy(triggerDoc('orchestr:chat', {}, 'hand-given chat'), org);
    const githubWf = await deploy(
      triggerDoc('github.new_push', { owner: 'acme', repo: 'warning' }, 'registered webhook', 'after'),
      org,
    );
    for (const wf of [webhookWf, chatWf, githubWf]) await promote(org, wf, 'hooks');

    const refused = await renameEnv(org, env, 'hooks-two').expect(409);

    expect(refused.body.detail).toBe(
      "Renaming 'hooks' to 'hooks-two' changes the URL of 2 incoming webhook and chat triggers, so anything still sending to the old URL gets a 404 — confirm the rename to go ahead",
    );
    expect(refused.body.url_changes).toEqual([
      {
        workflow_id: chatWf,
        workflow_name: 'hand-given chat',
        trigger: 'chat',
        from: `/api/chat/${chatWf}/hooks`,
        to: `/api/chat/${chatWf}/hooks-two`,
      },
      {
        workflow_id: webhookWf,
        workflow_name: 'hand-given webhook',
        trigger: 'webhook',
        from: `/api/hooks/${webhookWf}/hooks`,
        to: `/api/hooks/${webhookWf}/hooks-two`,
      },
    ]);
    expect((await db.query(`SELECT name FROM environments WHERE id = $1`, [env])).rows).toEqual([
      { name: 'hooks' },
    ]);
    await http().post(`/api/hooks/${webhookWf}/hooks`).send({ title: 'still here' }).expect(202);

    const renamed = await renameEnv(org, env, 'hooks-two', refused.body.url_changes).expect(200);

    expect(renamed.body).toEqual({ id: env, name: 'hooks-two' });
    await http().post(`/api/hooks/${webhookWf}/hooks`).send({ title: 'old' }).expect(404);
    await http().post(`/api/hooks/${webhookWf}/hooks-two`).send({ title: 'new' }).expect(202);
    await movedTo(githubWf, env, 'hooks-two');
  });

  it('a new public base URL registers the webhook again at it', async () => {
    const wfId = await deploy(
      triggerDoc('github.new_push', { owner: 'acme', repo: 'tunnel' }, 'new base url'),
    );
    const { id } = await activation(wfId);
    const oldHook = await hookOf('tunnel', id);
    const mark = providerCalls.length;

    const env = app.get<ConfigService<{ env: EnvConfig }, true>>(ConfigService).get('env', { infer: true });
    const previous = env.publicBaseUrl;
    env.publicBaseUrl = 'https://new-tunnel.example.com';
    try {
      await reconcile(wfId);
    } finally {
      env.publicBaseUrl = previous;
    }

    const url = `https://new-tunnel.example.com/api/hooks/${wfId}/production`;
    expect(hookUrls(mark)).toEqual([url]);
    expect(githubHooks.has(oldHook)).toBe(false);
    expect(githubHooks.has(await hookOf('tunnel', id))).toBe(true);
    expect(await activation(wfId)).toMatchObject({ webhook_url: url, last_error: null });
  });

  it("deleting an environment deletes its webhook and its Composio subscription at the provider, and leaves production's", async () => {
    const { org, production } = await workspace('Delete env');
    await setPlatformKey(app, { kind: 'org', orgId: org }, 'composio_api_key', 'ck_e2e_fake_key');
    const stripeKey = await tokenConnection('stripe', 'sk_test_doomed', org);
    await assignSlot(org, production, 'stripe', stripeKey);
    const doomed = await createEnv(org, 'doomed');
    await assignSlot(org, doomed, 'stripe', stripeKey);
    const managed = await app.get(ConnectionsService).createManaged(userA, 'acmecrm', 'ca_doomed');
    await app.get(ConnectionsService).setStatus(managed.id, 'active');
    await assignSlot(org, doomed, 'acmecrm', managed.id);

    const webhookWf = await deploy(triggerDoc('stripe.new_customer', {}, 'doomed webhook'), org);
    const composioWf = await deploy(triggerDoc('acmecrm.deal_lost', {}, 'doomed subscription'), org);
    await promote(org, webhookWf, 'doomed');
    await promote(org, composioWf, 'doomed');
    const endpoint = await endpointOf((await activationIn(webhookWf, doomed)).id);
    const prodEndpoint = await endpointOf((await activationIn(webhookWf, production)).id);
    expect(stripeEndpoints.has(endpoint)).toBe(true);
    expect((await activationIn(composioWf, doomed)).composio_trigger_instance_id).toBe('ti_deal_lost');
    deleteSpy.mockClear();

    const receipt = await asA(http().delete(`/api/environments/${doomed}`).set('X-Org-Id', org)).expect(200);

    expect(receipt.body).toEqual({ removed_pointers: 2, unbound_triggers: 2 });
    expect(stripeEndpoints.has(endpoint)).toBe(false);
    expect(stripeEndpoints.has(prodEndpoint)).toBe(true);
    expect(deleteSpy).toHaveBeenCalledWith(expect.any(Object), 'ti_deal_lost');
    expect(await envExists(doomed)).toBe(false);
    expect((await activations(webhookWf)).map((r) => r.environment_id)).toEqual([production]);
  });

  it('deleting an environment whose webhook the app will not delete yet still goes, and the sweep deletes the webhook', async () => {
    const { org, production } = await workspace('Stubborn env');
    const stripeKey = await tokenConnection('stripe', 'sk_test_stubborn', org);
    await assignSlot(org, production, 'stripe', stripeKey);
    const stubborn = await createEnv(org, 'stubborn');
    await assignSlot(org, stubborn, 'stripe', stripeKey);
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'stubborn env'), org);
    await promote(org, wfId, 'stubborn');
    const endpoint = await endpointOf((await activationIn(wfId, stubborn)).id);

    stripeRefuses = { method: 'DELETE', status: 500 };
    await asA(http().delete(`/api/environments/${stubborn}`).set('X-Org-Id', org)).expect(200);
    await retried();
    stripeRefuses = null;

    expect(await envExists(stubborn)).toBe(false);
    expect(stripeEndpoints.has(endpoint)).toBe(true);
    expect(await retired(wfId)).toEqual([{ hook: endpoint, last_error: expect.any(String) }]);

    await app.get(TriggerReconcilerService).sweepAll();
    await retried();

    expect(stripeEndpoints.has(endpoint)).toBe(false);
    expect(await retired(wfId)).toEqual([]);
  });

  it('an environment whose triggers were not torn down is kept, unpromoted, until a delete that tears them down', async () => {
    const { org, production } = await workspace('Undrained env');
    const stripeKey = await tokenConnection('stripe', 'sk_test_undrained', org);
    await assignSlot(org, production, 'stripe', stripeKey);
    const undrained = await createEnv(org, 'undrained');
    await assignSlot(org, undrained, 'stripe', stripeKey);
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'undrained env'), org);
    await promote(org, wfId, 'undrained');
    const endpoint = await endpointOf((await activationIn(wfId, undrained)).id);

    const held = jest.spyOn(app.get(TriggerReconcilerService), 'reconcile').mockResolvedValue();
    let refused: request.Response;
    try {
      refused = await asA(http().delete(`/api/environments/${undrained}`).set('X-Org-Id', org)).expect(409);
    } finally {
      held.mockRestore();
    }

    expect(refused.body.detail).toBe(
      "'undrained' is no longer live, but its triggers are still being removed from their apps, so it was kept — delete it again in a moment",
    );
    expect(await envExists(undrained)).toBe(true);
    expect(await pointersAt(undrained)).toEqual([]);
    expect(stripeEndpoints.has(endpoint)).toBe(true);
    await http().post(`/api/hooks/${wfId}/undrained`).send({}).expect(404);

    const receipt = await asA(http().delete(`/api/environments/${undrained}`).set('X-Org-Id', org)).expect(
      200,
    );

    expect(receipt.body).toEqual({ removed_pointers: 0, unbound_triggers: 1 });
    expect(stripeEndpoints.has(endpoint)).toBe(false);
    expect(await envExists(undrained)).toBe(false);
  });

  it('a reconcile planned before an environment delete removed its pointer stands nothing up there, and the delete goes', async () => {
    const { org, production } = await workspace('Stale plan env');
    const stripeKey = await tokenConnection('stripe', 'sk_test_stale_plan', org);
    await assignSlot(org, production, 'stripe', stripeKey);
    const stale = await createEnv(org, 'stale');
    await assignSlot(org, stale, 'stripe', stripeKey);
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'stale plan'), org);
    const mark = providerCalls.length;

    const planned = bounded(holdQuery(RECONCILE_POINTER_READ, 'after'), "the promote's reconcile");
    const unpromoting = gateEmits('workflow.unpromoted');
    let deleting: Promise<request.Response> | undefined;
    try {
      await promoteOnly(org, wfId, 'stale');
      await planned.arrived;
      deleting = asA(http().delete(`/api/environments/${stale}`).set('X-Org-Id', org)).then((res) => res);
      await reached(unpromoting.arrived(0), 'the environment delete');
      planned.release();
      await lockWaiters(1);
    } finally {
      planned.restore();
      unpromoting.restore();
      await deleting;
    }
    const deleted = await deleting;
    await converge(wfId);

    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ removed_pointers: 1, unbound_triggers: 0 });
    expect(await envExists(stale)).toBe(false);
    expect(subscribedEvents(mark)).toEqual([]);
    expect(deletedEndpoints(mark)).toEqual([]);
    expect((await activations(wfId)).map((r) => r.environment_id)).toEqual([production]);
  });

  it('an environment delete waits for an activation insert holding its pointer, then lists that trigger and tears it down', async () => {
    const { org, production } = await workspace('Inserting env');
    const stripeKey = await tokenConnection('stripe', 'sk_test_inserting', org);
    await assignSlot(org, production, 'stripe', stripeKey);
    const busy = await createEnv(org, 'busy');
    await assignSlot(org, busy, 'stripe', stripeKey);
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'inserting'), org);
    const mark = providerCalls.length;

    const inserting = bounded(
      holdQuery(ACTIVATION_POINTER_FENCE, 'after'),
      "the promote's activation insert",
    );
    let deleting: Promise<request.Response> | undefined;
    try {
      await promoteOnly(org, wfId, 'busy');
      await inserting.arrived;
      deleting = asA(http().delete(`/api/environments/${busy}`).set('X-Org-Id', org)).then((res) => res);
      await lockWaiters(1);
    } finally {
      inserting.restore();
      await deleting;
    }
    const deleted = await deleting;

    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ removed_pointers: 1, unbound_triggers: 1 });
    expect(await envExists(busy)).toBe(false);
    expect(subscribedEvents(mark)).toEqual(['customer.created']);
    expect(deletedEndpoints(mark)).toHaveLength(1);
    expect((await activations(wfId)).map((r) => r.environment_id)).toEqual([production]);
  });

  it('deleting a live workflow deletes its webhook at the provider, and is refused while its triggers were not torn down', async () => {
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'live workflow deleted'));
    const endpoint = await endpointOf((await activation(wfId)).id);

    const held = jest.spyOn(app.get(TriggerReconcilerService), 'reconcile').mockResolvedValue();
    let refused: request.Response;
    try {
      refused = await asA(http().delete(`/api/workflows/${wfId}`).set('X-Org-Id', orgId)).expect(409);
    } finally {
      held.mockRestore();
    }

    expect(refused.body.detail).toMatch(
      /^'live workflow deleted' is no longer live, but its triggers are still being removed/,
    );
    expect(stripeEndpoints.has(endpoint)).toBe(true);
    await http().post(`/api/hooks/${wfId}/production`).send({}).expect(404);

    await asA(http().delete(`/api/workflows/${wfId}`).set('X-Org-Id', orgId)).expect(200);

    expect(stripeEndpoints.has(endpoint)).toBe(false);
    expect(await activations(wfId)).toEqual([]);
  });

  const M032 = readFileSync(
    join(__dirname, '..', 'db', 'migrations', '032_activation_webhook_url.sql'),
    'utf8',
  );

  const versionOf = async (org: string, wfId: string): Promise<string> => {
    const versions = await asA(http().get(`/api/workflows/${wfId}/versions`).set('X-Org-Id', org)).expect(
      200,
    );
    return (versions.body.versions as Array<{ id: string }>)[0]!.id;
  };

  it('renaming warns about a webhook that is live on a pointer whose reconcile has not run yet', async () => {
    const { org } = await workspace('Rename lag');
    const env = await createEnv(org, 'lag');
    const wfId = await deploy(triggerDoc('orchestr:webhook', {}, 'unreconciled webhook'), org);
    const held = jest.spyOn(app.get(TriggerReconcilerService), 'reconcile').mockResolvedValue();
    try {
      await promote(org, wfId, 'lag');
    } finally {
      held.mockRestore();
    }
    expect((await activations(wfId)).filter((r) => r.environment_id === env)).toEqual([]);
    await http().post(`/api/hooks/${wfId}/lag`).send({ title: 'live' }).expect(202);

    const refused = await renameEnv(org, env, 'lag-two').expect(409);

    expect(refused.body.url_changes).toEqual([
      expect.objectContaining({ workflow_id: wfId, trigger: 'webhook', to: `/api/hooks/${wfId}/lag-two` }),
    ]);
    await http().post(`/api/hooks/${wfId}/lag`).send({ title: 'still live' }).expect(202);
  });

  it('a rename confirmed for the URLs it listed is refused again when another has appeared since', async () => {
    const { org } = await workspace('Rename late');
    const env = await createEnv(org, 'listed');
    const first = await deploy(triggerDoc('orchestr:webhook', {}, 'listed webhook'), org);
    await promote(org, first, 'listed');
    const shown = await renameEnv(org, env, 'listed-two').expect(409);
    const late = await deploy(triggerDoc('orchestr:webhook', {}, 'late webhook'), org);
    await promote(org, late, 'listed');

    const again = await renameEnv(org, env, 'listed-two', shown.body.url_changes).expect(409);

    expect(again.body.detail).toBe(
      "Renaming 'listed' now changes URLs you didn't confirm — check the list and confirm the rename again",
    );
    expect((again.body.url_changes as Array<{ workflow_id: string }>).map((c) => c.workflow_id)).toEqual([
      late,
      first,
    ]);
    await http().post(`/api/hooks/${late}/listed`).send({ title: 'unmoved' }).expect(202);
    await renameEnv(org, env, 'listed-two', again.body.url_changes).expect(200);
    await http().post(`/api/hooks/${late}/listed-two`).send({ title: 'moved' }).expect(202);
  });

  it('a promote still committing when a rename starts is waited for, and listed', async () => {
    const { org } = await workspace('Rename race');
    const env = await createEnv(org, 'racing');
    const wfId = await deploy(triggerDoc('orchestr:webhook', {}, 'racing webhook'), org);
    const versionId = await versionOf(org, wfId);
    const held = gateEmits('workflow.promoted');
    try {
      const promoting = asA(
        http()
          .post(`/api/workflows/${wfId}/promote`)
          .set('X-Org-Id', org)
          .send({ environment: 'racing', version_id: versionId }),
      ).then((res) => res);
      await reached(held.arrived(0), 'the promote');
      const renaming = renameEnv(org, env, 'racing-two').then((res) => res);
      await lockWaiters(1);
      held.release(0);

      expect((await promoting).status).toBe(201);
      const refused = await renaming;
      expect(refused.status).toBe(409);
      expect(refused.body.url_changes).toEqual([
        expect.objectContaining({ workflow_id: wfId, trigger: 'webhook' }),
      ]);
    } finally {
      held.restore();
    }
  });

  it("a webhook is registered at its environment's URL even when the pointer's copy of the name is stale", async () => {
    const { org, production } = await workspace('Stale pointer name');
    const github = await tokenConnection('github', 'ghp_stale', org);
    await assignSlot(org, production, 'github', github);
    const env = await createEnv(org, 'named');
    await assignSlot(org, env, 'github', github);
    const wfId = await deploy(
      triggerDoc('github.new_push', { owner: 'acme', repo: 'named' }, 'stale name'),
      org,
    );
    await promote(org, wfId, 'named');
    const { id } = await activationIn(wfId, env);
    await db.query(`UPDATE workflow_env_pointers SET environment = 'stale-name' WHERE environment_id = $1`, [
      env,
    ]);
    await db.query(`UPDATE runtime_trigger_activations SET materialized = NULL WHERE id = $1`, [id]);
    const mark = providerCalls.length;

    await reconcile(wfId);

    expect(hookUrls(mark)).toEqual([expect.stringMatching(new RegExp(`/api/hooks/${wfId}/named$`))]);
    expect((await activationIn(wfId, env)).webhook_url).toMatch(new RegExp(`/api/hooks/${wfId}/named$`));
  });

  it('a GitHub hook renamed back to a URL whose old hook still awaits its delete registers there once that delete lands', async () => {
    const { org, production } = await workspace('GitHub rename back');
    const github = await tokenConnection('github', 'ghp_back', org);
    await assignSlot(org, production, 'github', github);
    const env = await createEnv(org, 'gh-back');
    await assignSlot(org, env, 'github', github);
    const wfId = await deploy(
      triggerDoc('github.new_push', { owner: 'acme', repo: 'back' }, 'github back'),
      org,
    );
    await promote(org, wfId, 'gh-back');
    const { id } = await activationIn(wfId, env);
    const original = await hookOf('back', id);

    githubRefuses = { method: 'DELETE', status: 500, message: 'Server Error' };
    await renameEnv(org, env, 'gh-away').expect(200);
    await movedTo(wfId, env, 'gh-away');
    githubRefuses = null;
    expect(await retired(wfId)).toEqual([
      { hook: original.split('/').pop(), last_error: expect.any(String) },
    ]);

    await renameEnv(org, env, 'gh-back').expect(200);
    const back = await movedTo(wfId, env, 'gh-back');

    expect(back.last_error).toBeNull();
    expect(githubHooks.has(original)).toBe(false);
    expect(githubHooks.has(await hookOf('back', id))).toBe(true);
    expect(await retired(wfId)).toEqual([]);
  });

  it('a new public base URL moves a webhook when the service starts, without waiting for a sweep', async () => {
    const wfId = await deploy(
      triggerDoc('github.new_push', { owner: 'acme', repo: 'boot' }, 'boot base url'),
    );
    const { id } = await activation(wfId);
    const oldHook = await hookOf('boot', id);
    const enqueue = jest.spyOn(app.get(TriggerSignalsService), 'enqueue').mockResolvedValue();
    const env = app.get<ConfigService<{ env: EnvConfig }, true>>(ConfigService).get('env', { infer: true });
    const previous = env.publicBaseUrl;
    try {
      env.publicBaseUrl = 'https://boot-tunnel.example.com';
      await app.get(TriggerReconcilerService).reconcileStale();
      expect(enqueue).toHaveBeenCalledWith(wfId);
      const mark = providerCalls.length;
      await reconcile(wfId);
      expect(hookUrls(mark)).toEqual([`https://boot-tunnel.example.com/api/hooks/${wfId}/production`]);
    } finally {
      env.publicBaseUrl = previous;
      enqueue.mockRestore();
    }
    expect(githubHooks.has(oldHook)).toBe(false);
  });

  it('renaming moves a Linear webhook, and a delete Linear could not do is kept and done later, though its trigger never reports a failed one', async () => {
    const { org, production } = await workspace('Linear rename');
    const key = await tokenConnection('linear', 'lin_api_rename', org);
    await assignSlot(org, production, 'linear', key);
    const env = await createEnv(org, 'lin');
    await assignSlot(org, env, 'linear', key);
    const wfId = await deploy(triggerDoc('linear.new_issue', {}, 'linear rename'), org);
    await promote(org, wfId, 'lin');
    const { id } = await activationIn(wfId, env);
    const old = await endpointOf(id);
    const mark = warnSpy.mock.calls.length;

    linearRefusesDelete = true;
    try {
      await renameEnv(org, env, 'lin-two').expect(200);
      await movedTo(wfId, env, 'lin-two');
    } finally {
      linearRefusesDelete = false;
    }

    expect(linearHooks.get(await endpointOf(id))).toMatch(new RegExp(`/api/hooks/${wfId}/lin-two$`));
    expect(linearHooks.get(old)).toMatch(new RegExp(`/api/hooks/${wfId}/lin$`));
    expect(warnings(mark)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(new RegExp(`linear\\.new_issue webhook ${old}.*was not deleted.*HTTP 503`)),
      ]),
    );
    await reconcile(wfId);
    expect(linearHooks.has(old)).toBe(false);
    expect(await retired(wfId)).toEqual([]);
  });

  it('deleting an environment whose app does not answer a webhook delete returns once the wait is up, and the retry deletes it', async () => {
    const { org, production } = await workspace('Silent app');
    const stripeKey = await tokenConnection('stripe', 'sk_test_silent', org);
    await assignSlot(org, production, 'stripe', stripeKey);
    const env = await createEnv(org, 'silent');
    await assignSlot(org, env, 'stripe', stripeKey);
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'silent app'), org);
    await promote(org, wfId, 'silent');
    const endpoint = await endpointOf((await activationIn(wfId, env)).id);
    let release = (): void => undefined;
    deleteGate = {
      handle: endpoint,
      reached: () => undefined,
      release: new Promise((resolve) => (release = resolve)),
    };

    const started = Date.now();
    await asA(http().delete(`/api/environments/${env}`).set('X-Org-Id', org)).expect(200);
    const took = Date.now() - started;

    expect(took).toBeLessThan(5_000);
    expect(await envExists(env)).toBe(false);
    expect(await retired(wfId)).toEqual([
      { hook: endpoint, last_error: expect.stringMatching(/did not answer the delete/) },
    ]);
    release();
    await app.get(TriggerReconcilerService).sweepAll();
    await retried();
    expect(stripeEndpoints.has(endpoint)).toBe(false);
    await eventually(async () => (await retired(wfId)).length === 0);
  });

  it('a webhook delete the app answers only after the wait is over needs no retry', async () => {
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'late answer'));
    const { id } = await activation(wfId);
    const endpoint = await endpointOf(id);
    let release = (): void => undefined;
    deleteGate = {
      handle: endpoint,
      reached: () => undefined,
      release: new Promise((resolve) => (release = resolve)),
    };
    await asA(http().delete(`/api/workflows/${wfId}`).set('X-Org-Id', orgId)).expect(200);
    expect(await retired(wfId)).toEqual([
      { hook: endpoint, last_error: expect.stringMatching(/did not answer the delete/) },
    ]);
    release();
    await eventually(async () => (await retired(wfId)).length === 0);
    expect(stripeEndpoints.has(endpoint)).toBe(false);
  });

  it('two deletes of one environment at once delete it once', async () => {
    const { org, production } = await workspace('Deleted twice');
    const stripeKey = await tokenConnection('stripe', 'sk_test_twice', org);
    await assignSlot(org, production, 'stripe', stripeKey);
    const env = await createEnv(org, 'twice');
    await assignSlot(org, env, 'stripe', stripeKey);
    const wfId = await deploy(triggerDoc('stripe.new_customer', {}, 'deleted twice'), org);
    await promote(org, wfId, 'twice');
    const endpoint = await endpointOf((await activationIn(wfId, env)).id);
    let reached = (): void => undefined;
    let release = (): void => undefined;
    const atGate = new Promise<void>((resolve) => (reached = resolve));
    deleteGate = { handle: endpoint, reached, release: new Promise((resolve) => (release = resolve)) };

    const first = asA(http().delete(`/api/environments/${env}`).set('X-Org-Id', org)).then((res) => res);
    await atGate;
    const second = asA(http().delete(`/api/environments/${env}`).set('X-Org-Id', org)).then((res) => res);
    release();

    expect([(await first).status, (await second).status].sort()).toEqual([200, 404]);
    const events = await db.query(
      `SELECT 1 FROM domain_events WHERE type = 'environment.deleted' AND subject_id = $1`,
      [env],
    );
    expect(events.rows).toHaveLength(1);
    expect(stripeEndpoints.has(endpoint)).toBe(false);
  });

  it('an environment promoted to again while it was being deleted is kept, and says so', async () => {
    const { org } = await workspace('Promoted again');
    const env = await createEnv(org, 'again');
    const wfId = await deploy(triggerDoc('orchestr:webhook', {}, 'promoted again'), org);
    await promote(org, wfId, 'again');
    const reconciler = app.get(TriggerReconcilerService);
    const real = reconciler.reconcile.bind(reconciler);
    const drained = jest.spyOn(reconciler, 'reconcile').mockImplementationOnce(async (workflowId, opts) => {
      await real(workflowId, opts);
      await promote(org, wfId, 'again');
    });
    let refused: request.Response;
    try {
      refused = await asA(http().delete(`/api/environments/${env}`).set('X-Org-Id', org)).expect(409);
    } finally {
      drained.mockRestore();
    }

    expect(refused.body.detail).toBe(
      "'again' was promoted again while it was being deleted, so it was kept — delete it again",
    );
    expect(await envExists(env)).toBe(true);
    await http().post(`/api/hooks/${wfId}/again`).send({ title: 'still live' }).expect(202);
    await asA(http().delete(`/api/environments/${env}`).set('X-Org-Id', org)).expect(200);
  });

  it('a webhook stood up before the upgrade that records its URL keeps its hook through a sweep after it', async () => {
    const wfId = await deploy(triggerDoc('github.new_push', { owner: 'acme', repo: 'upgrade' }, 'upgraded'));
    const { id } = await activation(wfId);
    const hook = await hookOf('upgrade', id);
    await db.query(
      `UPDATE runtime_trigger_activations SET webhook_url = NULL, materialized = materialized - 'webhookUrl' WHERE id = $1`,
      [id],
    );
    await db.query(M032);
    const mark = providerCalls.length;

    await app.get(TriggerReconcilerService).sweepAll();
    await retried();

    expect(providerCalls.slice(mark).filter((c) => c.url.includes('/repos/acme/upgrade'))).toEqual([]);
    expect(githubHooks.has(hook)).toBe(true);
    expect((await activation(wfId)).webhook_url).toMatch(new RegExp(`/api/hooks/${wfId}/production$`));
  });

  const commitOnly = async (org: string, wfId: string, doc: Record<string, unknown>): Promise<string> => {
    const head = await versionOf(org, wfId);
    await asA(
      http()
        .post(`/api/workflows/${wfId}/commit`)
        .set('X-Org-Id', org)
        .send({ workflow_ir: doc, commit_message: 'next', base_version_id: head }),
    ).expect(201);
    const versions = await asA(http().get(`/api/workflows/${wfId}/versions`).set('X-Org-Id', org)).expect(
      200,
    );
    return (versions.body.versions as Array<{ id: string; version_number: number }>).reduce((a, b) =>
      b.version_number > a.version_number ? b : a,
    ).id;
  };

  it('a re-promote of a new version still committing when a rename starts is waited for, and listed', async () => {
    const { org } = await workspace('Rename re-promote');
    const env = await createEnv(org, 'mv');
    const wfId = await deploy(triggerDoc('orchestr:webhook', {}, 'moving webhook'), org);
    await promote(org, wfId, 'mv');
    const v2 = await commitOnly(org, wfId, triggerDoc('orchestr:webhook', {}, 'moving webhook', 'body'));
    const held = gateEmits('workflow.promoted');
    try {
      const promoting = asA(
        http()
          .post(`/api/workflows/${wfId}/promote`)
          .set('X-Org-Id', org)
          .send({ environment: 'mv', version_id: v2 }),
      ).then((res) => res);
      await reached(held.arrived(0), 'the promote');
      const renaming = renameEnv(org, env, 'mv-two').then((res) => res);
      await lockWaiters(1);
      held.release(0);

      expect((await promoting).status).toBe(201);
      const refused = await renaming;
      expect(refused.status).toBe(409);
      expect(refused.body.url_changes).toEqual([
        expect.objectContaining({ workflow_id: wfId, trigger: 'webhook' }),
      ]);
    } finally {
      held.restore();
    }
    await http().post(`/api/hooks/${wfId}/mv`).send({ title: 'still here' }).expect(202);
  });

  it("a promote by the name a rename is taking away waits for it, then is refused 404 and creates nothing; one by the environment's id lands on it under its new name", async () => {
    const { org } = await workspace('Promote during rename');
    const env = await createEnv(org, 'qa');
    const racer = await deploy(triggerDoc('orchestr:webhook', {}, 'racing webhook'), org);
    const v1 = await versionOf(org, racer);
    const promoteDuringRename = async (
      to: string,
      target: Record<string, string>,
    ): Promise<{ renamed: number; promoted: request.Response }> => {
      const held = gateEmits('environment.renamed');
      try {
        const renaming = renameEnv(org, env, to).then((res) => res);
        await reached(held.arrived(0), 'the rename');
        const promoting = asA(
          http()
            .post(`/api/workflows/${racer}/promote`)
            .set('X-Org-Id', org)
            .send({ ...target, version_id: v1 }),
        ).then((res) => res);
        await lockWaiters(1);
        held.release(0);
        return { renamed: (await renaming).status, promoted: await promoting };
      } finally {
        held.restore();
      }
    };
    const namesIn = async (): Promise<string[]> =>
      (
        await db.query<{ name: string }>(
          `SELECT name FROM environments WHERE org_id = $1 AND name LIKE 'qa%' ORDER BY name`,
          [org],
        )
      ).rows.map((row) => row.name);

    const byName = await promoteDuringRename('qa-two', { environment: 'qa' });
    expect(byName.renamed).toBe(200);
    expect(byName.promoted.status).toBe(404);
    expect(byName.promoted.body).toEqual({
      detail:
        "This workspace has no environment named 'qa' — create it under Integrations → Environments first",
      code: 'environment_not_found',
    });
    expect(await namesIn()).toEqual(['qa-two']);
    expect(await pointersAt(env)).toEqual([]);

    const byId = await promoteDuringRename('qa-three', { environment_id: env });
    expect(byId.renamed).toBe(200);
    expect(byId.promoted.status).toBe(201);
    expect(byId.promoted.body).toMatchObject({ environment: 'qa-three', version_id: v1 });
    expect(await namesIn()).toEqual(['qa-three']);
    const pointer = await db.query(
      `SELECT environment, environment_id FROM workflow_env_pointers WHERE workflow_id = $1 AND environment_id = $2`,
      [racer, env],
    );
    expect(pointer.rows).toEqual([{ environment: 'qa-three', environment_id: env }]);
    await reconcile(racer);
    await http().post(`/api/hooks/${racer}/qa`).send({ title: 'not on qa' }).expect(404);
    await http().post(`/api/hooks/${racer}/qa-three`).send({ title: 'on qa-three' }).expect(202);
  });

  it("a stand-up refused over a pending delete at its URL lands it without waiting on another workflow's stalled retry, and deletes it once", async () => {
    const { org, production } = await workspace('Stalled queue');
    const github = await tokenConnection('github', 'ghp_stalled', org);
    await assignSlot(org, production, 'github', github);
    const env = await createEnv(org, 'zq-a');
    await assignSlot(org, env, 'github', github);
    const wfId = await deploy(
      triggerDoc('github.new_push', { owner: 'acme', repo: 'zq' }, 'behind a stall'),
      org,
    );
    await promote(org, wfId, 'zq-a');
    const { id } = await activationIn(wfId, env);
    const original = await hookOf('zq', id);
    githubRefuses = { method: 'DELETE', status: 500, message: 'Server Error' };
    await renameEnv(org, env, 'zq-b').expect(200);
    await movedTo(wfId, env, 'zq-b');
    githubRefuses = null;

    const other = await deploy(triggerDoc('stripe.new_customer', {}, 'stalled retry'));
    const endpoint = await endpointOf((await activation(other)).id);
    stripeRefuses = { method: 'DELETE', status: 500 };
    await commitAndPublish(other, triggerDoc('orchestr:trigger', {}, 'stalled retry'));
    stripeRefuses = null;
    let reached = (): void => undefined;
    let release = (): void => undefined;
    const atGate = new Promise<void>((resolve) => (reached = resolve));
    deleteGate = { handle: endpoint, reached, release: new Promise((resolve) => (release = resolve)) };
    await converge(other);
    await atGate;
    await converge(wfId);
    const mark = providerCalls.length;

    try {
      await renameEnv(org, env, 'zq-a').expect(200);
      const back = await movedTo(wfId, env, 'zq-a', false);
      expect(back.last_error).toBeNull();
      expect(githubHooks.has(original)).toBe(false);
    } finally {
      release();
    }
    await retried();

    expect(
      providerCalls.slice(mark).filter((c) => c.method === 'DELETE' && c.url.endsWith(original)),
    ).toHaveLength(1);
    expect(stripeEndpoints.has(endpoint)).toBe(false);
    expect(await retired(wfId)).toEqual([]);
  });

  it('a Linear delete that outlasts the wait and then fails is kept, and retried until Linear answers that it deleted it', async () => {
    const { org, production } = await workspace('Slow Linear');
    const key = await tokenConnection('linear', 'lin_api_slow', org);
    await assignSlot(org, production, 'linear', key);
    const env = await createEnv(org, 'lin-slow');
    await assignSlot(org, env, 'linear', key);
    const wfId = await deploy(triggerDoc('linear.new_issue', {}, 'slow linear'), org);
    await promote(org, wfId, 'lin-slow');
    const old = await endpointOf((await activationIn(wfId, env)).id);

    let release = (): void => undefined;
    linearDeleteGate = new Promise((resolve) => (release = resolve));
    linearRefusesDelete = true;
    try {
      await renameEnv(org, env, 'lin-slow-two').expect(200);
      await movedTo(wfId, env, 'lin-slow-two');
      expect(await retired(wfId)).toEqual([
        { hook: old, last_error: expect.stringMatching(/did not answer the delete/) },
      ]);
      release();
      await app.get(TriggerReconcilerService).sweepAll();
      await retried();
    } finally {
      release();
      linearRefusesDelete = false;
    }

    expect(await retired(wfId)).toEqual([{ hook: old, last_error: expect.stringMatching(/HTTP 503/) }]);
    expect(linearHooks.has(old)).toBe(true);
    await reconcile(wfId);
    expect(linearHooks.has(old)).toBe(false);
    expect(await retired(wfId)).toEqual([]);
  });

  it('a burst of queued reconciles runs a few at a time, and every one of them runs', async () => {
    const reconciler = app.get(TriggerReconcilerService);
    let inFlight = 0;
    let most = 0;
    const ran: string[] = [];
    const slow = jest.spyOn(reconciler, 'reconcile').mockImplementation(async (workflowId: string) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 50));
      ran.push(workflowId);
      inFlight -= 1;
    });
    const ids = Array.from({ length: 12 }, () => randomUUID());
    try {
      for (const workflowId of ids) await app.get(TriggerSignalsService).enqueue(workflowId);
      await eventually(() => Promise.resolve(ran.length === ids.length));
    } finally {
      slow.mockRestore();
    }

    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(5);
    expect([...ran].sort()).toEqual([...ids].sort());
  });

  it('renaming to a name another transaction is creating answers 409, not 500', async () => {
    const { org } = await workspace('Name taken meanwhile');
    const env = await createEnv(org, 'aa');
    const creating = new Client({ connectionString: dbUrl });
    await creating.connect();
    try {
      await creating.query('BEGIN');
      await creating.query(
        `INSERT INTO environments (id, org_id, name) VALUES (gen_random_uuid(), $1, 'bb')`,
        [org],
      );
      const renaming = renameEnv(org, env, 'bb').then((res) => res);
      await lockWaiters(1);
      await creating.query('COMMIT');

      const refused = await renaming;
      expect(refused.status).toBe(409);
      expect(refused.body.detail).toBe("An environment named 'bb' already exists");
    } finally {
      await creating.end();
    }
    expect((await db.query(`SELECT name FROM environments WHERE id = $1`, [env])).rows).toEqual([
      { name: 'aa' },
    ]);
  });

  it('a confirmation counts only for the URLs it was shown, and an empty one is no confirmation', async () => {
    const { org } = await workspace('Confirmed URLs');
    const env = await createEnv(org, 'edge');
    const wfId = await deploy(triggerDoc('orchestr:webhook', {}, 'edge webhook'), org);
    await promote(org, wfId, 'edge');
    const shown = await renameEnv(org, env, 'edge-two').expect(409);

    const elsewhere = await renameEnv(org, env, 'edge-three', shown.body.url_changes).expect(409);
    expect(elsewhere.body.url_changes).toEqual([
      expect.objectContaining({ to: `/api/hooks/${wfId}/edge-three` }),
    ]);
    const empty = await renameEnv(org, env, 'edge-two', []).expect(409);
    expect(empty.body.detail).toMatch(
      /^Renaming 'edge' to 'edge-two' changes the URL of an incoming webhook or chat trigger/,
    );

    await renameEnv(org, env, 'edge-two', shown.body.url_changes).expect(200);
  });

  it("a renamed environment's old URL serves nothing, even where a pointer still carries the old name", async () => {
    const { org } = await workspace('Stale name served');
    const env = await createEnv(org, 'old-name');
    const wfId = await deploy(triggerDoc('orchestr:webhook', {}, 'stale name webhook'), org);
    await promote(org, wfId, 'old-name');
    const shown = await renameEnv(org, env, 'new-name').expect(409);
    await renameEnv(org, env, 'new-name', shown.body.url_changes).expect(200);
    // What an earlier race left: the pointer still named for the env's old name.
    await db.query(`UPDATE workflow_env_pointers SET environment = 'old-name' WHERE environment_id = $1`, [
      env,
    ]);

    await http().post(`/api/hooks/${wfId}/old-name`).send({ title: 'stale' }).expect(404);
    await http().post(`/api/hooks/${wfId}/new-name`).send({ title: 'current' }).expect(202);
  });
});
