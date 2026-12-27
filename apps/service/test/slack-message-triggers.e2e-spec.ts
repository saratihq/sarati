import { randomUUID } from 'node:crypto';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import {
  NO_SLACK_MESSAGES,
  OLD_SLACK_ACCOUNT,
  SLACK_APP_WITH_MESSAGES,
} from '../src/connections/composio-slack-app';
import type { ActivationHealth } from '../src/triggers/activation-health';
import { TriggerReconcilerService } from '../src/triggers/canvas/trigger-reconciler.service';
import { insertApiKey } from './support/api-keys';
import { type ComposioFixture, startComposioFixture } from './support/composio-fixture';
import { ir, irNode } from './support/golden-docs';
import { edgeOn, until } from './support/limits-fixture';
import { listenOnLoopback } from './support/listen';
import { callWithKey } from './support/mcp-key';
import { insertPersonalOrgs } from './support/personal-org';
import { setPlatformKey } from './support/platform-keys';
import { rateMinute } from './support/rate-minute';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const MESSAGES = [
  'slack.slack_channel_message_received',
  'slack.slack_direct_message_received',
  'slack.slack_receive_bot_message',
  'slack.slack_receive_message',
];
const REACTION = 'slack.slack_message_reaction_added';
const NEW_MESSAGE = 'slack.slack_receive_message';

const startsOn = (type: string, says = 'hi') => ({
  ...ir(
    [
      { ...irNode('start', type, {}), metadata: type.startsWith('slack.') ? { trigger: true } : {} },
      irNode('say', 'text.concat', { texts: [says], separator: '' }),
    ],
    [edgeOn('start', 'say')],
  ),
  name: 'On a Slack message',
});

/** One of Composio's two Slack apps is never sent messages, and Composio sets their triggers up on it without a word; against real Postgres and a stand-in for Composio. */
describe('triggers for Slack messages and the Slack app in use (e2e, isolated DB)', () => {
  let app: INestApplication;
  let db: Client;
  let composio: ComposioFixture;
  let nextMinute = (): void => undefined;

  interface Person {
    userId: string;
    orgId: string;
    /** Their Composio project's key. */
    project: string;
    key: string;
  }
  let people = 0;
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const as = (who: Person, r: request.Test): request.Test =>
    r.set('Authorization', `Bearer ${who.key}`).set('X-Org-Id', who.orgId);

  /** Somebody new, whose Composio project answers `refusal` to a setup that names its app. */
  const person = async (refusal?: number): Promise<Person> => {
    people += 1;
    nextMinute();
    const who = { userId: randomUUID(), orgId: randomUUID(), project: `ck_e2e_${people}`, key: '' };
    await db.query(
      `INSERT INTO users (id, email, name, email_verified, created_at, updated_at) VALUES ($1, $2, 'P', true, now(), now())`,
      [who.userId, `p${people}@e2e.local`],
    );
    await insertPersonalOrgs(db, { id: who.orgId, userId: who.userId, name: 'P' });
    who.key = await insertApiKey(db, who.userId, who.orgId);
    await setPlatformKey(app, { kind: 'user', userId: who.userId }, 'composio_api_key', who.project);
    if (refusal !== undefined) composio.refusesNamedApp.set(who.project, refusal);
    return who;
  };
  const link = (who: Person, slug = 'slack'): request.Test =>
    as(who, http().post('/api/connections/managed/link').send({ app: slug }));
  /** Connects Slack as the screen does, and has production use the account. */
  const connect = async (who: Person): Promise<void> => {
    const { connection_id: id } = (await link(who).expect(201)).body as { connection_id: string };
    await as(who, http().get(`/api/connections/${id}/status`)).expect(200, { status: 'active' });
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM environments WHERE org_id = $1 AND name = 'production'`,
      [who.orgId],
    );
    await as(
      who,
      http().put(`/api/environments/${rows[0]!.id}/slots/slack`).send({ connection_id: id }),
    ).expect(200);
  };
  /** Gives them another Composio key, whose project has `setups` of Slack already. */
  const anotherKey = async (who: Person, setups: Array<{ id: string; app: string }>): Promise<void> => {
    who.project = `${who.project}_next`;
    composio.slackSetupsBefore.set(who.project, setups);
    await setPlatformKey(app, { kind: 'user', userId: who.userId }, 'composio_api_key', who.project);
  };
  const askedOf = (who: Person, call: string): Record<string, unknown>[] =>
    composio.arrivals.filter((x) => x.key === who.project && x.call === call).map((x) => x.body);
  const setUps = (who: Person): string[] =>
    composio.arrivals
      .filter((x) => x.key === who.project && x.call.endsWith('/upsert'))
      .map((x) => x.call.split('/').at(-2)!);
  const offered = async (who: Person): Promise<string[]> => {
    const { body } = await as(who, http().get('/api/triggers/catalog')).expect(200);
    return (body.triggers as Array<{ type: string }>)
      .map(({ type }) => type)
      .filter((type) => type.startsWith('slack.slack_'))
      .sort();
  };
  const found = async (who: Person): Promise<string[]> => {
    const answer = await callWithKey(await app.getUrl(), who.key, 'orchestr_search_actions', {
      query: 'slack message',
      kind: 'trigger',
      limit: 20,
    });
    return (answer.structuredContent!.results as Array<{ type: string }>)
      .map(({ type }) => type)
      .filter((type) => type.startsWith('slack.slack_'))
      .sort();
  };
  const save = (who: Person, type: string): request.Test =>
    as(
      who,
      http()
        .post('/api/deploy')
        .send({ workflow_json: startsOn(type) }),
    );
  const health = async (who: Person, wf: string): Promise<ActivationHealth> =>
    (await as(who, http().get(`/api/triggers/activations?workflow_id=${wf}`)).expect(200)).body
      .activations[0] as ActivationHealth;
  /** A workflow whose live version starts on `type`, saved before anything refused it. */
  const liveSince = async (who: Person, type: string): Promise<string> => {
    const wf = (await save(who, 'orchestr:trigger').expect(201)).body.workflow_id as string;
    await db.query(
      `UPDATE workflow_versions SET workflow_ir = $2, workflow_json = $2 WHERE workflow_id = $1`,
      [wf, JSON.stringify(startsOn(type))],
    );
    await app.get(TriggerReconcilerService).reconcile(wf);
    return wf;
  };

  beforeAll(async () => {
    composio = await startComposioFixture();
    composio.triggerTypes.push(
      ...[...MESSAGES, REACTION].map((type) => ({
        slug: type.slice('slack.'.length).toUpperCase(),
        name: `Slack message: ${type}`,
        toolkit: { slug: 'slack' },
        type: 'webhook',
      })),
    );
    const url = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: url });
    await db.connect();
    Object.assign(process.env, {
      DATABASE_URL: url,
      PGBOSS_ENABLED: 'false',
      THROTTLE_LIMIT: '10000',
      MOCK_AUTH: 'false',
      COMPOSIO_BASE_URL: composio.origin,
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    nextMinute = rateMinute(app);
  }, 60_000);

  afterAll(async () => {
    await app.close();
    await db.end();
    await composio.close();
    delete process.env.COMPOSIO_BASE_URL;
    process.env.DATABASE_URL = ADMIN_URL;
  });

  it('Slack is set up on the app that is sent messages, asked for by its id, and all its triggers are offered and start', async () => {
    const who = await person();
    await connect(who);
    await link(who, 'trello').expect(201);
    expect(askedOf(who, 'POST /api/v3/auth_configs')).toEqual([
      {
        toolkit: { slug: 'slack' },
        auth_config: { type: 'use_composio_managed_auth', managed_app_id: SLACK_APP_WITH_MESSAGES },
      },
      { toolkit: { slug: 'trello' }, auth_config: { type: 'use_composio_managed_auth' } },
    ]);
    const all = [...MESSAGES, REACTION].sort();
    expect(await offered(who)).toEqual(all);
    expect(await found(who)).toEqual(all);
    const wf = (await save(who, NEW_MESSAGE).expect(201)).body.workflow_id as string;
    expect(setUps(who)).toEqual(['SLACK_RECEIVE_MESSAGE']);
    expect(await health(who, wf)).toMatchObject({ listening: true, last_error: null, trouble: null });
  });

  describe('where Composio refuses that app', () => {
    let who: Person;
    beforeAll(async () => {
      who = await person(400);
      await connect(who);
    });

    it('Slack still connects, on the project’s default app', () => {
      expect(
        askedOf(who, 'POST /api/v3/auth_configs').map((body) => body.auth_config as Record<string, unknown>),
      ).toEqual([
        { type: 'use_composio_managed_auth', managed_app_id: SLACK_APP_WITH_MESSAGES },
        { type: 'use_composio_managed_auth' },
      ]);
    });

    it('the picker and an assistant are offered no trigger for messages, and saving one says why', async () => {
      expect(await offered(who)).toEqual([REACTION]);
      expect(await found(who)).toEqual([REACTION]);
      const refused = await save(who, NEW_MESSAGE).expect(422);
      expect(JSON.stringify(refused.body)).toContain(
        `Node \\"start\\" is this workflow's trigger. ${NO_SLACK_MESSAGES}.`,
      );
      await save(who, REACTION).expect(201);
      expect(setUps(who)).toEqual(['SLACK_MESSAGE_REACTION_ADDED']);
    });

    it('one saved earlier isn’t set up, and says why it starts no runs', async () => {
      const before = setUps(who).length;
      const wf = await liveSince(who, NEW_MESSAGE);
      expect(setUps(who)).toHaveLength(before);
      expect(await health(who, wf)).toMatchObject({
        listening: false,
        last_error: `${NO_SLACK_MESSAGES}.`,
        trouble: { kind: 'not_listening', fix: 'version' },
      });
    });

    it('one set up before the app was known, as every earlier release did, says so from its next renewal on', async () => {
      const other = await person(400);
      await connect(other);
      const setup = [...composio.setups.keys()].at(-1)!;
      composio.setups.delete(setup);
      const wf = (await save(other, NEW_MESSAGE).expect(201)).body.workflow_id as string;
      expect(setUps(other)).toEqual(['SLACK_RECEIVE_MESSAGE']);
      expect(await health(other, wf)).toMatchObject({ listening: true, trouble: null });
      composio.setups.set(setup, 'ma_default');
      await app.get(TriggerReconcilerService).reconcile(wf, { selfHeal: true });
      expect(setUps(other)).toHaveLength(1);
      expect(await health(other, wf)).toMatchObject({
        last_error: `${NO_SLACK_MESSAGES}.`,
        trouble: { kind: 'failing', fix: 'version' },
      });
    });
  });

  it.each([
    ['the one on that app where there is one', ['ma_default', SLACK_APP_WITH_MESSAGES], 'ac_before_2'],
    ['otherwise the one there is', ['ma_default'], 'ac_before_1'],
  ])('of the Slack setups a project has already, Sarati takes %s', async (_, apps, taken) => {
    const who = await person();
    composio.slackSetupsBefore.set(
      who.project,
      apps.map((name, i) => ({ id: `ac_before_${i + 1}`, app: name })),
    );
    await link(who).expect(201);
    expect(askedOf(who, 'POST /api/v3/auth_configs')).toEqual([]);
    expect(askedOf(who, 'POST /api/v3/connected_accounts/link')).toMatchObject([{ auth_config_id: taken }]);
  });

  it.each([
    ['the same project', ['ma_default'], NO_SLACK_MESSAGES, 'version', []],
    ['a new project, where Slack isn’t set up yet', [], OLD_SLACK_ACCOUNT, 'trigger', MESSAGES],
  ])(
    'after a new key of %s, a trigger on an account from before says what helps',
    async (_, apps, reason, fix, offers) => {
      const who = await person(400);
      await connect(who);
      expect((await offered(who)).filter((type) => MESSAGES.includes(type))).toEqual([]);
      await anotherKey(
        who,
        apps.map((name) => ({ id: 'ac_from_before', app: name })),
      );
      const wf = await liveSince(who, NEW_MESSAGE);
      expect(setUps(who)).toEqual([]);
      expect(await health(who, wf)).toMatchObject({
        last_error: `${reason}.`,
        trouble: { kind: 'not_listening', fix },
      });
      expect((await offered(who)).filter((type) => MESSAGES.includes(type))).toEqual([...offers].sort());
    },
  );

  it('with a setup on each app in one project, a trigger is judged by the one its own account is on', async () => {
    const approved = { id: 'ac_two_approved', app: 'ma_default' };
    const older = { id: 'ac_two_older', app: SLACK_APP_WITH_MESSAGES };
    const who = await person();
    composio.slackSetupsBefore.set(who.project, [approved]);
    await connect(who);
    const wf = await liveSince(who, NEW_MESSAGE);
    expect(await health(who, wf)).toMatchObject({ last_error: `${NO_SLACK_MESSAGES}.` });

    await anotherKey(who, [approved, older]);
    await link(who).expect(201);
    await app.get(TriggerReconcilerService).reconcile(wf, { selfHeal: true });
    expect(setUps(who)).toEqual([]);
    expect(await health(who, wf)).toMatchObject({
      last_error: `${OLD_SLACK_ACCOUNT}.`,
      trouble: { kind: 'not_listening', fix: 'trigger' },
    });
    await connect(who);
    await until(async () => (await health(who, wf)).listening, 'the trigger set up on the new account');
    expect(setUps(who)).toEqual(['SLACK_RECEIVE_MESSAGE']);
    expect(await health(who, wf)).toMatchObject({ listening: true, last_error: null, trouble: null });

    // New accounts would be on the approved app again; this one isn't.
    await anotherKey(who, [approved]);
    await link(who).expect(201);
    await app.get(TriggerReconcilerService).reconcile(wf, { selfHeal: true });
    expect(setUps(who)).toEqual(['SLACK_RECEIVE_MESSAGE']);
    expect(await health(who, wf)).toMatchObject({ listening: true, last_error: null, trouble: null });
  });

  it.each([
    ['Composio only turns the question away for now', 429],
    ['the key may not make setups', 403],
  ])('while %s, Slack isn’t put on another app for good', async (_, status) => {
    const who = await person(status);
    await link(who).expect(400);
    expect(askedOf(who, 'POST /api/v3/auth_configs')).toHaveLength(1);
    composio.refusesNamedApp.delete(who.project);
    await link(who).expect(201);
    expect(askedOf(who, 'POST /api/v3/auth_configs').at(-1)).toMatchObject({
      auth_config: { managed_app_id: SLACK_APP_WITH_MESSAGES },
    });
  });
});
