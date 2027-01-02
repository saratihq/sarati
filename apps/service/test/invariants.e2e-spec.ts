import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ThrottlerStorage } from '@nestjs/throttler';
import { Client } from 'pg';
import request from 'supertest';
import type { FetchLike, FetchLikeResponse } from '@sarati/actions-sdk';

import { AccountDeletionService } from '../src/accounts/account-deletion.service';
import { deletionFinished } from '../src/accounts/account-deletion.sql';
import { ApiKeysService } from '../src/api-keys/api-keys.service';
import { AppModule } from '../src/app.module';
import {
  AGENT_SCOPED_TO_OTHER_ORG,
  KEY_SCOPED_TO_OTHER_ORG,
  TEAM_AGENT_SCOPED_TO_OTHER_ORG,
} from '../src/auth/principal';
import { TEAM_SCOPES } from '../src/auth/scopes';
import { configureApp } from '../src/bootstrap';
import { compileForRun } from '../src/compiler/compile-for-run';
import { compileWorkflowIrDag } from '../src/compiler/compile-ir-dag';
import { pkceChallenge } from '../src/common/pkce';
import { EncryptionService } from '../src/common/crypto/encryption.service';
import type { EnvConfig } from '../src/config/env.config';
import { ConnectionsService, KEY_CHECK_FETCH } from '../src/connections/connections.service';
import {
  ENTITLEMENTS_PROVIDER,
  OpenCoreEntitlements,
  type EntitlementsProvider,
} from '../src/entitlements/entitlements';
import { computeDiff } from '../src/ir/diff';
import { sqlOverClient } from '../src/database/sql-port';
import { AgentGrantsService } from '../src/mcp-auth/agent-grants.service';
import { utcMonthOf } from '../src/platform/composio-usage.service';
import { PlatformKeysService } from '../src/platform/platform-keys.service';
import type { WorkflowIR } from '../src/ir/models';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { type AgentResult } from '../src/runtime/agent';
import { ScriptedAgentModel } from '../src/runtime/agent.testkit';
import type { DagAgentNode } from '../src/runtime/dag-plan';
import { DagInterpreter } from '../src/runtime/dag-interpreter';
import { SDK_ACTIONS_FETCH } from '../src/providers/sdk-actions.provider';
import { SDK_POLLING_FETCH } from '../src/providers/sdk-polling.provider';
import { SDK_WEBHOOK_FETCH } from '../src/providers/sdk-webhook.provider';
import { composioToolFor } from '../src/providers/sdk-actions.registry';
import { RunRetentionService } from '../src/runs/run-retention.service';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { AgentProcess } from '../../agent/src/testing/composer-harness';
import { insertAccount, sessionFor } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { type ComposioFixture, startComposioFixture } from './support/composio-fixture';
import { ir, irNode, webhookDoc } from './support/golden-docs';
import { bootLimitsApp, edgeOn, type LimitsApp, MOCK_USER_ID, until } from './support/limits-fixture';
import { listenOnLoopback } from './support/listen';
import { bootDeletionApp } from './support/deletion-harness';
import { startMailCatcher, type MailCatcher } from './support/mail-catcher';
import { insertPersonalOrgs } from './support/personal-org';
import { GithubFake, GoogleFake } from './support/provider-fakes';
import { CODE_SUBJECT, codeIn } from './support/sign-up';
import { bootSsoApp, newBinding, snapshotEnv } from './support/sso-app';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';
import { stepNow, totpNow } from './support/totp';

const TEST_FERNET_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

/** A Gmail behind our own Gmail actions: one mailbox per access token, and every search it is asked. */
const MAILBOXES: Record<string, string> = {
  'tok-authored': 'author@e2e.local',
  'tok-staging': 'staging@e2e.local',
  'tok-runner': 'runner@e2e.local',
  'tok-runner-2': 'runner2@e2e.local',
  'tok-slot': 'slot@e2e.local',
};
const gmailSearches: string[] = [];

/** GitHub and Airtable behind a pasted key `<person>-<n>`: the account is the person, a table is empty, and each webhook made has a number of its own. */
const HOOK_CALLS: string[] = [];
const pastedKeyFetch: FetchLike = (input, init) => {
  const { pathname } = new URL(String(input));
  const [, key = '', person] =
    /((nina|omar)-\d)"/.exec(JSON.stringify([...new Headers(init?.headers)])) ?? [];
  if (!pathname.includes('/hooks')) return Promise.resolve(Response.json({ id: person, records: [] }));
  HOOK_CALLS.push(`${init?.method} ${key}`);
  return Promise.resolve(
    init?.method === 'DELETE'
      ? new Response(null, { status: 204 })
      : Response.json({ id: HOOK_CALLS.length }, { status: 201 }),
  );
};
const gmailFetch: FetchLike = (input, init) => {
  const url = new URL(String(input));
  const token = (init?.headers?.authorization ?? '').replace(/^Bearer /, '');
  const reply = (status: number, body: unknown): Promise<FetchLikeResponse> =>
    Promise.resolve({
      status,
      headers: { forEach: (cb) => cb('application/json', 'content-type') },
      text: () => Promise.resolve(JSON.stringify(body)),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    });
  if (url.pathname.endsWith('/profile')) {
    const email = MAILBOXES[token];
    return email
      ? reply(200, { emailAddress: email, messagesTotal: 1, threadsTotal: 1, historyId: '1' })
      : reply(401, { error: { code: 401, message: 'Invalid Credentials' } });
  }
  if (url.pathname.endsWith('/messages')) {
    gmailSearches.push(url.searchParams.get('q') ?? '');
    return reply(200, { messages: [], resultSizeEstimate: 0 });
  }
  return reply(404, { error: { code: 404, message: `unexpected ${url.pathname}` } });
};

/** Workspace → the numbers a plan would set there, over the open core's answers for every other workspace. */
const PLANNED_LIMITS = new Map<string, Record<string, number>>();
/** Every metric the entitlements seam is asked, for which workspace, in order. */
const ASKED_LIMITS: Array<{ orgId: string | null; metric: string }> = [];

/**
 * THE CONSTITUTION (src/domain/README.md): one named test per load-bearing rule.
 * A red test here means the change is wrong, or is a deliberate amendment that says so — never edit the test to pass.
 */
describe('domain invariants (the constitution)', () => {
  let app: INestApplication;
  let db: Client;
  let reconciler: TriggerReconcilerService;

  const ir = (texts: string[], name = 'invariant probe') => ({
    version: '1',
    name,
    description: '',
    nodes: [
      {
        id: 'trigger',
        name: 'Trigger',
        node_type: 'orchestr:trigger',
        type_version: 1,
        parameters: {},
        position: { x: 0, y: 0 },
        metadata: {},
      },
      {
        id: 'announce',
        name: 'Announce',
        node_type: 'text.concat',
        type_version: 1,
        parameters: { texts, separator: '' },
        position: { x: 300, y: 0 },
        metadata: {},
      },
    ],
    edges: [
      {
        id: 'e1',
        source_node_id: 'trigger',
        source_port: 0,
        target_node_id: 'announce',
        target_port: 0,
        port_type: 'main',
      },
    ],
    settings: { execution_order: 'v1', extra: {} },
    metadata: { engine: 'orchestr' },
  });

  const http = () => request(app.getHttpServer());
  const seed = async (name: string): Promise<string> => {
    const dep = await http()
      .post('/api/deploy')
      .send({ workflow_json: ir(['v1'], name) })
      .expect(201);
    return dep.body.workflow_id as string;
  };

  // ─── fixtures: a trigger is an IR NODE in the version doc ───

  /** A version doc whose SOURCE is a native canvas trigger node feeding an `announce` step. */
  const triggerIr = (
    trigger: { node_type: string; parameters?: Record<string, unknown>; metadata?: { trigger: true } },
    marker: string,
    name = 'canvas trigger probe',
  ) => ({
    version: '1',
    name,
    description: '',
    nodes: [
      {
        id: 'trig',
        name: 'Trigger',
        node_type: trigger.node_type,
        type_version: 1,
        parameters: trigger.parameters ?? {},
        position: { x: 0, y: 0 },
        metadata: trigger.metadata ?? {},
      },
      {
        id: 'announce',
        name: 'Announce',
        node_type: 'text.concat',
        type_version: 1,
        parameters: { values: [marker], separator: '' },
        position: { x: 300, y: 0 },
        metadata: {},
      },
    ],
    edges: [
      {
        id: 'e1',
        source_node_id: 'trig',
        source_port: 0,
        target_node_id: 'announce',
        target_port: 0,
        port_type: 'main',
      },
    ],
    settings: { execution_order: 'v1', extra: {} },
    metadata: { engine: 'orchestr' },
  });

  const webhookIr = (marker: string, name?: string) =>
    triggerIr({ node_type: 'orchestr:webhook' }, marker, name);
  const scheduleIr = (marker: string, props: Record<string, unknown>, name?: string) =>
    triggerIr({ node_type: 'orchestr:schedule', parameters: props }, marker, name);

  const seedDoc = async (doc: Record<string, unknown>): Promise<string> => {
    const dep = await http().post('/api/deploy').send({ workflow_json: doc }).expect(201);
    return dep.body.workflow_id as string;
  };

  const versionId = async (wf: string, versionNumber: number): Promise<string> => {
    const res = await http().get(`/api/workflows/${wf}/versions?branch=main`).expect(200);
    const found = (res.body.versions as Array<{ id: string; version_number: number }>).find(
      (v) => v.version_number === versionNumber,
    );
    return found!.id;
  };

  const awaitRun = async (runId: string): Promise<Record<string, unknown>> => {
    let run: Record<string, unknown> = {};
    for (let i = 0; i < 50; i++) {
      const res = await http().get(`/api/runs/${runId}`).expect(200);
      run = res.body as Record<string, unknown>;
      if (run.status === 'completed' || run.status === 'error') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return run;
  };

  /** The activation row for a workflow's env — scoped by NAME because deploy also auto-promotes to production. */
  const activationRow = async (
    wf: string,
    envName: string,
  ): Promise<{ id: string; version_id: string; trigger_node_id: string; kind: string }> => {
    const res = await db.query(
      `SELECT a.id, a.version_id, a.trigger_node_id, a.kind
         FROM runtime_trigger_activations a
         JOIN environments e ON e.id = a.environment_id
        WHERE a.workflow_id = $1 AND e.name = $2`,
      [wf, envName],
    );
    return res.rows[0];
  };

  const scheduleCursor = async (activationId: string): Promise<string | null> => {
    const res = await db.query(
      `SELECT value FROM runtime_activation_store WHERE activation_id = $1 AND key = 'schedule.lastFire'`,
      [activationId],
    );
    return (res.rows[0]?.value as string | null) ?? null;
  };

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'true';
    process.env.FERNET_KEY = TEST_FERNET_KEY;
    // Rate limits have their own contract test (app.e2e-spec "429 contract"); left on here they only
    // cap how many invariants this file may assert, and the cap is wall-clock dependent. Disabled at
    // the storage: a per-route @Throttle overrides the env-driven limit, and APP_GUARD ignores
    // overrideGuard, so this is the only seam that actually stops the counting.
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(SDK_ACTIONS_FETCH)
      .useValue(gmailFetch)
      .overrideProvider(KEY_CHECK_FETCH)
      .useValue(pastedKeyFetch)
      .overrideProvider(SDK_WEBHOOK_FETCH)
      .useValue(pastedKeyFetch)
      .overrideProvider(SDK_POLLING_FETCH)
      .useValue(pastedKeyFetch)
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: () =>
          Promise.resolve({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 }),
      })
      .overrideProvider(ENTITLEMENTS_PROVIDER)
      .useFactory({
        factory: (config: ConfigService<{ env: EnvConfig }, true>): EntitlementsProvider => {
          const core = new OpenCoreEntitlements(config);
          return {
            allows: () => core.allows(),
            limitFor: (orgId, metric) => {
              ASKED_LIMITS.push({ orgId, metric });
              const planned = orgId ? PLANNED_LIMITS.get(orgId)?.[metric] : undefined;
              return planned === undefined ? core.limitFor(orgId, metric) : Promise.resolve(planned);
            },
          };
        },
        inject: [ConfigService],
      })
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    // pg-boss is off in e2e, so pointer moves reconcile inline and the reconciler can be driven directly.
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    reconciler = app.get(TriggerReconcilerService);
  }, 30_000);

  afterAll(async () => {
    await db.end();
    await app.close();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.MOCK_AUTH = 'false';
  });

  it('per-branch numbering: a branch inherits its fork point and its first own commit is v1', async () => {
    const wf = await seed('inv numbering');
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: ir(['v2']), branch: 'main' })
      .expect(201);
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
    const commit = await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: ir(['lane-1']), branch: 'lane' })
      .expect(201);
    expect(commit.body.version_number).toBe(1); // the branch's OWN lane starts at 1
    const main = await http().get(`/api/workflows/${wf}/versions?branch=main`).expect(200);
    expect(main.body.versions.map((v: { version_number: number }) => v.version_number).sort()).toEqual([
      1, 2,
    ]);
    await http().delete(`/api/workflows/${wf}`).expect(200);
  });

  it('save never moves live: commits advance the head, only publish moves the pointer', async () => {
    const wf = await seed('inv save-live');
    const before = await http().get(`/api/workflows/${wf}`).expect(200);
    expect(before.body.live_version).toBe(1);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: ir(['v2']), branch: 'main' })
      .expect(201);
    const after = await http().get(`/api/workflows/${wf}`).expect(200);
    expect(after.body.latest_version).toBe(2);
    expect(after.body.live_version).toBe(1); // untouched by the save
    await http().post(`/api/workflows/${wf}/publish`).send({}).expect(201);
    const published = await http().get(`/api/workflows/${wf}`).expect(200);
    expect(published.body.live_version).toBe(2); // the explicit act moved it
    await http().delete(`/api/workflows/${wf}`).expect(200);
  });

  it('no-diff commits mint nothing: the head is the save', async () => {
    const wf = await seed('inv no-diff');
    const again = await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: ir(['v1']), branch: 'main' })
      .expect(201);
    expect(again.body.no_changes).toBe(true);
    expect(again.body.version_number).toBe(1);
    const versions = await http().get(`/api/workflows/${wf}/versions?branch=main`).expect(200);
    expect(versions.body.versions).toHaveLength(1);
    await http().delete(`/api/workflows/${wf}`).expect(200);
  });

  it('a merge the target already contains mints nothing, through BOTH entry points', async () => {
    const wf = await seed('inv contained');
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'idle' }).expect(201);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: ir(['v2']), branch: 'main' })
      .expect(201);

    const merge = await http()
      .post(`/api/workflows/${wf}/branches/idle/merge`)
      .send({ target_branch: 'main' })
      .expect(409);
    const review = await http()
      .post(`/api/workflows/${wf}/reviews`)
      .send({ source_branch: 'idle', title: 'nothing' })
      .expect(409);

    expect(merge.body.code).toBe('nothing_to_merge');
    expect(review.body.code).toBe('nothing_to_review');
    const versions = await http().get(`/api/workflows/${wf}/versions?branch=main`).expect(200);
    expect(versions.body.versions).toHaveLength(2);
    const branches = await http().get(`/api/workflows/${wf}/branches`).expect(200);
    expect(branches.body.branches.map((b: { name: string }) => b.name)).toContain('idle');
    await http().delete(`/api/workflows/${wf}`).expect(200);
  });

  it('field-level conflicts: same-field edits collide, different-field edits merge clean', async () => {
    const wf = await seed('inv conflicts');
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
    // Same field both sides → conflict reported, nothing merged.
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: ir(['main-side']), branch: 'main' })
      .expect(201);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: ir(['lane-side']), branch: 'lane' })
      .expect(201);
    const merge = await http()
      .post(`/api/workflows/${wf}/branches/lane/merge`)
      .send({ target_branch: 'main' })
      .expect(201);
    expect(merge.body.status).toBe('conflicts'); // reported, nothing merged
    const conflict = merge.body.conflicts[0];
    expect(conflict.field_path).toBe('parameters.texts'); // FIELD-level, keyed inside the node
    expect(conflict.source_value).toEqual(['lane-side']);
    expect(conflict.target_value).toEqual(['main-side']);
    await http().delete(`/api/workflows/${wf}`).expect(200);

    // Different fields of the SAME node merge clean — this goes red if granularity coarsens field→node.
    const wf2 = await seed('inv field-level');
    await http().post(`/api/workflows/${wf2}/branches`).send({ name: 'lane' }).expect(201);
    const sepDoc = ir(['v1']); // ancestor announce: { texts: ['v1'], separator: '' }
    (sepDoc.nodes[1] as { parameters: { separator: string } }).parameters.separator = ' | '; // MAIN edits separator
    await http()
      .post(`/api/workflows/${wf2}/commit`)
      .send({ workflow_ir: sepDoc, branch: 'main' })
      .expect(201);
    await http()
      .post(`/api/workflows/${wf2}/commit`)
      .send({ workflow_ir: ir(['lane-edit']), branch: 'lane' }) // LANE edits texts (a different field)
      .expect(201);
    const clean = await http()
      .post(`/api/workflows/${wf2}/branches/lane/merge`)
      .send({ target_branch: 'main' })
      .expect(201);
    expect(clean.body.status).toBe('merged'); // different fields → NO collision, merged clean
    const versions = await http().get(`/api/workflows/${wf2}/versions?branch=main`).expect(200);
    const mergedV = (
      versions.body.versions as Array<{ id: string; workflow_ir: { nodes: Array<Record<string, unknown>> } }>
    ).find((v) => v.id === clean.body.merged_version_id)!;
    const announce = mergedV.workflow_ir.nodes.find((n) => n.id === 'announce') as {
      parameters: Record<string, unknown>;
    };
    expect(announce.parameters.separator).toBe(' | '); // main's field survived
    expect(announce.parameters.texts).toEqual(['lane-edit']); // lane's field survived
    await http().delete(`/api/workflows/${wf2}`).expect(200);
  });

  it('a protected target refuses any merge no approved review authorised, through BOTH entry points', async () => {
    const wf = await seed('inv protected-merge');
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: ir(['lane-change']), branch: 'lane' })
      .expect(201);
    await http()
      .patch(`/api/workflows/${wf}/branches/main/protection`)
      .send({ is_protected: true })
      .expect(200);

    // Authored change cannot land on it directly either.
    const direct_commit = await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: ir(['straight-to-main']), branch: 'main' })
      .expect(409);
    expect(direct_commit.body.code).toBe('branch_protected');

    // Branches page: no review at all.
    const direct = await http()
      .post(`/api/workflows/${wf}/branches/lane/merge`)
      .send({ target_branch: 'main' })
      .expect(400);
    expect(direct.body.detail).toContain('protected');

    // Reviews page: a review that exists but is not approved.
    const review = await http()
      .post(`/api/workflows/${wf}/reviews`)
      .send({ source_branch: 'lane', target_branch: 'main', title: 'lane → main' })
      .expect(201);
    await http().post(`/api/workflows/${wf}/reviews/${review.body.id}/merge`).send({}).expect(400);
    await http().post(`/api/workflows/${wf}/branches/lane/merge`).send({ target_branch: 'main' }).expect(400);

    // Approved — both entry points open.
    await http()
      .post(`/api/workflows/${wf}/reviews/${review.body.id}/approve`)
      .send({ decision: 'approved' })
      .expect(201);
    const merged = await http()
      .post(`/api/workflows/${wf}/branches/lane/merge`)
      .send({ target_branch: 'main' })
      .expect(201);
    expect(merged.body.status).toBe('merged');
    await http().delete(`/api/workflows/${wf}`).expect(200);
  });

  it('a protected target takes only what an approval covered, never conflicts resolved while merging, and cannot be deleted', async () => {
    const wf = await seed('inv reviewed-only');
    const setMain = async (texts: string[]): Promise<void> => {
      await http()
        .patch(`/api/workflows/${wf}/branches/main/protection`)
        .send({ is_protected: false })
        .expect(200);
      await http()
        .post(`/api/workflows/${wf}/commit`)
        .send({ workflow_ir: ir(texts), branch: 'main' })
        .expect(201);
      await http()
        .patch(`/api/workflows/${wf}/branches/main/protection`)
        .send({ is_protected: true })
        .expect(200);
    };
    const approve = (review: string) =>
      http()
        .post(`/api/workflows/${wf}/reviews/${review}/approve`)
        .send({ decision: 'approved' })
        .expect(201);
    const fromReview = (review: string) =>
      http().post(`/api/workflows/${wf}/reviews/${review}/merge`).send({});
    const fromBranches = () =>
      http().post(`/api/workflows/${wf}/branches/lane/merge`).send({ target_branch: 'main' });

    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: ir(['reviewed']), branch: 'lane' })
      .expect(201);
    await http()
      .patch(`/api/workflows/${wf}/branches/main/protection`)
      .send({ is_protected: true })
      .expect(200);
    const review = (
      await http()
        .post(`/api/workflows/${wf}/reviews`)
        .send({ source_branch: 'lane', target_branch: 'main', title: 'lane → main' })
        .expect(201)
    ).body.id as string;
    await approve(review);

    // An approval covers the version it saw: a later commit needs approving again, through both doors.
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: ir(['unreviewed']), branch: 'lane' })
      .expect(201);
    for (const res of [await fromReview(review), await fromBranches()]) {
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('approval_stale');
    }
    expect(
      (await http().get(`/api/workflows/${wf}/reviews/${review}`).expect(200)).body.approval_current,
    ).toBe(false);
    await approve(review);
    expect(
      (await http().get(`/api/workflows/${wf}/reviews/${review}`).expect(200)).body.approval_current,
    ).toBe(true);

    // Conflicts are never resolved while merging into it — neither offered nor accepted.
    await setMain(['main-moved']);
    const headOf = async (branch: string): Promise<string> =>
      (await http().get(`/api/workflows/${wf}/branches/${branch}/head`).expect(200)).body.head.version_id;
    for (const res of [
      await fromReview(review),
      await fromBranches(),
      await http()
        .post(`/api/workflows/${wf}/branches/lane/merge`)
        .send({
          target_branch: 'main',
          source_version_id: await headOf('lane'),
          target_version_id: await headOf('main'),
          resolutions: [{ node_id: 'announce', field_path: 'parameters.texts', choice: 'source' }],
        }),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('protected_merge_conflicts');
    }

    // They are resolved on the branch instead, which a review and a test then see.
    const update = await http()
      .post(`/api/workflows/${wf}/branches/lane/update`)
      .send({ from_branch: 'main' })
      .expect(201);
    expect(update.body.status).toBe('conflicts');
    const resolved = await http()
      .post(`/api/workflows/${wf}/branches/lane/update`)
      .send({
        from_branch: 'main',
        source_version_id: update.body.source_version_id,
        target_version_id: update.body.target_version_id,
        resolutions: [
          { node_id: 'announce', field_path: 'parameters.texts', choice: 'custom', value: ['both'] },
        ],
      })
      .expect(201);
    expect(resolved.body.status).toBe('merged');
    expect((await fromReview(review)).body.code).toBe('approval_stale');
    await approve(review);
    expect((await fromReview(review).expect(201)).body.status).toBe('merged');

    // A rollback to what the head already holds mints nothing, so it cannot re-head a protected branch.
    const head = (await http().get(`/api/workflows/${wf}/branches/main/head`).expect(200)).body.head as {
      version_id: string;
      version_number: number;
    };
    const rollback = await http()
      .post(`/api/workflows/${wf}/versions/${head.version_number}/rollback?branch=main`)
      .expect(201);
    expect(rollback.body).toMatchObject({ no_changes: true, new_version_number: head.version_number });
    expect(
      (
        (await http().get(`/api/workflows/${wf}/branches/main/head`).expect(200)).body.head as {
          version_id: string;
        }
      ).version_id,
    ).toBe(head.version_id);

    // A protected branch cannot be deleted, so it cannot be recreated unprotected either; unprotected, it can.
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'release' }).expect(201);
    await http()
      .patch(`/api/workflows/${wf}/branches/release/protection`)
      .send({ is_protected: true })
      .expect(200);
    const refused = await http().delete(`/api/workflows/${wf}/branches/release`).expect(409);
    expect(refused.body.code).toBe('branch_protected');
    await http()
      .patch(`/api/workflows/${wf}/branches/release/protection`)
      .send({ is_protected: false })
      .expect(200);
    await http().delete(`/api/workflows/${wf}/branches/release`).expect(200);
    await http().delete(`/api/workflows/${wf}`).expect(200);
  });

  it('picks on a conflict that do not name both versions they were made on are refused at every merge door, and nothing moves', async () => {
    const wf = await seed('inv picks name their versions');
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
    for (const branch of ['lane', 'main']) {
      await http()
        .post(`/api/workflows/${wf}/commit`)
        .send({ workflow_ir: ir([`${branch}-side`]), branch })
        .expect(201);
    }
    const review = (
      await http()
        .post(`/api/workflows/${wf}/reviews`)
        .send({ source_branch: 'lane', target_branch: 'main', title: 'lane → main' })
        .expect(201)
    ).body.id as string;
    const heads = async (): Promise<unknown[]> => [
      (await http().get(`/api/workflows/${wf}/branches/main/head`).expect(200)).body.head,
      (await http().get(`/api/workflows/${wf}/branches/lane/head`).expect(200)).body.head,
    ];
    const before = await heads();

    for (const [door, body] of [
      [`branches/lane/merge`, { target_branch: 'main' }],
      [`reviews/${review}/merge`, {}],
      [`branches/lane/update`, { from_branch: 'main' }],
    ] as const) {
      const send = (more: object) =>
        http()
          .post(`/api/workflows/${wf}/${door}`)
          .send({ ...body, ...more });
      const asked = (await send({}).expect(201)).body;
      expect(asked.status).toBe('conflicts');
      const { source_version_id, target_version_id } = asked;
      const resolutions = [{ node_id: 'announce', field_path: 'parameters.texts', choice: 'source' }];
      for (const named of [{}, { source_version_id }, { target_version_id }]) {
        const refused = await send({ ...named, resolutions });
        expect(refused.status).toBe(400);
        expect(refused.body.code).toBe('merge_versions_required');
      }
    }
    expect(await heads()).toEqual(before);
    await http().delete(`/api/workflows/${wf}`).expect(200);
  });

  it('a protected target refuses a merge while the latest test of its heads is failing, through BOTH entry points', async () => {
    // A trigger payload decides each side: `fail` breaks only the branch; `down` breaks main too.
    const codeIr = (code: string, name: string, triggerName = 'Trigger'): Record<string, unknown> => {
      const base = ir(['unused'], name);
      return {
        ...base,
        nodes: [
          { ...base.nodes[0], name: triggerName },
          {
            id: 'check',
            name: 'Check',
            node_type: 'orchestr:code',
            type_version: 1,
            parameters: { language: 'js', code },
            position: { x: 300, y: 0 },
            metadata: {},
          },
        ],
        edges: [{ ...base.edges[0], target_node_id: 'check' }],
      };
    };
    const mainCode = "if (trigger.down) throw new Error('down'); return { ok: true };";
    const branchCode = "if (trigger.fail || trigger.down) throw new Error('boom'); return { ok: true };";
    const setUp = async (name: string): Promise<{ wf: string; review: string }> => {
      const wf = await seedDoc(codeIr(mainCode, name));
      await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
      await http()
        .post(`/api/workflows/${wf}/commit`)
        .send({ workflow_ir: codeIr(branchCode, name), branch: 'lane' })
        .expect(201);
      await protect(wf, true);
      const review = await http()
        .post(`/api/workflows/${wf}/reviews`)
        .send({ source_branch: 'lane', target_branch: 'main', title: 'lane → main' })
        .expect(201);
      await http()
        .post(`/api/workflows/${wf}/reviews/${review.body.id}/approve`)
        .send({ decision: 'approved' })
        .expect(201);
      return { wf, review: review.body.id as string };
    };
    const protect = (wf: string, on: boolean) =>
      http().patch(`/api/workflows/${wf}/branches/main/protection`).send({ is_protected: on }).expect(200);
    const test = async (wf: string, review: string, payload: Record<string, unknown>): Promise<string> =>
      (
        await http()
          .post(`/api/workflows/${wf}/reviews/${review}/test`)
          .send({ trigger_payload: payload })
          .expect(201)
      ).body.verdict as string;
    const blockedOnCard = async (wf: string, review: string): Promise<unknown> =>
      (await http().get(`/api/workflows/${wf}/reviews/${review}`).expect(200)).body.merge_blocked_by_test;
    const mergeFromReview = (wf: string, review: string) =>
      http().post(`/api/workflows/${wf}/reviews/${review}/merge`).send({});
    const mergeFromBranches = (wf: string) =>
      http().post(`/api/workflows/${wf}/branches/lane/merge`).send({ target_branch: 'main' });

    const { wf, review } = await setUp('inv failing-test-merge');
    expect(await test(wf, review, { fail: true })).toBe('red');

    // Both doors refuse — the branches page included, which once checked only the approval — and say whose test it is.
    for (const refused of [await mergeFromReview(wf, review), await mergeFromBranches(wf)]) {
      expect(refused.status).toBe(400);
      expect(refused.body.detail).toContain('the pre-merge test is failing');
      expect(refused.body).toMatchObject({ code: 'merge_test_failing', review_id: review });
    }
    expect(await blockedOnCard(wf, review)).toMatchObject({
      review_id: review,
      title: 'lane → main',
      source_branch: 'lane',
    });

    // A test where main fails too decides nothing, so it cannot lift a real failure.
    expect(await test(wf, review, { down: true })).toBe('green');
    expect((await mergeFromBranches(wf)).body).toMatchObject({ review_id: review });

    // Any review into main counts, and the LATEST test of these heads decides.
    // Inserted, not opened: two live reviews of one pair can only come from an earlier release.
    const siblingId = randomUUID();
    await db.query(
      `INSERT INTO workflow_reviews
         (id, workflow_id, source_branch_id, target_branch_id, title, status, author_id, created_at, updated_at)
       SELECT $1, workflow_id, source_branch_id, target_branch_id, 'second look', 'open', author_id, now(), now()
         FROM workflow_reviews WHERE id = $2`,
      [siblingId, review],
    );
    expect(await test(wf, siblingId, {})).toBe('green');
    expect(await blockedOnCard(wf, review)).toBeNull();
    expect(await test(wf, siblingId, { fail: true })).toBe('red');
    expect(await blockedOnCard(wf, review)).toMatchObject({
      review_id: siblingId,
      title: 'second look',
      source_branch: 'lane',
    });

    // Closing the review that ran it does not erase that failure…
    await http().post(`/api/workflows/${wf}/reviews/${siblingId}/close`).send({}).expect(201);
    expect((await mergeFromBranches(wf)).body).toMatchObject({
      code: 'merge_test_failing',
      review_id: siblingId,
    });

    // …a passing re-test of these same heads lifts it.
    expect(await test(wf, review, {})).toBe('green');
    expect((await mergeFromBranches(wf)).status).toBe(201);
    await http().delete(`/api/workflows/${wf}`).expect(200);

    // A failing test of OTHER heads says nothing — whichever side moved.
    const source = await setUp('inv stale-source');
    expect(await test(source.wf, source.review, { fail: true })).toBe('red');
    await http()
      .post(`/api/workflows/${source.wf}/commit`)
      .send({ workflow_ir: codeIr(mainCode, 'inv stale-source'), branch: 'lane' })
      .expect(201);
    // The new commit also needs approving again (approvals cover the version they saw) — that is not the test gate.
    await http()
      .post(`/api/workflows/${source.wf}/reviews/${source.review}/approve`)
      .send({ decision: 'approved' })
      .expect(201);
    expect((await mergeFromReview(source.wf, source.review).expect(201)).body.status).toBe('merged');
    await http().delete(`/api/workflows/${source.wf}`).expect(200);

    const target = await setUp('inv stale-target');
    expect(await test(target.wf, target.review, { fail: true })).toBe('red');
    await protect(target.wf, false);
    await http()
      .post(`/api/workflows/${target.wf}/commit`)
      .send({ workflow_ir: codeIr(mainCode, 'inv stale-target', 'Start'), branch: 'main' })
      .expect(201);
    await protect(target.wf, true);
    expect((await mergeFromBranches(target.wf)).status).toBe(201);
    await http().delete(`/api/workflows/${target.wf}`).expect(200);
  }, 90_000);

  it('latest floats to the merge commit, inside the merge itself', async () => {
    const wf = await seed('inv latest-floats');
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: ir(['lane-change']), branch: 'lane' })
      .expect(201);
    await http().post(`/api/workflows/${wf}/branches/lane/merge`).send({}).expect(201);
    const main = await http().get(`/api/workflows/${wf}/versions?branch=main`).expect(200);
    const head = main.body.versions.reduce((a: { version_number: number }, b: { version_number: number }) =>
      b.version_number > a.version_number ? b : a,
    );
    expect(head.commit_message).toContain("Merge 'lane'");
    expect(head.tags).toContain('latest');
    await http().delete(`/api/workflows/${wf}`).expect(200);
  });

  it('env protection: production and uat are locked; prod is reserved and maps to production', async () => {
    const envs = await http().get('/api/environments').expect(200);
    const list = envs.body.environments as Array<{ id: string; name: string; is_prod: boolean }>;
    const production = list.find((e) => e.is_prod)!;
    const uat = list.find((e) => e.name === 'uat')!;
    expect(production.name).toBe('production');
    await http().patch(`/api/environments/${production.id}`).send({ name: 'live' }).expect(409);
    await http().delete(`/api/environments/${production.id}`).expect(409);
    await http().patch(`/api/environments/${uat.id}`).send({ name: 'acceptance' }).expect(409);
    await http().delete(`/api/environments/${uat.id}`).expect(409);
    await http().post('/api/environments').send({ name: 'prod' }).expect(400); // reserved
  });

  it('invariant 7: only creating an environment makes one — a promote by a name the workspace lacks, the reserved default included, is refused 404 and makes none', async () => {
    const wf = await seedDoc(webhookIr('inv7', 'inv7 promote'));
    const v1 = await versionId(wf, 1);
    const environmentRows = async (): Promise<unknown[]> =>
      (await db.query(`SELECT id, name FROM environments ORDER BY id`)).rows;
    const before = await environmentRows();

    for (const name of ['default', 'ghost-7']) {
      const refused = await http()
        .post(`/api/workflows/${wf}/promote`)
        .send({ environment: name, version_id: v1 })
        .expect(404);
      expect(refused.body).toEqual({
        detail:
          name === 'default'
            ? "'default' is reserved — it names the connection pool"
            : `This workspace has no environment named '${name}' — create it under Integrations → Environments first`,
        code: 'environment_not_found',
      });
    }
    const reserved = await http().post('/api/environments').send({ name: 'default' }).expect(400);
    expect(reserved.body.detail).toBe("'default' is reserved — it names the connection pool");

    expect(await environmentRows()).toEqual(before);
    await http().delete(`/api/workflows/${wf}`).expect(200);
  });

  it('invariant 35: a version comes onto an environment only where every variable it reads is set — promote, publish and restore refuse it alike and move no pointer, a new workflow is saved as a draft — and one a live version reads there is neither cleared nor deleted', async () => {
    const environments = (await http().get('/api/environments').expect(200)).body.environments as Array<{
      id: string;
      name: string;
    }>;
    const env = Object.fromEntries(environments.map(({ id, name }) => [name, id]));
    const values = (production: string | null, staging?: string | null) => ({
      values: {
        [env.production!]: production,
        ...(staging === undefined ? {} : { [env.staging!]: staging }),
      },
    });
    const change = (body: object) => http().patch('/api/variables/inv35').send(body);
    const variable = { name: 'inv35', type: 'text', default_value: 'default' };
    await http().post('/api/variables').send(variable).expect(201);

    const reads = ir(['{{$vars.inv35}}'], 'inv35');
    const unset = (where: string): string =>
      `${where} has no value for the variable "inv35", which "Announce" uses`;
    const made = await http().post('/api/deploy').send({ workflow_json: reads }).expect(201);
    expect(made.body).toMatchObject({
      is_live: false,
      activated: false,
      warnings: [
        { code: 'variables_not_set', message: `Saved as a draft, not live: ${unset('production')}` },
      ],
    });
    const wf = made.body.workflow_id as string;
    const v1 = await versionId(wf, 1);

    const promote = (environment: string) =>
      http().post(`/api/workflows/${wf}/promote`).send({ environment, version_id: v1 });
    const publish = () => http().post(`/api/workflows/${wf}/publish`).send({ version_number: 1 });
    const restore = () => http().post(`/api/workflows/${wf}/restore`).send({ version_number: 1 });
    const live = async (): Promise<Record<string, string>> => {
      const pointers = await db.query<{ environment: string; version_id: string }>(
        `SELECT environment, version_id FROM workflow_env_pointers WHERE workflow_id = $1`,
        [wf],
      );
      return Object.fromEntries(pointers.rows.map((row) => [row.environment, row.version_id]));
    };
    const refused = (where: string) => ({
      detail: unset(where),
      code: 'variables_not_set',
      variables: ['inv35'],
    });
    expect((await promote('staging').expect(409)).body).toEqual(refused('staging'));
    for (const door of [() => promote('production'), publish, restore]) {
      expect((await door().expect(409)).body).toEqual(refused('production'));
    }
    expect(await live()).toEqual({});

    // An empty text is a value; "not set" is none, and one environment's says nothing about another's.
    await change(values('')).expect(200);
    await publish().expect(201);
    await promote('staging').expect(409);
    await change(values('', 'here')).expect(200);
    await promote('staging').expect(201);
    expect(await live()).toEqual({ production: v1, staging: v1 });

    const inUse = (...environments: string[]) => ({
      detail: `The variable "inv35" is in use: ${environments.map((name) => `"inv35" in ${name}`).join(', ')}. First make a version live there that doesn't use it`,
      code: 'variable_in_use',
      used_by: environments.map((environment) => ({
        workflow_id: wf,
        workflow_name: 'inv35',
        environment,
      })),
    });
    const remove = () => http().delete('/api/variables/inv35');
    expect((await change(values(null)).expect(409)).body).toEqual(inUse('production'));
    expect((await change(values('kept?', null)).expect(409)).body).toEqual(inUse('staging'));
    expect((await remove().expect(409)).body).toEqual(inUse('production', 'staging'));
    const held = await http().get('/api/variables').expect(200);
    expect(held.body.variables.find((v: { name: string }) => v.name === 'inv35')).toEqual({
      ...variable,
      ...values('', 'here'),
    });

    // Another value, and Default's, which nothing live reads, change as ever; and so does all of it once no live version reads it.
    await change({ ...values('other'), default_value: null }).expect(200);
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: ir(['no variable'], 'inv35'), branch: 'main' })
      .expect(201);
    expect((await change(values(null)).expect(409)).body).toEqual(inUse('production'));
    await http().post(`/api/workflows/${wf}/publish`).send({}).expect(201);
    await change(values(null)).expect(200);
    expect((await restore().expect(409)).body).toEqual(refused('production'));
    expect((await remove().expect(409)).body).toEqual(inUse('staging'));
    await http().delete(`/api/workflows/${wf}/pointers/${env.staging!}`).expect(200);
    await remove().expect(200);
    expect((await restore().expect(409)).body).toMatchObject({
      detail: 'this workspace has no variable "inv35", which "Announce" uses',
    });
    await http().delete(`/api/workflows/${wf}`).expect(200);
  });

  it('main-only promotion: prod/uat refuse branch versions; staging accepts them', async () => {
    const wf = await seed('inv main-only');
    await http().post(`/api/workflows/${wf}/branches`).send({ name: 'lane' }).expect(201);
    const laneCommit = await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: ir(['lane']), branch: 'lane' })
      .expect(201);
    const laneVersionId = laneCommit.body.id as string;
    await http()
      .post(`/api/workflows/${wf}/promote`)
      .send({ environment: 'production', version_id: laneVersionId })
      .expect(400);
    await http()
      .post(`/api/workflows/${wf}/promote`)
      .send({ environment: 'uat', version_id: laneVersionId })
      .expect(400);
    await http()
      .post(`/api/workflows/${wf}/promote`)
      .send({ environment: 'staging', version_id: laneVersionId })
      .expect(201);
    await http().delete(`/api/workflows/${wf}`).expect(200);
  });

  // ─── — triggers in the canvas (invariant #9 amendment + new invariant #11) ───

  it('invariant 9: per-(workflow,env) webhook fires the pinned version, resolved from the version-doc trigger node', async () => {
    // v1 has a native webhook trigger node (the SOURCE) + an announce step that echoes the version.
    const wf = await seedDoc(webhookIr('v1', 'inv9 canvas'));
    const v1 = await versionId(wf, 1);
    await http()
      .post(`/api/workflows/${wf}/promote`)
      .send({ environment: 'staging', version_id: v1 })
      .expect(201);
    // Commit v2 — the head advances, but staging stays pinned to v1 (Save ≠ Live).
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: webhookIr('v2'), branch: 'main' })
      .expect(201);

    // A hit on /api/hooks/<wf>/staging resolves the env pointer → pinned v1 → its trigger node → runs ONLY v1.
    const fired = await http().post(`/api/hooks/${wf}/staging`).send({}).expect(202);
    const run = await awaitRun(fired.body.run_id as string);
    // Attribution is recorded at dispatch, so this holds independently of the downstream step's success.
    expect(run.environment).toBe('staging');
    expect(run.workflow_version_id).toBe(v1); // fired ONLY the env's pinned version, from its trigger node
    await http().delete(`/api/workflows/${wf}`).expect(200);
  }, 30_000);

  it('invariant 11: a commit changes no activation', async () => {
    const wf = await seedDoc(scheduleIr('v1', { interval_minutes: 60 }, 'inv11 no-touch'));
    const v1 = await versionId(wf, 1);
    await http()
      .post(`/api/workflows/${wf}/promote`)
      .send({ environment: 'staging', version_id: v1 })
      .expect(201);
    await reconciler.reconcile(wf); // materialize the derived activation (pinned v1, seeded cursor)
    const before = await activationRow(wf, 'staging');
    expect(before.version_id).toBe(v1);
    const cursor0 = await scheduleCursor(before.id);
    expect(cursor0).toBeTruthy();

    // A commit advances the head but moves no pointer — so it must change no activation.
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: scheduleIr('v2', { interval_minutes: 60 }), branch: 'main' })
      .expect(201);
    await reconciler.reconcile(wf); // reconciling after a bare commit is a no-op (pointer still v1)

    const after = await activationRow(wf, 'staging');
    expect(after.id).toBe(before.id);
    expect(after.version_id).toBe(v1); // still pinned to v1 — the commit touched nothing
    expect(await scheduleCursor(after.id)).toBe(cursor0); // cursor untouched
    await http().delete(`/api/workflows/${wf}`).expect(200);
  }, 30_000);

  it('invariant 11: promote keeps an unchanged trigger cursor, resets a changed one', async () => {
    const wf = await seedDoc(scheduleIr('v1', { interval_minutes: 60 }, 'inv11 cursor'));
    await http()
      .post(`/api/workflows/${wf}/promote`)
      .send({ environment: 'staging', version_id: await versionId(wf, 1) })
      .expect(201);
    await reconciler.reconcile(wf);
    const activation = await activationRow(wf, 'staging');
    const cursor0 = await scheduleCursor(activation.id);
    expect(cursor0).toBeTruthy();

    // v2 changes ONLY the downstream step; the schedule node is byte-identical → KEEP the cursor.
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: scheduleIr('v2', { interval_minutes: 60 }), branch: 'main' })
      .expect(201);
    await http()
      .post(`/api/workflows/${wf}/promote`)
      .send({ environment: 'staging', version_id: await versionId(wf, 2) })
      .expect(201);
    await reconciler.reconcile(wf);
    expect(await scheduleCursor(activation.id)).toBe(cursor0); // KEEP — computeDiff shows the node unchanged

    // v3 changes the SCHEDULE node's own props → RESET the cursor from now.
    await http()
      .post(`/api/workflows/${wf}/commit`)
      .send({ workflow_ir: scheduleIr('v3', { interval_minutes: 30 }), branch: 'main' })
      .expect(201);
    await http()
      .post(`/api/workflows/${wf}/promote`)
      .send({ environment: 'staging', version_id: await versionId(wf, 3) })
      .expect(201);
    await reconciler.reconcile(wf);
    const cursor2 = await scheduleCursor(activation.id);
    expect(cursor2).not.toBe(cursor0); // RESET — the trigger node's config changed across the promote
    await http().delete(`/api/workflows/${wf}`).expect(200);
  }, 30_000);

  it("invariant 11: a replaced key registers a webhook again and leaves any other trigger where it was, and only another account's starts that one anew", async () => {
    const envs = await http().get('/api/environments').expect(200);
    const staging = (envs.body.environments as Array<{ id: string; name: string }>).find(
      (e) => e.name === 'staging',
    )!;
    const live = async (app: string, trigger: string, parameters: Record<string, unknown>) => {
      const { body } = await http()
        .post('/api/connections')
        .send({ provider: app, credential: { value: 'nina-1' } })
        .expect(201);
      const connection = body.id as string;
      await http().post(`/api/connections/${connection}/test`).expect(200);
      await http()
        .put(`/api/environments/${staging.id}/slots/${app}`)
        .send({ connection_id: connection })
        .expect(200);
      const wf = await seedDoc(
        triggerIr({ node_type: trigger, parameters, metadata: { trigger: true } }, 'v1', `inv11 key ${app}`),
      );
      await http()
        .post(`/api/workflows/${wf}/promote`)
        .send({ environment: 'staging', version_id: await versionId(wf, 1) })
        .expect(201);
      await reconciler.reconcile(wf);
      return { wf, connection, activation: (await activationRow(wf, 'staging')).id };
    };
    // All a trigger keeps, which a set-up anew empties first.
    const kept = async (activation: string): Promise<unknown> =>
      (
        await db.query(
          `SELECT key, value FROM runtime_activation_store WHERE activation_id = $1 ORDER BY key`,
          [activation],
        )
      ).rows;
    const replace = (connection: string, key: string, confirmed?: string) =>
      http()
        .post(`/api/connections/${connection}/key`)
        .send({ credential: { value: key }, confirmed });

    const hook = await live('github', 'github.new_push', { owner: 'e2e', repo: 'inv11' });
    const table = await live('airtable', 'airtable.new_record', { baseId: 'app1', tableId: 't' });
    const [hookBefore, tableBefore] = [await kept(hook.activation), await kept(table.activation)];
    expect(tableBefore).not.toEqual([]);
    HOOK_CALLS.length = 0;

    // The same account: the webhook is another key's to make, the table's trigger is nobody else's.
    await replace(hook.connection, 'nina-2').expect(200);
    await replace(table.connection, 'nina-2').expect(200);
    for (const { wf } of [hook, table]) await reconciler.reconcile(wf);
    expect(HOOK_CALLS).toEqual(['DELETE nina-2', 'POST nina-2']);
    expect(await kept(hook.activation)).not.toEqual(hookBefore);
    expect(await kept(table.activation)).toEqual(tableBefore);

    // Another account, which a person has to agree to: both start anew, each once.
    HOOK_CALLS.length = 0;
    for (const { connection } of [hook, table]) {
      await replace(connection, 'omar-1').expect(409);
      await replace(connection, 'omar-1', 'CONFIRM_ACCOUNT:omar').expect(200);
    }
    for (const { wf } of [hook, table]) await reconciler.reconcile(wf);
    const tableAnew = await kept(table.activation);
    expect(tableAnew).not.toEqual(tableBefore);
    for (const { wf } of [hook, table]) await reconciler.reconcile(wf);
    expect(HOOK_CALLS).toEqual(['DELETE omar-1', 'POST omar-1']);
    expect(await kept(table.activation)).toEqual(tableAnew);
    for (const { wf } of [hook, table]) await http().delete(`/api/workflows/${wf}`).expect(200);
  }, 30_000);

  it('invariant 11: a reconcile never resolves while an earlier one for the same workflow is still applying', async () => {
    const wf = await seedDoc(scheduleIr('v1', { interval_minutes: 60 }, 'inv11 overlap'));
    const v1 = await versionId(wf, 1);

    type Materialize = (...args: unknown[]) => Promise<void>;
    const target = reconciler as unknown as { materialize: Materialize };
    const real = target.materialize.bind(reconciler);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const applying = new Promise<void>((resolve) => (entered = resolve));
    const spy = jest.spyOn(target, 'materialize').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return real(...args);
    });

    try {
      await http()
        .post(`/api/workflows/${wf}/promote`)
        .send({ environment: 'staging', version_id: v1 })
        .expect(201);
      await applying; // the promote's own reconcile has saved the row and not yet seeded the cursor

      let settled = false;
      const second = reconciler.reconcile(wf).then(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(settled).toBe(false);

      release();
      await second;
      const staging = await activationRow(wf, 'staging');
      expect(await scheduleCursor(staging.id)).toBeTruthy();
    } finally {
      release();
      spy.mockRestore();
    }
    await http().delete(`/api/workflows/${wf}`).expect(200);
  }, 30_000);

  it('invariant 12: error output routes the error lane, never both, as a distinct edge', async () => {
    const concat = (id: string, texts: string[]) => ({
      id,
      name: id,
      node_type: 'text.concat',
      type_version: 1,
      parameters: { texts, separator: '' },
      position: { x: 0, y: 0 },
      metadata: {},
    });
    const boom = {
      id: 'boom',
      name: 'boom',
      node_type: 'fault.throw', // throws when executed
      type_version: 1,
      parameters: {},
      position: { x: 0, y: 0 },
      metadata: {},
    };
    const edge = (id: string, from: string, to: string, port_type: string) => ({
      id,
      source_node_id: from,
      source_port: 0,
      target_node_id: to,
      target_port: 0,
      port_type,
    });
    const doc = {
      version: '1',
      name: 'err',
      description: '',
      nodes: [boom, concat('after', ['MAIN']), concat('handler', ['handled'])],
      edges: [edge('e-main', 'boom', 'after', 'main'), edge('e-err', 'boom', 'handler', 'error')],
      settings: { execution_order: 'v1', extra: {} },
      metadata: {},
    };

    // (a) The compiler makes the error output a port of boom, which its handler waits for as any step waits for another.
    const plan = compileForRun(doc);
    const guardsOf = (id: string) => plan.nodes.find((n) => n.id === id)?.guards;
    expect(guardsOf('handler')).toEqual([{ source: 'boom#error', port: 0 }]);
    expect(guardsOf('after')).toEqual([{ source: 'boom', port: 0 }]);

    // (b) The error output is taken IFF boom throws, in place of the normal one — never both — and ends nothing else.
    const run = (ir: WorkflowIR, throws = true) =>
      new DagInterpreter({
        key: 'mock',
        runAction: (input) =>
          input.actionId === 'fault.throw' && throws
            ? Promise.reject(new Error('kaboom'))
            : Promise.resolve({ output: 'ran' }),
        enableTrigger: () => Promise.resolve(),
        pollTrigger: () => Promise.resolve({ events: [], more: false }),
        disableTrigger: () => Promise.resolve(),
      }).run(compileForRun(ir), { externalUserId: 'u' });
    const beside = {
      ...doc,
      nodes: [...doc.nodes, concat('beside', ['x']), concat('later', ['x']), concat('joined', ['x'])],
      edges: [
        ...doc.edges,
        edge('e-later', 'beside', 'later', 'main'),
        edge('e-in', 'boom', 'joined', 'main'),
        edge('e-back', 'handler', 'joined', 'main'),
      ],
    };
    const ran = async (ir: WorkflowIR, throws?: boolean) =>
      Object.entries((await run(ir, throws)).outputs)
        .filter(([, output]) => output === 'ran')
        .map(([id]) => id)
        .sort();
    expect(await ran(doc)).toEqual(['handler']);
    expect(await ran(doc, false)).toEqual(['after', 'boom']);
    expect(await ran(beside)).toEqual(['beside', 'handler', 'joined', 'later']);
    expect(await ran(beside, false)).toEqual(['after', 'beside', 'boom', 'joined', 'later']);

    // A version whose error outputs can't be paths, as one leads back to its step, keeps the rule before this one: the lane ends the run.
    const back = {
      ...doc,
      nodes: [concat('first', ['x']), ...doc.nodes],
      edges: [
        ...doc.edges,
        edge('e-first', 'first', 'boom', 'main'),
        edge('e-back', 'handler', 'boom', 'main'),
      ],
    };
    const lane = compileForRun(back).nodes.find((n) => n.id === 'boom');
    expect(lane?.kind === 'action' ? lane.onErrorBranch?.nodes.map((n) => n.id) : null).toEqual(['handler']);
    expect(await ran(back)).toEqual(['first', 'handler']);

    // (c) The edge key includes `port_type` (invariant #4), so main→error is a remove + add.
    const mainOnly = { ...doc, edges: [edge('e', 'boom', 'handler', 'main')] };
    const errOnly = { ...doc, edges: [edge('e', 'boom', 'handler', 'error')] };
    const ops = computeDiff(mainOnly, errOnly).entries.map((x) => x.operation);
    expect(ops).toContain('remove_edge');
    expect(ops).toContain('add_edge');
  });

  it("invariant 17: {{$account}} is the account the step RUNS AS — the environment slot's, not the author's — and an unknown one fails closed", async () => {
    const me = await http().get('/api/auth/me').expect(200);
    const userId = me.body.user.id as string;
    const connections = app.get(ConnectionsService);
    const gmail = (token: string) =>
      connections.createOAuth2(userId, 'gmail', { access_token: token, token_type: 'Bearer', raw: {} });
    const authored = await gmail('tok-authored');
    const slotted = await gmail('tok-staging');
    const unnamed = await gmail('tok-revoked');
    // Asked the moment the connection became usable.
    expect(authored.account).toMatchObject({ subject: 'user', email: 'author@e2e.local' });

    const doc = (connectionId: string, name: string): Record<string, unknown> => {
      const base = triggerIr({ node_type: 'orchestr:webhook' }, '', name);
      return {
        ...base,
        nodes: [
          base.nodes[0],
          {
            id: 'mail',
            name: 'Find mail to me',
            node_type: 'gmail.list_messages',
            type_version: 1,
            parameters: { connectionId, query: 'to:{{$account.email}}' },
            position: { x: 300, y: 0 },
            metadata: {},
          },
        ],
        edges: [{ ...base.edges[0], target_node_id: 'mail' }],
      };
    };

    // A Default run is the author's own account.
    gmailSearches.length = 0;
    await http()
      .post('/api/runs/from-ir')
      .send({ workflow_ir: doc(authored.id, 'inv17 default') })
      .expect(201);
    expect(gmailSearches).toEqual(['to:author@e2e.local']);

    // An environment run is its slot's account, even though the step names the author's connection.
    const wf = await seedDoc(doc(authored.id, 'inv17 staging'));
    const envs = await http().get('/api/environments').expect(200);
    const staging = (envs.body.environments as Array<{ id: string; name: string }>).find(
      (e) => e.name === 'staging',
    )!;
    await http()
      .put(`/api/environments/${staging.id}/slots/gmail`)
      .send({ connection_id: slotted.id })
      .expect(200);
    await http()
      .post(`/api/workflows/${wf}/promote`)
      .send({ environment: 'staging', version_id: await versionId(wf, 1) })
      .expect(201);
    gmailSearches.length = 0;
    const fired = await http().post(`/api/hooks/${wf}/staging`).send({}).expect(202);
    const run = await awaitRun(fired.body.run_id as string);
    expect(run.status).toBe('completed');
    expect(gmailSearches).toEqual(['to:staging@e2e.local']);

    // An account the provider won't name fails the step before the action is ever called.
    gmailSearches.length = 0;
    const refused = await http()
      .post('/api/runs/from-ir')
      .send({ workflow_ir: doc(unnamed.id, 'inv17 unnamed') });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(refused.body)).toContain("couldn't ask gmail which account this step runs as");
    expect(gmailSearches).toEqual([]);

    await http().delete(`/api/environments/${staging.id}/slots/gmail`).expect(200);
    await http().delete(`/api/workflows/${wf}`).expect(200);
  }, 30_000);

  it("invariant 18: a step with no account chosen runs as the account its run decides — the environment's slot, else the runner's only one — and never a guess", async () => {
    const connections = app.get(ConnectionsService);
    const interpreter = app.get(DagInterpreter);
    const runner = '00000000-0000-4000-8000-000000000018';
    const slotOwner = '00000000-0000-4000-8000-000000000019';
    await db.query(
      `INSERT INTO users (id, email, name) VALUES ($1, 'runner@e2e.local', 'Runner'), ($2, 'slot@e2e.local', 'Slot')`,
      [runner, slotOwner],
    );
    const gmail = (owner: string, token: string) =>
      connections.createOAuth2(owner, 'gmail', { access_token: token, token_type: 'Bearer', raw: {} });
    const doc = (connectionId?: string): WorkflowIR => ({
      ...ir([''], 'inv18'),
      nodes: [
        ir([''], 'inv18').nodes[0]!,
        {
          id: 'mail',
          name: 'Find mail to me',
          node_type: 'gmail.list_messages',
          type_version: 1,
          parameters: { query: 'to:{{$account.email}}', ...(connectionId ? { connectionId } : {}) },
          position: { x: 300, y: 0 },
          metadata: {},
        },
      ],
      edges: [{ ...ir([''], 'inv18').edges[0]!, target_node_id: 'mail' }],
    });
    const run = (document: WorkflowIR, scope: Record<string, unknown> = {}) =>
      interpreter.run(compileWorkflowIrDag(document), {
        externalUserId: runner,
        initialScope: { trigger: {} },
        ...scope,
      });

    // Default, one account: the step runs as it, and {{$account}} reads it.
    const only = await gmail(runner, 'tok-runner');
    gmailSearches.length = 0;
    await run(doc());
    expect(gmailSearches).toEqual(['to:runner@e2e.local']);

    // An environment run takes the slot — chosen account or not — as the slot's owner.
    const org = '00000000-0000-4000-8000-0000000000b8';
    const [withSlot, emptyEnv] = [
      '00000000-0000-4000-8000-0000000000c8',
      '00000000-0000-4000-8000-0000000000c9',
    ];
    await db.query(`INSERT INTO organizations (id, name) VALUES ($1, 'Inv18')`, [org]);
    await db.query(
      `INSERT INTO environments (id, org_id, name, is_prod) VALUES ($1, $3, 'inv18-live', false), ($2, $3, 'inv18-empty', false)`,
      [withSlot, emptyEnv, org],
    );
    const slot = await gmail(slotOwner, 'tok-slot');
    await db.query(
      `INSERT INTO environment_connections (environment_id, app, connection_id) VALUES ($1, 'gmail', $2)`,
      [withSlot, slot.id],
    );
    for (const document of [doc(), doc(only.id)]) {
      gmailSearches.length = 0;
      await run(document, { environmentId: withSlot, environment: 'inv18-live', orgId: org });
      expect(gmailSearches).toEqual(['to:slot@e2e.local']);
    }

    // An empty slot refuses before the action, naming the environment even from its id alone.
    gmailSearches.length = 0;
    await expect(run(doc(), { environmentId: emptyEnv, orgId: org })).rejects.toThrow(
      /^inv18-empty has no Gmail account yet, so "Find mail to me" can't run there/,
    );

    // Two accounts and none chosen: refused naming the step — never a guess.
    await gmail(runner, 'tok-runner-2');
    await expect(run(doc())).rejects.toThrow(
      'Step "Find mail to me" has no Gmail account chosen and you have 2 active Gmail accounts — pick one on the step',
    );

    // A chosen account that isn't the runner's is refused — never swapped for one of theirs.
    await expect(run(doc(slot.id))).rejects.toThrow(
      `Step "Find mail to me" runs as a Gmail account that no longer exists or isn't yours`,
    );
    expect(gmailSearches).toEqual([]);

    // Whether a step needs an account is the registry's answer: one stored on a step that needs none is never asked about.
    const [trigger, mail] = doc().nodes;
    const join = {
      ...doc(),
      nodes: [
        trigger!,
        { ...mail!, node_type: 'text.concat', parameters: { texts: ['a', 'b'], connectionId: slot.id } },
      ],
    };
    expect((await run(join)).outputs.mail).toBe('ab');

    // …nor read for {{$account}}, whoever's it is: a step that runs as no account has none to read.
    for (const held of [slot.id, only.id]) {
      const reads = {
        ...join,
        nodes: [
          trigger!,
          {
            ...mail!,
            node_type: 'text.concat',
            parameters: { texts: ['to:', '{{$account.email}}'], connectionId: held },
          },
        ],
      };
      await expect(run(reads)).rejects.toThrow(
        'Step "Find mail to me" uses no account, so {{$account.email}} has no value',
      );
    }
  }, 30_000);

  it('invariant 22: a personal workspace has exactly one member, its owner — no invite reaches it, and the database refuses a second member, a change of its role, its removal and a second one', async () => {
    await http().get('/api/orgs').expect(200);
    const me = '00000000-0000-0000-0000-000000000001';
    const mine = (await db.query(`SELECT id FROM organizations WHERE personal_owner_id = $1`, [me])).rows[0]!
      .id as string;
    const refused = await http()
      .post(`/api/orgs/${mine}/invites`)
      .send({ email: 'someone@e2e.local', role: 'member' })
      .expect(400);
    expect(refused.body.detail).toBe('The personal organization has no other members');

    const other = randomUUID();
    const theirs = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'other@e2e.local', 'Other', now(), now())`,
      [other],
    );
    await insertPersonalOrgs(db, { id: theirs, userId: other, name: 'Other' });
    const join = (role: string, personal: boolean) =>
      db.query(
        `INSERT INTO org_members (id, org_id, user_id, role, is_personal, created_at) VALUES (gen_random_uuid(), $1, $2, $3, $4, now())`,
        [mine, other, role, personal],
      );
    await expect(join('member', false)).rejects.toThrow(/org_members_org_id_is_personal_fkey/);
    await expect(join('owner', true)).rejects.toThrow(/uq_org_members_personal_org/);
    await expect(
      db.query(`UPDATE org_members SET role = 'admin' WHERE org_id = $1 AND user_id = $2`, [mine, me]),
    ).rejects.toThrow(/org_members_personal_role_check/);
    await expect(
      db.query(`DELETE FROM org_members WHERE org_id = $1 AND user_id = $2`, [mine, me]),
    ).rejects.toThrow(/organizations_personal_owner_member_fkey/);
    await expect(
      db.query(`UPDATE organizations SET is_personal = false, personal_owner_id = NULL WHERE id = $1`, [
        mine,
      ]),
    ).rejects.toThrow(/org_members_org_id_is_personal_fkey/);
    await expect(insertPersonalOrgs(db, { id: randomUUID(), userId: me, name: 'Again' })).rejects.toThrow(
      /organizations_personal_owner_id_key/,
    );
    await expect(
      db.query(
        `INSERT INTO organizations (id, name, is_personal, created_at, updated_at) VALUES ($1, 'Nobody', true, now(), now())`,
        [randomUUID()],
      ),
    ).rejects.toThrow(/organizations_personal_owner_check/);

    const loner = randomUUID();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'loner@e2e.local', 'Loner', now(), now())`,
      [loner],
    );
    const committed = async (...statements: Array<[string, unknown[]]>): Promise<void> => {
      await db.query('BEGIN');
      try {
        for (const [text, values] of statements) await db.query(text, values);
        await db.query('COMMIT');
      } catch (err) {
        await db.query('ROLLBACK');
        throw err;
      }
    };
    const moved = randomUUID();
    const renumber = `UPDATE organizations SET id = $2 WHERE id = $1`;
    await expect(
      committed(
        [
          `INSERT INTO organizations (id, name, is_personal, created_at, updated_at) VALUES ($1, 'Moved', true, now(), now())`,
          [moved],
        ],
        [renumber, [moved, randomUUID()]],
      ),
    ).rejects.toThrow(/organizations_personal_owner_check/);
    const named = randomUUID();
    const renamed = randomUUID();
    await expect(
      committed(
        [
          `INSERT INTO organizations (id, name, is_personal, personal_owner_id, created_at, updated_at) VALUES ($1, 'Named', false, $2, now(), now())`,
          [named, loner],
        ],
        [renumber, [named, renamed]],
        [
          `INSERT INTO org_members (id, org_id, user_id, role, created_at) VALUES (gen_random_uuid(), $1, $2, 'owner', now())`,
          [renamed, loner],
        ],
      ),
    ).rejects.toThrow(/organizations_personal_owner_check/);

    const members = await db.query(
      `SELECT user_id, role FROM org_members WHERE org_id = ANY($1) ORDER BY user_id`,
      [[mine, theirs]],
    );
    expect(members.rows).toEqual(
      [
        { user_id: me, role: 'owner' },
        { user_id: other, role: 'owner' },
      ].sort((x, y) => (x.user_id < y.user_id ? -1 : 1)),
    );
  });

  it("invariant 26: a run stops at its workspace's step limit, decided at admission, and an admission past its running-run limit is refused 429 recording nothing", async () => {
    const org = (await http().post('/api/orgs').send({ name: 'Budgeted' }).expect(201)).body.id as string;
    PLANNED_LIMITS.set(org, { 'run.steps': 2, 'workspace.running_runs': 1 });
    const step = (id: string, parameters: Record<string, unknown>, node_type = 'text.concat') => ({
      id,
      name: id,
      node_type,
      type_version: 1,
      parameters,
      position: { x: 0, y: 0 },
      metadata: {},
    });
    const chained = (nodes: Array<ReturnType<typeof step>>) => ({
      version: '1',
      name: 'budget probe',
      description: '',
      nodes,
      edges: nodes.slice(1).map((n, i) => ({
        id: `e${i}`,
        source_node_id: nodes[i]!.id,
        source_port: 0,
        target_node_id: n.id,
        target_port: 0,
        port_type: 'main',
      })),
      settings: { execution_order: 'v1', extra: {} },
      metadata: { engine: 'orchestr' },
    });
    const inBudget = (runId: string, doc: unknown) =>
      http().post('/api/runs/from-ir').set('X-Org-Id', org).send({ run_id: runId, workflow_ir: doc });
    ASKED_LIMITS.length = 0;

    const stopped = await inBudget(
      'inv26-steps',
      chained(['a', 'b', 'c', 'd'].map((id) => step(id, { texts: [id], separator: '' }))),
    );

    expect(stopped.status).toBe(422);
    expect(stopped.body).toMatchObject({
      code: 'run_limit_reached',
      limit: 'run.steps',
      max: 2,
      failed_node_id: 'c',
    });
    const row = (
      await db.query(
        `SELECT id, status, error, steps_used, limits, org_id FROM runtime_runs WHERE run_id = 'inv26-steps'`,
      )
    ).rows[0];
    expect(row).toMatchObject({ status: 'error', error: stopped.body.detail, steps_used: 2, org_id: org });
    expect(row.limits).toMatchObject({ 'run.steps': 2 });
    const taken = await db.query(
      `SELECT node_id, status FROM runtime_run_steps WHERE run_id = $1 ORDER BY node_id`,
      [row.id],
    );
    expect(taken.rows).toEqual([
      { node_id: 'a', status: 'completed' },
      { node_id: 'b', status: 'completed' },
      { node_id: 'c', status: 'error' },
    ]);
    // Decided at admission: each number asked once, and never again while the run went on.
    expect(ASKED_LIMITS).toEqual(
      [
        'run.steps',
        'run.loop_rounds',
        'run.active_seconds',
        'workspace.running_runs',
        'workspace.unfinished_runs',
      ].map((metric) => ({ orgId: org, metric })),
    );

    // Under a minute, a Wait sleeps in place: the run stays running through it, holding the workspace's one slot.
    const holding = inBudget(
      'inv26-holding',
      chained([step('pause', { amount: 0.05, unit: 'minutes' }, 'orchestr:wait_for_duration')]),
    ).then((res) => res);
    for (let i = 0; i < 200; i++) {
      const held = await db.query(
        `SELECT 1 FROM runtime_runs WHERE run_id = 'inv26-holding' AND status = 'running'`,
      );
      if (held.rowCount === 1) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const refused = await inBudget('inv26-refused', chained([step('x', { texts: ['x'], separator: '' })]));

    expect(refused.status).toBe(429);
    expect(refused.headers['retry-after']).toBe('30');
    expect(refused.body).toMatchObject({
      code: 'workspace_run_limit',
      limit: 'workspace.running_runs',
      max: 1,
    });
    expect((await db.query(`SELECT 1 FROM runtime_runs WHERE run_id = 'inv26-refused'`)).rowCount).toBe(0);
    expect((await holding).status).toBe(201);
  }, 30_000);

  it('invariant 14: a tool edge binds a tool, distinct from a main edge, never collapses', () => {
    const node = (id: string, node_type: string, parameters: Record<string, unknown> = {}) => ({
      id,
      name: id,
      node_type,
      type_version: 1,
      parameters,
      position: { x: 0, y: 0 },
      metadata: {},
    });
    const edge = (id: string, from: string, to: string, port_type: string) => ({
      id,
      source_node_id: from,
      source_port: 0,
      target_node_id: to,
      target_port: 0,
      port_type,
    });
    const doc = {
      version: '1',
      name: 'agent',
      description: '',
      nodes: [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 5, input: '{{trigger.chatInput}}' }),
        node('search', 'slack.send_message', { channel: '#ops' }), // the bound tool
        node('reply', 'text.concat', { texts: ['{{agent.text}}'], separator: '' }),
      ],
      edges: [
        edge('e-in', 'chat', 'agent', 'main'),
        edge('e-tool', 'agent', 'search', 'tool'),
        edge('e-out', 'agent', 'reply', 'main'),
      ],
      settings: { execution_order: 'v1', extra: {} },
      metadata: { engine: 'orchestr' },
    };

    // (a) The compiler PEELS the tool edge into agent.tools[] — the bound node leaves the main flow.
    const plan = compileWorkflowIrDag(doc);
    expect(plan.nodes.map((n) => n.id)).toEqual(['agent', 'reply']);
    const agent = plan.nodes.find((n) => n.id === 'agent') as DagAgentNode;
    expect(agent.tools).toEqual([
      {
        kind: 'action',
        // Sanitized to a provider-legal identifier; actionId keeps the routing id.
        name: 'slack_send_message',
        stepName: 'search',
        actionId: 'slack.send_message',
        props: { channel: '#ops' },
      },
    ]);
    expect(agent.tools[0]!.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);

    // (b) The bound tool runs through the durable dispatch, never as a main step.
    const model = new ScriptedAgentModel([
      // The model calls the tool by its SANITIZED model-facing name; the loop resolves it back.
      { text: 'searching', toolCalls: [{ id: 'c1', name: 'slack_send_message', input: { text: 'hi' } }] },
      { text: 'done', toolCalls: [] },
    ]);
    const provider = {
      key: 'mock',
      runAction: (input: { actionId: string }) => Promise.resolve({ output: { ran: input.actionId } }),
      enableTrigger: () => Promise.resolve(),
      pollTrigger: () => Promise.resolve({ events: [], more: false }),
      disableTrigger: () => Promise.resolve(),
    };
    return new DagInterpreter(provider, undefined, undefined, undefined, model)
      .run(plan, { externalUserId: 'u', initialScope: { trigger: { chatInput: 'go' } } })
      .then((result) => {
        const out = result.outputs.agent as AgentResult;
        expect(out.text).toBe('done');
        expect(out.steps.find((s) => s.kind === 'tool')?.tool).toBe('slack_send_message');

        // (c) The edge key includes `port_type` (invariant #4/#13), so main→tool is a remove + add.
        const mainOnly = { ...doc, edges: [edge('e', 'agent', 'search', 'main')] };
        const toolOnly = { ...doc, edges: [edge('e', 'agent', 'search', 'tool')] };
        const ops = computeDiff(mainOnly, toolOnly).entries.map((x) => x.operation);
        expect(ops).toContain('remove_edge');
        expect(ops).toContain('add_edge');
      });
  });
});

/** Constitution row 24, as only an API key or an agent sees it: MOCK_AUTH, which the suite above runs under, verifies neither. */
describe('domain invariants (the constitution), through an API key', () => {
  let app: INestApplication;
  let db: Client;
  const ada = randomUUID();
  const home = randomUUID();
  const secret = 'invariant-24-agent-secret-key-for-hs256-sessions';
  const agentEnv = { LOCAL_AUTH_ENABLED: 'true', SECRET_KEY: secret, PUBLIC_BASE_URL: 'http://127.0.0.1:1' };
  let before: Record<string, string | undefined> = {};
  let team = '';
  const http = () => request(app.getHttpServer());
  const as = (key: string, r: request.Test): request.Test => r.set('Authorization', `Bearer ${key}`);

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'ada@e2e.local', 'Ada', now(), now())`,
      [ada],
    );
    await insertPersonalOrgs(db, { id: home, userId: ada, name: 'Ada' });
    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    before = Object.fromEntries(Object.keys(agentEnv).map((name) => [name, process.env[name]]));
    Object.assign(process.env, agentEnv);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    team = (await app.get(OrgManagementService).createOrg(ada, 'Team')).id;
  }, 30_000);

  afterAll(async () => {
    await db.end();
    await app.close();
    process.env.DATABASE_URL = ADMIN_URL;
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('invariant 24: an API key acts only in the one org it is issued for — never another its holder belongs to, never one it names, and the database holds no key without one', async () => {
    await expect(
      db.query(
        `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, created_at)
         VALUES (gen_random_uuid(), $1, NULL, 'unpinned', 'h', 'ork_unpinned', now())`,
        [ada],
      ),
    ).rejects.toThrow(/null value in column "org_id" of relation "api_keys" violates not-null constraint/);

    const scopes = ['workflow:read', 'workflow:write', 'workflow:deploy', 'org:manage'];
    const issued = (await app.get(ApiKeysService).issue(ada, 'issued', scopes)).key;
    expect((await db.query(`SELECT org_id FROM api_keys WHERE name = 'issued'`)).rows).toEqual([
      { org_id: home },
    ]);
    const inTeam = await insertApiKey(db, ada, team, { scopes: [...scopes, ...Object.keys(TEAM_SCOPES)] });
    const keys = [
      [issued, home, team],
      [inTeam, team, home],
    ] as const;
    const closed = async (r: request.Test): Promise<void> => {
      expect((await r.expect(403)).body.code).toBe('closed_to_team_keys');
    };
    await closed(as(inTeam, http().post('/api/deploy')).send({ workflow_json: webhookDoc('by a team key') }));
    expect((await db.query(`SELECT 1 FROM workflows WHERE name = 'by a team key'`)).rows).toEqual([]);

    const made: Record<string, string> = {};
    const signedIn = await sessionFor(db, ada, secret);
    for (const [bearer, own, named] of [
      [issued, home, {}],
      [signedIn, team, { 'X-Org-Id': team }],
    ] as const) {
      const deployed = await as(bearer, http().post('/api/deploy').set(named))
        .send({ workflow_json: webhookDoc(`made in ${own}`) })
        .expect(201);
      made[own] = deployed.body.workflow_id as string;
      expect((await db.query(`SELECT org_id, name FROM workflows WHERE id = $1`, [made[own]])).rows).toEqual([
        { org_id: own, name: `made in ${own}` },
      ]);
    }
    for (const [key, own, other] of keys) {
      await as(key, http().get(`/api/workflows/${made[own]}`)).expect(200);
      await as(key, http().get(`/api/workflows/${made[other]}`)).expect(404);
      const refused = await as(key, http().get('/api/workflows').set('X-Org-Id', other)).expect(403);
      expect(refused.body.detail).toBe(KEY_SCOPED_TO_OTHER_ORG);
    }
    const second = (await app.get(OrgManagementService).createOrg(ada, 'Second team')).id;
    const there = await as(signedIn, http().post('/api/deploy').set('X-Org-Id', second))
      .send({ workflow_json: webhookDoc('made in the second team') })
      .expect(201);
    for (const key of [issued, inTeam]) {
      await as(key, http().get(`/api/workflows/${there.body.workflow_id as string}`)).expect(404);
      const refused = await as(key, http().get('/api/workflows').set('X-Org-Id', second)).expect(403);
      expect(refused.body.detail).toBe(KEY_SCOPED_TO_OTHER_ORG);
    }
    const orgs = (await as(issued, http().get('/api/orgs')).expect(200)).body.orgs as Array<{ id: string }>;
    expect(orgs.map((o) => o.id)).toEqual([home]);
    await closed(as(inTeam, http().get('/api/orgs')));
    await closed(as(inTeam, http().patch(`/api/orgs/${home}`)).send({ name: 'Renamed' }));
    await closed(as(inTeam, http().post('/api/orgs')).send({ name: 'Another' }));
    for (const beyond of [
      as(issued, http().patch(`/api/orgs/${team}`)).send({ name: 'Renamed' }),
      as(issued, http().post('/api/orgs')).send({ name: 'Another' }),
    ]) {
      expect((await beyond.expect(403)).body.detail).toBe(KEY_SCOPED_TO_OTHER_ORG);
    }
    expect((await db.query(`SELECT 1 FROM organizations WHERE name = 'Another'`)).rows).toEqual([]);
  });

  it("invariant 24: an agent is approved for its holder's personal workspace, or the shared one of theirs its approval names, and acts only there — never in another org its holder belongs to", async () => {
    const grants = app.get(AgentGrantsService);
    const { resource } = grants.urls();
    const verifier = randomUUID().repeat(2);
    const redirectUri = 'http://127.0.0.1:9/callback';
    const asking = (): Promise<string> =>
      grants.openRequest({
        clientId: 'urn:invariant-24',
        clientName: 'Invariant agent',
        redirectUri,
        state: null,
        codeChallenge: pkceChallenge(verifier),
        resource,
      });
    const approve = async (handle: string, body: Record<string, unknown>): Promise<request.Response> =>
      as(await sessionFor(db, ada, secret), http().post(`/api/oauth/requests/${handle}/approve`)).send(body);
    const approvedFor = async (): Promise<string[]> =>
      (
        await db.query<{ org_id: string }>(
          `SELECT org_id FROM agent_grants WHERE client_id = 'urn:invariant-24' ORDER BY created_at`,
        )
      ).rows.map((row) => row.org_id);

    const strange = await approve(await asking(), { scopes: ['workflow:view'], workspace_id: randomUUID() });
    expect(strange.status).toBe(403);
    expect(await approvedFor()).toEqual([]);

    const places = [
      [{ scopes: ['workflow:read'], org_id: team }, home, team, AGENT_SCOPED_TO_OTHER_ORG],
      [{ scopes: ['workflow:view'], workspace_id: team }, team, home, TEAM_AGENT_SCOPED_TO_OTHER_ORG],
    ] as const;
    for (const [body, own, other, refusal] of places) {
      const approved = await approve(await asking(), body);
      expect(approved.status).toBe(200);
      expect((await approvedFor()).at(-1)).toBe(own);
      const code = new URL(approved.body.redirect_to as string).searchParams.get('code')!;
      const { access_token } = await grants.redeemCode('urn:invariant-24', {
        code,
        redirectUri,
        codeVerifier: verifier,
        resource,
      });
      const mcp = (orgId?: string): request.Test => {
        const call = as(access_token, http().post('/mcp'))
          .set('Accept', 'application/json, text/event-stream')
          .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
        return orgId ? call.set('X-Org-Id', orgId) : call;
      };
      await mcp().expect(200);
      await mcp(own).expect(200);
      expect((await mcp(other).expect(403)).body.detail).toBe(refusal);
    }
  });
});

/** Constitution #25, on its own boot: the instance provides one Composio account and a monthly limit of 1 per person. */
describe('invariant 25: one answer for whose Composio key a call uses, and each app action charged to its account’s owner before it is sent', () => {
  let app: INestApplication;
  let db: Client;
  let fixture: ComposioFixture;
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());

  beforeAll(async () => {
    fixture = await startComposioFixture();
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    Object.assign(process.env, {
      DATABASE_URL: e2eUrl,
      PGBOSS_ENABLED: 'false',
      MOCK_AUTH: 'true',
      COMPOSIO_BASE_URL: fixture.origin,
      INSTANCE_COMPOSIO_API_KEY: 'ik_invariant_25',
      INSTANCE_COMPOSIO_WEBHOOK_SECRET: 'whsec_invariant_25',
      INSTANCE_COMPOSIO_MONTHLY_ACTIONS_PER_PERSON: '1',
    });
    try {
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
      app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
      configureApp(app);
      await app.init();
      await listenOnLoopback(app);
    } finally {
      delete process.env.INSTANCE_COMPOSIO_API_KEY;
      delete process.env.INSTANCE_COMPOSIO_WEBHOOK_SECRET;
      delete process.env.INSTANCE_COMPOSIO_MONTHLY_ACTIONS_PER_PERSON;
    }
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
  }, 30_000);

  afterAll(async () => {
    await db.end();
    await app.close();
    await fixture.close();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.MOCK_AUTH = 'false';
    delete process.env.COMPOSIO_BASE_URL;
  });

  it('invariant 25: a key stored for a scope is never used, none can be set, and the action past the limit is refused unsent', async () => {
    const me = (await http().get('/api/auth/me').expect(200)).body.user.id as string;
    await db.query(
      `INSERT INTO platform_secrets (name, user_id, secret) VALUES ('composio_api_key', $1, $2)`,
      [me, app.get(EncryptionService).encryptToken('ak_stored_for_a_scope')],
    );
    const keys = app.get(PlatformKeysService);
    await expect(keys.composioApiKey({ kind: 'user', userId: me })).resolves.toBe('ik_invariant_25');
    await expect(keys.composioWebhookSecret({ kind: 'user', userId: me })).resolves.toBe(
      'whsec_invariant_25',
    );
    await http().put('/api/platform-keys/composio_api_key').send({ value: 'mine' }).expect(409);

    const link = await http().post('/api/connections/managed/link').send({ app: 'trello' }).expect(201);
    const connectionId = link.body.connection_id as string;
    await http().get(`/api/connections/${connectionId}/status`).expect(200, { status: 'active' });
    const step = (name: string) =>
      http()
        .post('/api/runs')
        .send({
          plan: {
            id: `inv24-${name}`,
            nodes: [
              {
                kind: 'action',
                id: 'step',
                actionId: 'trello.add_boards',
                props: { name },
                auth: { connectionId },
              },
            ],
          },
        });
    await step('first').expect(201);
    const refused = await step('second').expect(429);
    expect(refused.body).toMatchObject({ code: 'composio_monthly_limit', limit: 1 });

    const slug = composioToolFor('trello.add_boards')!.slug;
    expect(new Set(fixture.arrivals.map((a) => a.key))).toEqual(new Set(['ik_invariant_25']));
    expect(fixture.executions().map((x) => [x.call, x.body.user_id])).toEqual([
      [`POST /api/v3/tools/execute/${slug}`, me],
    ]);
    const used = await db.query<{ actions: number }>(
      `SELECT actions FROM composio_usage WHERE user_id = $1 AND month = ${utcMonthOf('now()')}`,
      [me],
    );
    expect(used.rows).toEqual([{ actions: 1 }]);
  });
});

describe('invariants 27 and 28: run history ends with its age, and a step returns at most what one step may (DBOS on)', () => {
  let limits: LimitsApp;
  let dbos: Client;
  const http = () => request(limits.app.getHttpServer());
  const scoped = (runId: string): string => `${MOCK_USER_ID}:${runId}`;
  const say = (id: string) => irNode(id, 'text.concat', { texts: [id], separator: '' });
  const named = (marker: string) => ({
    ...ir([irNode('trigger', 'orchestr:trigger', {}), say('say')], [edgeOn('trigger', 'say')]),
    name: marker,
  });
  const rowOf = async (runId: string): Promise<string | undefined> =>
    (
      await limits.db.query<{ status: string }>(`SELECT status FROM runtime_runs WHERE id = $1`, [
        scoped(runId),
      ])
    ).rows[0]?.status;
  const workflowOf = async (runId: string): Promise<string | null> =>
    (
      await dbos.query<{ status: string }>(
        `SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1`,
        [scoped(runId)],
      )
    ).rows[0]?.status ?? null;
  const age = (runIds: string[]) =>
    limits.db.query(
      `UPDATE runtime_runs SET finished_at = COALESCE(finished_at, now()) - interval '2 hours' WHERE id = ANY($1)`,
      [runIds.map(scoped)],
    );

  beforeAll(async () => {
    limits = await bootLimitsApp({ RUN_HISTORY_MAX_AGE_HOURS: '1', STEP_OUTPUT_MAX_BYTES: '65536' });
    const system = new URL(limits.url);
    system.pathname = `${system.pathname}_dbos`;
    dbos = new Client({ connectionString: system.toString() });
    await dbos.connect();
    await limits.app.get(RunRetentionService).booted();
  }, 60_000);

  afterAll(async () => {
    await dbos.end();
    await limits.close();
  }, 60_000);

  it("invariant 27: retention deletes a finished run past its age with its DBOS workflow, never an unfinished run, one DBOS still runs, or the rows of the editor's sample", async () => {
    const wf = (
      await http()
        .post('/api/deploy')
        .send({ workflow_json: named('inv27') })
        .expect(201)
    ).body.workflow_id as string;
    const run = (runId: string, body: Record<string, unknown> = {}) =>
      http()
        .post('/api/runs/from-ir')
        .send({ run_id: runId, workflow_ir: named('inv27'), ...body })
        .expect(201);
    const parked = (runId: string) =>
      http()
        .post('/api/runs/async')
        .send({
          run_id: runId,
          workflow_ir: ir(
            [irNode('approval', 'orchestr:wait_for_event', { topic: runId, timeout_ms: 600_000 })],
            [],
          ),
        })
        .expect(201);
    await run('inv27-old');
    await run('inv27-sample', { workflow_id: wf });
    await parked('inv27-waiting');
    await parked('inv27-held');
    for (const id of ['inv27-waiting', 'inv27-held']) {
      await until(async () => (await rowOf(id)) === 'waiting', `${id} parked`);
    }
    await limits.db.query(`UPDATE runtime_runs SET status = 'error' WHERE id = $1`, [scoped('inv27-held')]);
    await age(['inv27-old', 'inv27-sample', 'inv27-waiting', 'inv27-held']);

    const pass = await limits.app.get(RunRetentionService).prune(new AbortController().signal);

    expect(pass).toMatchObject({ deleted: 1, forgotten: 1, heldByDbos: 1 });
    expect([await rowOf('inv27-old'), await workflowOf('inv27-old')]).toEqual([undefined, null]);
    expect([await rowOf('inv27-sample'), await workflowOf('inv27-sample')]).toEqual(['completed', null]);
    expect([await rowOf('inv27-waiting'), await workflowOf('inv27-waiting')]).toEqual(['waiting', 'PENDING']);
    expect([await rowOf('inv27-held'), await workflowOf('inv27-held')]).toEqual(['error', 'PENDING']);
    await http()
      .post('/api/runs/inv27-waiting/events')
      .send({ topic: 'inv27-waiting', payload: {} })
      .expect(200);
    await limits.db.query(`UPDATE runtime_runs SET status = 'waiting' WHERE id = $1`, [scoped('inv27-held')]);
    await http().post('/api/runs/inv27-held/events').send({ topic: 'inv27-held', payload: {} }).expect(200);
    for (const id of ['inv27-waiting', 'inv27-held']) {
      await until(async () => (await workflowOf(id)) === 'SUCCESS', `${id} answered`);
    }
  }, 60_000);

  it('invariant 28: a step over STEP_OUTPUT_MAX_BYTES fails as a catchable step error and DBOS holds the refusal, not the payload', async () => {
    const res = await http()
      .post('/api/runs/from-ir')
      .send({
        run_id: 'inv28',
        workflow_ir: ir(
          [
            irNode('big', 'orchestr:code', { language: 'js', code: "return 'x'.repeat(100000);" }),
            say('caught'),
          ],
          [edgeOn('big', 'caught', 0, 'error')],
        ),
      });

    expect(res.status).toBe(201);
    const steps = await limits.db.query<{ node_id: string; status: string; error: string | null }>(
      `SELECT node_id, status, error FROM runtime_run_steps WHERE run_id = $1 ORDER BY node_id`,
      [scoped('inv28')],
    );
    expect(steps.rows).toEqual([
      {
        node_id: 'big',
        status: 'error',
        error: expect.stringContaining('Step returned too much data: more than 64 KB'),
      },
      { node_id: 'caught', status: 'completed', error: null },
    ]);
    const op = await dbos.query<{ output: string | null; error: string | null }>(
      `SELECT output, error FROM dbos.operation_outputs WHERE workflow_uuid = $1 AND function_name LIKE 'step|%:big'`,
      [scoped('inv28')],
    );
    expect(op.rows).toHaveLength(1);
    expect(op.rows[0]!.output).toBeNull();
    expect(op.rows[0]!.error).toContain('step_output_too_large');
    expect(op.rows[0]!.error!.length).toBeLessThan(8_000);
  }, 60_000);
});

describe('invariant 20: an invite on an instance that sends no mail vouches for an address and never confirms it', () => {
  const google = new GoogleFake();
  const password = 'a-long-enough-passphrase';
  let app: INestApplication;
  let db: Client;
  let restoreEnv: () => void;

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    await google.start();
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    app = await bootSsoApp(e2eUrl, {
      LOCAL_AUTH_ENABLED: 'true',
      AUTH_GOOGLE_CLIENT_ID: google.clientId,
      AUTH_GOOGLE_CLIENT_SECRET: google.clientSecret,
      AUTH_GOOGLE_ISSUER: google.issuer,
    });
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    await google.stop();
    restoreEnv();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('invariant 20: an invite on an instance that sends no mail vouches for an address and never confirms it — the account opens and signs in, a provider proving the address makes its own account beside it, and while that account holds the address, password sign-in there does not reach the vouched one and the vouched one accepts no invite to it', async () => {
    const http = () => request(app.getHttpServer());
    const owner = await http()
      .post('/api/auth/local/register')
      .send({ email: 'owner@e2e.local', password })
      .expect(201);
    const inviteTo = async (by: string, email: string): Promise<string> => {
      const org = await http()
        .post('/api/orgs')
        .set('Authorization', `Bearer ${by}`)
        .send({ name: `For ${email}` })
        .expect(201);
      return (
        await http()
          .post(`/api/orgs/${org.body.id as string}/invites`)
          .set('Authorization', `Bearer ${by}`)
          .send({ email, role: 'member' })
          .expect(201)
      ).body.token as string;
    };
    const signIn = (secret: string) =>
      http().post('/api/auth/local/login').send({ email: 'ceo@e2e.local', password: secret });

    const squat = await http()
      .post('/api/auth/local/register')
      .send({
        email: 'ceo@e2e.local',
        password,
        invite_token: await inviteTo(owner.body.token as string, 'ceo@e2e.local'),
      })
      .expect(201);
    const squatter = squat.body.user.id as string;
    const standing = async () =>
      (
        await db.query(
          `SELECT id, email_verified, email_vouched FROM users WHERE lower(email) = 'ceo@e2e.local' ORDER BY created_at`,
        )
      ).rows as unknown[];
    expect(await standing()).toEqual([{ id: squatter, email_verified: false, email_vouched: true }]);
    expect((await signIn(password).expect(200)).body.user.id).toBe(squatter);

    google.add('ceo', { email: 'ceo@e2e.local' });
    const { binding, bindingHash } = newBinding();
    const started = await http()
      .post('/api/auth/google/start')
      .send({
        binding_hash: bindingHash,
        invite_token: await inviteTo(owner.body.token as string, 'ceo@e2e.local'),
      })
      .expect(200);
    const back = await google.authorize(started.body.authorize_url as string, 'ceo');
    const proven = await http()
      .post('/api/auth/google/complete')
      .send({ code: back.get('code'), state: back.get('state'), binding, iss: back.get('iss') });
    expect({ status: proven.status, joined: typeof proven.body.joined_org_id }).toEqual({
      status: 200,
      joined: 'string',
    });
    expect(proven.body.user.id).not.toBe(squatter);
    expect(await standing()).toEqual([
      { id: squatter, email_verified: false, email_vouched: true },
      { id: proven.body.user.id, email_verified: true, email_vouched: false },
    ]);

    expect((await signIn(password).expect(401)).body.code).toBe('invalid_credentials');
    const refused = await http()
      .post(`/api/orgs/invites/${await inviteTo(owner.body.token as string, 'ceo@e2e.local')}/accept`)
      .set('Authorization', `Bearer ${squat.body.token as string}`);
    expect({ status: refused.status, code: refused.body.code }).toEqual({
      status: 403,
      code: 'invite_needs_confirmed_email',
    });
  });
});

describe('invariant 29: an account is deleted by turning it into a tombstone', () => {
  const secret = 'invariants-tombstone-e2e-secret-key-for-hs256';
  let app: INestApplication;
  let db: Client;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = secret;
    process.env.THROTTLE_LIMIT = '10000';
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    app = await bootDeletionApp([]);
  }, 30_000);

  afterAll(async () => {
    await db.end();
    await app.close();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('invariant 29: refused everywhere from its mark, it ends holding no name, email, credential or own row', async () => {
    await insertAccount(db, 'stays', secret);
    const gone = await insertAccount(db, 'tombstone', secret);
    const key = await insertApiKey(db, gone.id, gone.personalOrg);

    await http()
      .post('/api/account/deletion')
      .set('Authorization', `Bearer ${gone.session}`)
      .send({ confirm_email: gone.email })
      .expect(202);
    await http().get('/api/auth/me').set('Authorization', `Bearer ${gone.session}`).expect(401);
    await http().get('/api/auth/me').set('Authorization', `Bearer ${key}`).expect(401);
    await http()
      .post('/api/auth/local/login')
      .send({ email: gone.email, password: gone.password })
      .expect(401);

    await expect(app.get(AccountDeletionService).finish(gone.id)).resolves.toBe(true);
    const { rows } = await db.query(
      `SELECT name, email, hashed_password, email_verified, deleted_at IS NOT NULL AS deleted FROM users WHERE id = $1`,
      [gone.id],
    );
    expect(rows).toEqual([
      {
        name: 'Deleted user',
        email: `deleted-${gone.id}@deleted.invalid`,
        hashed_password: null,
        email_verified: false,
        deleted: true,
      },
    ]);
    expect(await deletionFinished(sqlOverClient(db), gone.id)).toBe(true);
  });
});

describe('invariant 30: every sign-in is a session the service can end', () => {
  const secret = 'invariants-sessions-e2e-secret-key-for-hs256';
  let app: INestApplication;
  let db: Client;
  let agent: AgentProcess;

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = secret;
    process.env.THROTTLE_LIMIT = '10000';
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    app = await bootDeletionApp([]);
    agent = await AgentProcess.start({ SECRET_KEY: secret, WORKFLOW_SERVICE_URL: await app.getUrl() });
  }, 60_000);

  afterAll(async () => {
    await agent.stop();
    await db.end();
    await app.close();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('invariant 30: a revoked session is refused at the service and at the composer on its next request', async () => {
    const person = await insertAccount(db, 'sessions', secret);
    await app
      .get(PlatformKeysService)
      .set({ kind: 'user', userId: person.id }, 'anthropic_api_key', 'sk-test');
    const signIn = async (): Promise<{ token: string; cookie: string }> => {
      const res = await request(app.getHttpServer())
        .post('/api/auth/local/login')
        .send({ email: person.email, password: person.password })
        .expect(200);
      const cookie = ([res.headers['set-cookie']].flat() as string[]).find((c) =>
        c.startsWith('sarati_refresh='),
      );
      return { token: res.body.token as string, cookie: cookie!.split(';')[0]! };
    };
    const me = (token: string) =>
      request(app.getHttpServer()).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    const composer = (token: string): Promise<number> =>
      fetch(`${agent.base}/api/composer/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ session_id: randomUUID() }),
      }).then((res) => res.status);
    const here = await signIn();
    const there = await signIn();
    expect([await composer(here.token), await composer(there.token)]).toEqual([404, 404]);
    const listed = await request(app.getHttpServer())
      .get('/api/account/sessions')
      .set('Authorization', `Bearer ${here.token}`)
      .expect(200);
    const other = (listed.body as Array<{ id: string; current: boolean }>).find((s) => !s.current)!;

    await request(app.getHttpServer())
      .delete(`/api/account/sessions/${other.id}`)
      .set('Authorization', `Bearer ${here.token}`)
      .expect(204);

    expect((await me(there.token).expect(401)).body.code).toBe('token_rejected');
    expect(await composer(there.token)).toBe(401);
    await request(app.getHttpServer())
      .post('/api/auth/session/refresh')
      .set('Cookie', there.cookie)
      .set('Sec-Fetch-Site', 'same-origin')
      .expect(401);
    await me(here.token).expect(200);
    expect(await composer(here.token)).toBe(404);
  });
});

describe('invariant 30: a password reset ends every session the account had', () => {
  const secret = 'invariants-password-reset-e2e-secret-key-for-hs256';
  let app: INestApplication;
  let db: Client;
  let agent: AgentProcess;
  let catcher: MailCatcher;

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    catcher = await startMailCatcher();
    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = secret;
    process.env.THROTTLE_LIMIT = '10000';
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = String(catcher.port);
    process.env.EMAIL_FROM = 'Sarati <no-reply@e2e.local>';
    app = await bootDeletionApp([]);
    agent = await AgentProcess.start({ SECRET_KEY: secret, WORKFLOW_SERVICE_URL: await app.getUrl() });
  }, 60_000);

  afterAll(async () => {
    await agent.stop();
    await db.end();
    await app.close();
    await catcher.close();
    for (const name of ['SMTP_HOST', 'SMTP_PORT', 'EMAIL_FROM']) delete process.env[name];
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('invariant 30: a reset by emailed code ends every session the account had, at the service and at the composer, and signs in with the new password', async () => {
    const person = await insertAccount(db, 'reset-sessions', secret);
    await app
      .get(PlatformKeysService)
      .set({ kind: 'user', userId: person.id }, 'anthropic_api_key', 'sk-test');
    const http = () => request(app.getHttpServer());
    const signIn = async (): Promise<{ token: string; cookie: string }> => {
      const res = await http()
        .post('/api/auth/local/login')
        .send({ email: person.email, password: person.password })
        .expect(200);
      const cookie = ([res.headers['set-cookie']].flat() as string[]).find((c) =>
        c.startsWith('sarati_refresh='),
      );
      return { token: res.body.token as string, cookie: cookie!.split(';')[0]! };
    };
    const me = (token: string) => http().get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    const composer = (token: string): Promise<number> =>
      fetch(`${agent.base}/api/composer/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ session_id: randomUUID() }),
      }).then((res) => res.status);
    const signedIn = [await signIn(), await signIn()];
    for (const jar of signedIn) expect(await composer(jar.token)).toBe(404);

    const pending = await http()
      .post('/api/auth/local/password-reset')
      .send({ email: person.email })
      .expect(202);
    const code = codeIn(await catcher.to(person.email, CODE_SUBJECT));
    const reset = await http()
      .post('/api/auth/local/password-reset/complete')
      .send({
        challenge_id: pending.body.challenge_id,
        code,
        new_password: 'a-new-passphrase-nobody-guessed',
      })
      .expect(200);

    for (const jar of signedIn) {
      expect((await me(jar.token).expect(401)).body.code).toBe('token_rejected');
      expect(await composer(jar.token)).toBe(401);
      await http()
        .post('/api/auth/session/refresh')
        .set('Cookie', jar.cookie)
        .set('Sec-Fetch-Site', 'same-origin')
        .expect(401);
    }
    await me(reset.body.token as string).expect(200);
    expect(await composer(reset.body.token as string)).toBe(404);
  });
});

describe('invariant 31: an emailed code proves one mailbox once', () => {
  const secret = 'invariants-email-codes-e2e-secret-key-for-hs256';
  let app: INestApplication;
  let db: Client;
  let catcher: MailCatcher;

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    catcher = await startMailCatcher();
    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = secret;
    process.env.THROTTLE_LIMIT = '10000';
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = String(catcher.port);
    process.env.EMAIL_FROM = 'Sarati <no-reply@e2e.local>';
    app = await bootDeletionApp([]);
  }, 30_000);

  afterAll(async () => {
    await db.end();
    await app.close();
    await catcher.close();
    for (const name of ['SMTP_HOST', 'SMTP_PORT', 'EMAIL_FROM']) delete process.env[name];
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('invariant 31: no account exists before its code is entered, each guess is counted before it is judged, and the code opens one account once', async () => {
    const owner = await insertAccount(db, 'codes-owner', secret);
    const http = () => request(app.getHttpServer());
    const org = await http()
      .post('/api/orgs')
      .set('Authorization', `Bearer ${owner.session}`)
      .send({ name: 'Codes' })
      .expect(201);
    const invite = await http()
      .post(`/api/orgs/${org.body.id as string}/invites`)
      .set('Authorization', `Bearer ${owner.session}`)
      .send({ email: 'proven@e2e.local', role: 'member' })
      .expect(201);
    const pending = await http()
      .post('/api/auth/local/register')
      .send({
        email: 'proven@e2e.local',
        password: 'a-long-enough-passphrase',
        invite_token: invite.body.token,
      })
      .expect(202);
    const challenge = pending.body.challenge_id as string;
    const accounts = async () =>
      (await db.query(`SELECT 1 FROM users WHERE email = 'proven@e2e.local'`)).rows.length;
    expect(await accounts()).toBe(0);

    const code = codeIn(await catcher.to('proven@e2e.local', CODE_SUBJECT));
    const verify = (guess: string) =>
      http().post('/api/auth/local/register/verify').send({ challenge_id: challenge, code: guess });
    await verify(code === '000000' ? '111111' : '000000').expect(400);
    expect((await db.query(`SELECT attempts FROM email_challenges WHERE id = $1`, [challenge])).rows).toEqual(
      [{ attempts: 1 }],
    );
    expect(await accounts()).toBe(0);

    await verify(code).expect(201);
    expect((await verify(code).expect(400)).body.code).toBe('code_expired');
    expect(await accounts()).toBe(1);
  });
});

describe('invariant 32: an identity is its issuer and subject, and an address never links, adopts or merges accounts', () => {
  const google = new GoogleFake();
  const github = new GithubFake();
  let app: INestApplication;
  let db: Client;
  let restoreEnv: () => void;

  beforeAll(async () => {
    restoreEnv = snapshotEnv();
    await Promise.all([google.start(), github.start()]);
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    app = await bootSsoApp(e2eUrl, {
      LOCAL_AUTH_ENABLED: 'true',
      AUTH_GOOGLE_CLIENT_ID: google.clientId,
      AUTH_GOOGLE_CLIENT_SECRET: google.clientSecret,
      AUTH_GOOGLE_ISSUER: google.issuer,
      AUTH_GITHUB_CLIENT_ID: github.clientId,
      AUTH_GITHUB_CLIENT_SECRET: github.clientSecret,
      AUTH_GITHUB_URL: github.webUrl,
      AUTH_GITHUB_API_URL: github.apiUrl,
    });
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    await Promise.all([google.stop(), github.stop()]);
    restoreEnv();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('invariant 32: a provider answer at a held address is refused, never linked; a link stores the fixed issuer and subject; an answer completes only on the callback of the provider that began it', async () => {
    const http = () => request(app.getHttpServer());
    const owner = await http()
      .post('/api/auth/local/register')
      .send({ email: 'held@e2e.local', password: 'a-long-enough-passphrase' })
      .expect(201);
    const token = owner.body.token as string;
    google.add('held', { email: 'held@e2e.local' });
    const octo = github.add('held', [
      { email: 'held@e2e.local', primary: true, verified: true, visibility: null },
    ]);

    const begin = async (path: string, fake: GoogleFake | GithubFake, body: Record<string, unknown> = {}) => {
      const { binding, bindingHash } = newBinding();
      const started = await http()
        .post(path)
        .set('Authorization', `Bearer ${token}`)
        .send({ binding_hash: bindingHash, ...body })
        .expect(200);
      const back = await fake.authorize(started.body.authorize_url as string, 'held');
      return {
        code: back.get('code'),
        state: back.get('state'),
        binding,
        ...(back.get('iss') ? { iss: back.get('iss') } : {}),
      };
    };
    const identities = async () =>
      (await db.query(`SELECT issuer, subject FROM user_identities ORDER BY issuer`)).rows as unknown[];

    for (const [provider, fake] of [
      ['google', google],
      ['github', github],
    ] as const) {
      const refused = await http()
        .post(`/api/auth/${provider}/complete`)
        .send(await begin(`/api/auth/${provider}/start`, fake));
      expect([refused.status, refused.body.code]).toEqual([409, 'oidc_account_exists']);
    }
    expect(await identities()).toEqual([]);
    expect((await db.query(`SELECT 1 FROM users`)).rows).toHaveLength(1);

    const crossed = await begin('/api/auth/google/start', google);
    const onGithub = await http().post('/api/auth/github/complete').send(crossed);
    expect([onGithub.status, onGithub.body.code]).toEqual([400, 'oidc_state_invalid']);

    const current_password = 'a-long-enough-passphrase';
    for (const [provider, fake] of [
      ['google', google],
      ['github', github],
    ] as const) {
      await http()
        .post(`/api/auth/${provider}/link/complete`)
        .set('Authorization', `Bearer ${token}`)
        .send(await begin(`/api/auth/${provider}/link/start`, fake, { current_password }))
        .expect(200);
    }
    expect(await identities()).toEqual([
      { issuer: 'https://accounts.google.com', subject: google.accounts.get('held')!.sub },
      { issuer: 'https://github.com', subject: String(octo.id) },
    ]);
  });
});

describe('invariant 33: an account with two-step on gets a session only through its second factor', () => {
  const secret = 'invariants-two-step-e2e-secret-key-for-hs256';
  let app: INestApplication;
  let db: Client;
  let agent: AgentProcess;

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.MOCK_AUTH = 'false';
    process.env.LOCAL_AUTH_ENABLED = 'true';
    process.env.SECRET_KEY = secret;
    process.env.THROTTLE_LIMIT = '10000';
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    app = await bootDeletionApp([]);
    agent = await AgentProcess.start({ SECRET_KEY: secret, WORKFLOW_SERVICE_URL: await app.getUrl() });
  }, 60_000);

  afterAll(async () => {
    await agent.stop();
    await db.end();
    await app.close();
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('invariant 33: a first factor alone opens a step no guard, refresh, me or composer accepts; its code opens the session, and no code proves twice', async () => {
    const person = await insertAccount(db, 'two-step', secret);
    await app
      .get(PlatformKeysService)
      .set({ kind: 'user', userId: person.id }, 'anthropic_api_key', 'sk-test');
    const http = () => request(app.getHttpServer());
    const started = await http()
      .post('/api/account/two-step/totp')
      .set('Authorization', `Bearer ${person.session}`)
      .send({})
      .expect(200);
    const totpSecret = started.body.secret as string;
    const confirmed = await http()
      .post('/api/account/two-step/totp/confirm')
      .set('Authorization', `Bearer ${person.session}`)
      .send({ code: totpNow(totpSecret) })
      .expect(200);
    const [backup] = confirmed.body.backup_codes as string[];
    await db.query(`UPDATE user_totp SET last_step = $2 WHERE user_id = $1`, [person.id, stepNow() - 2]);

    const step = async (): Promise<string> => {
      const res = await http()
        .post('/api/auth/local/login')
        .send({ email: person.email, password: person.password })
        .expect(200);
      expect(res.body.token).toBeUndefined();
      expect(res.headers['set-cookie']).toBeUndefined();
      return res.body.second_factor_token as string;
    };
    const pass = (token: string, factor: Record<string, string>) =>
      http()
        .post('/api/auth/session/second-factor')
        .send({ second_factor_token: token, ...factor });
    const me = (token: string) => http().get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    const composer = (token: string): Promise<number> =>
      fetch(`${agent.base}/api/composer/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ session_id: randomUUID() }),
      }).then((res) => res.status);

    const waiting = await step();
    expect((await me(waiting).expect(401)).body.code).toBe('token_rejected');
    expect(await composer(waiting)).toBe(401);
    await http()
      .post('/api/auth/session/refresh')
      .set('Cookie', `sarati_refresh=${waiting}`)
      .set('Sec-Fetch-Site', 'same-origin')
      .expect(401);
    const code = totpNow(totpSecret);
    const granted = await pass(waiting, { totp: code }).expect(200);
    await me(granted.body.token as string).expect(200);
    expect(await composer(granted.body.token as string)).toBe(404);

    expect((await pass(await step(), { totp: code }).expect(400)).body.code).toBe('code_invalid');
    await pass(await step(), { backup_code: backup! }).expect(200);
    expect((await pass(await step(), { backup_code: backup! }).expect(400)).body.code).toBe('code_invalid');
  });
});
