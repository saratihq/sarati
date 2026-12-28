import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ComposioProvider } from '../src/connections/composio.provider';
import { OrgManagementService } from '../src/orgs/org-management.service';
import { computeDiff } from '../src/ir/diff';
import type { WorkflowIR } from '../src/ir/models';
import { TEMPLATES_ROOT } from '../src/templates/templates.service';
import { sessionFor } from './support/accounts';
import { insertApiKey } from './support/api-keys';
import { listComposioTriggers } from './support/composio-trigger-listing';
import { listenOnLoopback } from './support/listen';
import { insertPersonalOrgs } from './support/personal-org';
import { setPlatformKey } from './support/platform-keys';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const FIXTURES = join(__dirname, 'support', 'templates');

interface Summary {
  slug: string;
  available: boolean;
  blocked_by: string[];
  trigger_unverified: string | null;
  apps: Array<{ app: string; account: string }>;
  ai_providers: string[];
  trigger: { type: string; kind: string | null } | null;
}

const SECRET_KEY = 'an-e2e-secret-key-for-templates-sessions';

/** The gallery lists every template a build ships, says what blocks each for its caller, and each saves as a draft unchanged. */
describe('templates (e2e, isolated DB, the e2e fixture templates)', () => {
  let app: INestApplication;
  let db: Client;
  let e2eUrl = '';
  const userId = randomUUID();
  const personalId = randomUUID();
  let key = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (r: request.Test, bearer = key): request.Test => r.set('Authorization', `Bearer ${bearer}`);
  const gallery = async (): Promise<Record<string, Summary>> => {
    const listed = await as(http().get('/api/templates')).expect(200);
    return Object.fromEntries((listed.body.templates as Summary[]).map((t) => [t.slug, t]));
  };

  const boot = async (publicBaseUrl: string): Promise<void> => {
    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.SECRET_KEY = SECRET_KEY;
    process.env.DRIFT_POLL_INTERVAL_SECONDS = '0';
    process.env.PUBLIC_BASE_URL = publicBaseUrl;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(TEMPLATES_ROOT)
      .useValue(FIXTURES)
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
  };

  beforeAll(async () => {
    e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();
    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ($1, 'tpl@e2e.local', 'Tpl', now(), now())`,
      [userId],
    );
    await insertPersonalOrgs(db, { id: personalId, userId, name: 'Personal' });
    key = await insertApiKey(db, userId, personalId);
    await boot('');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.end();
    delete process.env.PUBLIC_BASE_URL;
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('lists every template, flagging what this instance lacks rather than hiding it', async () => {
    const listed = await gallery();
    expect(Object.keys(listed)).toEqual(['github-review', 'slack-digest', 'webhook-relay']);
    expect(listed['slack-digest']).toMatchObject({
      node_types: ['orchestr:schedule', 'claude.generate_text', 'slack.send_channel_message'],
      available: true,
      blocked_by: [],
      trigger: { type: 'orchestr:schedule', kind: 'schedule' },
      apps: [
        { app: 'claude', account: 'either' },
        { app: 'slack', account: 'either' },
      ],
      ai_providers: ['claude'],
      line: { place: 1, icon: 'slack.send_channel_message' },
    });
    expect(listed['webhook-relay']).toMatchObject({
      available: false,
      blocked_by: ['needs_public_url'],
      apps: [],
    });
    expect(listed['github-review']).toMatchObject({
      available: false,
      blocked_by: ['needs_one_click', 'needs_public_url', 'needs_webhook_secret'],
      trigger_unverified: 'no_composio_key',
      line: null,
      apps: [{ app: 'github', account: 'one_click' }],
    });
  });

  it("a template's page carries its document and setup notes; an unknown slug is 404", async () => {
    const page = await as(http().get('/api/templates/slack-digest')).expect(200);
    expect(page.body).toMatchObject({
      slug: 'slack-digest',
      setup: [{ node_id: 'post', field: 'channel', blocks_save: true }],
      verified_commit: '0000000',
      first_run: {
        does: [
          { node_id: 'summarize', says: 'Asks Claude once, on your key' },
          { node_id: 'post', where: { field: 'channel' } },
        ],
      },
    });
    expect((page.body.workflow as WorkflowIR).nodes.map((n) => n.id)).toEqual([
      'every_morning',
      'summarize',
      'post',
    ]);
    await as(http().get('/api/templates/no-such-template')).expect(404);
  });

  it('asks a key for workflow:read', async () => {
    const reader = await insertApiKey(db, userId, personalId, { scopes: ['connection:read'] });
    await as(http().get('/api/templates'), reader).expect(403);
    await as(http().get('/api/templates/slack-digest'), reader).expect(403);
  });

  it('each template saves as a draft through the one create door, its document unchanged but for positions', async () => {
    for (const slug of ['github-review', 'slack-digest', 'webhook-relay']) {
      const page = await as(http().get(`/api/templates/${slug}`)).expect(200);
      const template = page.body.workflow as WorkflowIR;
      const saved = await as(
        http().post('/api/deploy').send({ workflow_json: template, live: false, template_slug: slug }),
      ).expect(201);
      const read = await as(http().get(`/api/workflows/${saved.body.workflow_id as string}`)).expect(200);
      expect(read.body.template_slug).toBe(slug);
      expect({ slug, is_live: saved.body.is_live, refs: saved.body.ref_warnings }).toEqual({
        slug,
        is_live: false,
        refs: [],
      });
      const v1 = await as(http().get(`/api/workflows/${saved.body.workflow_id as string}/versions/1`)).expect(
        200,
      );
      const drift = computeDiff(template, v1.body.workflow_ir as WorkflowIR).entries.filter(
        (entry) => !(entry.operation === 'modify_node' && entry.path === 'position'),
      );
      expect({ slug, drift }).toEqual({ slug, drift: [] });
    }
  });

  it('a workflow saved from no template says so, and one that names none we could ship is refused', async () => {
    const document = (await as(http().get('/api/templates/webhook-relay')).expect(200)).body
      .workflow as WorkflowIR;
    const save = (more: object) =>
      as(
        http()
          .post('/api/deploy')
          .send({ workflow_json: document, live: false, ...more }),
      );
    const { body } = await save({}).expect(201);
    const read = await as(http().get(`/api/workflows/${body.workflow_id as string}`)).expect(200);
    expect(read.body.template_slug).toBeNull();
    for (const slug of ['Not a slug', '../other', 'a'.repeat(81)])
      await save({ template_slug: slug }).expect(400);
  });

  it("answers for the caller's own workspace: a team's Composio key and secret serve it there, and not in the caller's personal one", async () => {
    await app.close();
    await boot('https://sarati.example.test');
    const teamId = (await app.get(OrgManagementService).createOrg(userId, 'Team')).id;
    const session = await sessionFor(db, userId, SECRET_KEY);
    await setPlatformKey(app, { kind: 'org', orgId: teamId }, 'composio_api_key', 'ck_e2e_team_key');
    await setPlatformKey(app, { kind: 'org', orgId: teamId }, 'composio_webhook_secret', 'whsec_e2e_team');
    listComposioTriggers(app.get(ComposioProvider), 'github.github_pull_request_event');

    const inTeam = await as(
      http().get('/api/templates/github-review').set('X-Org-Id', teamId),
      session,
    ).expect(200);
    expect(inTeam.body).toMatchObject({ available: true, blocked_by: [], trigger_unverified: null });

    const inPersonal = await as(http().get('/api/templates/github-review')).expect(200);
    expect(inPersonal.body).toMatchObject({
      available: false,
      blocked_by: ['needs_one_click', 'needs_webhook_secret'],
      trigger_unverified: 'no_composio_key',
    });
    const personalList = (await gallery())['github-review'];
    expect(personalList).toMatchObject({ blocked_by: inPersonal.body.blocked_by });
  });

  it("flags a trigger the workspace's live listing doesn't offer, on the list and the page alike", async () => {
    await app.close();
    await boot('https://sarati.example.test');
    await setPlatformKey(app, { kind: 'user', userId }, 'composio_api_key', 'ck_e2e_fake_key');
    listComposioTriggers(app.get(ComposioProvider), 'github.github_commit_event');

    const listed = (await gallery())['github-review'];
    expect(listed).toMatchObject({
      available: false,
      blocked_by: ['trigger_not_offered', 'needs_webhook_secret'],
      trigger_unverified: null,
    });
    const page = await as(http().get('/api/templates/github-review')).expect(200);
    expect(page.body).toMatchObject({
      available: listed!.available,
      blocked_by: listed!.blocked_by,
      trigger_unverified: null,
    });
  });

  it('with a public URL, a Composio key and a listing that offers the trigger, only the webhook secret is missing until it is set', async () => {
    await app.close();
    await boot('https://sarati.example.test');
    listComposioTriggers(app.get(ComposioProvider), 'github.github_pull_request_event');

    const before = await gallery();
    expect(before['webhook-relay']).toMatchObject({ available: true, blocked_by: [] });
    expect(before['github-review']).toMatchObject({
      available: false,
      blocked_by: ['needs_webhook_secret'],
      trigger_unverified: null,
    });

    await setPlatformKey(app, { kind: 'user', userId }, 'composio_webhook_secret', 'whsec_e2e');
    const after = await gallery();
    expect(after['github-review']).toMatchObject({ available: true, blocked_by: [] });
  });

  it('on an instance whose public URL is a private address, an incoming webhook works and an app pushing from the internet does not', async () => {
    await app.close();
    await boot('http://192.168.1.20:8080');
    listComposioTriggers(app.get(ComposioProvider), 'github.github_pull_request_event');

    const listed = await gallery();
    expect(listed['webhook-relay']).toMatchObject({ available: true, blocked_by: [] });
    expect(listed['github-review']).toMatchObject({ available: false, blocked_by: ['needs_public_url'] });
  });
});
