import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ConnectionsService } from '../src/connections/connections.service';
import { listenOnLoopback } from './support/listen';
import { seedPlatformKeyEverywhere } from './support/platform-keys';
import { insertPersonalOrgs } from './support/personal-org';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const TEST_FERNET_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

const CA_GMAIL = 'ca_argmap_gmail';
const CA_ASANA = 'ca_argmap_asana';
const CA_GITHUB = 'ca_argmap_github';
const CA_CALENDAR = 'ca_argmap_calendar';

/**
 * Composio arg-mapping through the REAL stack against a stubbed Composio, asserting on the
 * EXACT arguments handed to `tools/execute` — that is where the mapping bugs live.
 */
describe('composio arg-mapping (e2e, isolated DB, stubbed Composio, api-key auth)', () => {
  let app: INestApplication;
  let db: Client;
  let composioStub: Server;
  /** Every typed tools/execute call the stub received — the assertion surface. */
  let toolCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];

  const userA = randomUUID();
  const personalA = randomUUID();
  const keyA = 'ork_e2e_argmap_aaaaaaaaaaaaaaaaaaaaaaaa';
  const hash = (k: string): string => createHash('sha256').update(k, 'utf8').digest('hex');
  const asA = (r: request.Test): request.Test => r.set('Authorization', `Bearer ${keyA}`);
  const http = (): ReturnType<typeof request> => request(app.getHttpServer());

  let gmailConnId = '';
  let asanaConnId = '';
  let githubConnId = '';
  let calendarConnId = '';
  let docsConnId = '';
  let pagerdutyConnId = '';

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    db = new Client({ connectionString: e2eUrl });
    await db.connect();

    await db.query(
      `INSERT INTO users (id, email, name, created_at, updated_at)
       VALUES ($1, 'argmap-a@e2e.local', 'Argmap A', now(), now())`,
      [userA],
    );
    await insertPersonalOrgs(db, { id: personalA, userId: userA, name: 'Argmap A' });
    await db.query(
      `INSERT INTO api_keys (id, user_id, org_id, name, key_hash, prefix, created_at)
       VALUES (gen_random_uuid(), $1, $2, 'a', $3, $4, now())`,
      [userA, personalA, hash(keyA), keyA.slice(0, 12)],
    );

    composioStub = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const url = req.url ?? '';
        const json = (status: number, payload: unknown): void => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        const typed = /^\/api\/v3\/tools\/execute\/([A-Z0-9_]+)$/.exec(url);
        if (req.method === 'POST' && typed) {
          const body = JSON.parse(raw) as { arguments?: Record<string, unknown> };
          toolCalls.push({ tool: typed[1]!, args: body.arguments ?? {} });
          if (typed[1] === 'GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT') {
            const documentId = body.arguments?.document_id;
            const replies = documentId === 'untouched' ? [] : [{}];
            json(200, { successful: true, error: null, data: { documentId, replies } });
            return;
          }
          const refuse = (body.arguments ?? {}).subject === 'REFUSE';
          json(200, {
            successful: true,
            error: null,
            data: refuse ? { ok: false, error: 'channel_not_found' } : { ok: true, id: 'srv_1' },
          });
          return;
        }
        if (req.method === 'GET' && /^\/api\/v3\/connected_accounts\//.test(url)) {
          json(200, { id: url.split('/').pop(), status: 'ACTIVE', state: { val: {} } });
          return;
        }
        json(404, { error: `unexpected ${req.method} ${url}` });
      });
    });
    await new Promise<void>((resolve) => composioStub.listen(0, '127.0.0.1', resolve));

    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'false';
    process.env.FERNET_KEY = TEST_FERNET_KEY;
    process.env.COMPOSIO_BASE_URL = `http://127.0.0.1:${(composioStub.address() as AddressInfo).port}`;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
    // The managed rail's key lives in the store, not the environment.
    await seedPlatformKeyEverywhere(app, 'composio_api_key', 'test-composio-key');

    const connections = app.get(ConnectionsService);
    gmailConnId = (await connections.createManaged(userA, 'gmail', CA_GMAIL)).id;
    await connections.setStatus(gmailConnId, 'active');
    asanaConnId = (await connections.createManaged(userA, 'asana', CA_ASANA)).id;
    await connections.setStatus(asanaConnId, 'active');
    githubConnId = (await connections.createManaged(userA, 'github', CA_GITHUB)).id;
    await connections.setStatus(githubConnId, 'active');
    calendarConnId = (await connections.createManaged(userA, 'calendar', CA_CALENDAR)).id;
    await connections.setStatus(calendarConnId, 'active');
    docsConnId = (await connections.createManaged(userA, 'docs', 'ca_argmap_docs')).id;
    await connections.setStatus(docsConnId, 'active');
    pagerdutyConnId = (await connections.createManaged(userA, 'pagerduty', 'ca_argmap_pagerduty')).id;
    await connections.setStatus(pagerdutyConnId, 'active');
  }, 30_000);

  afterAll(async () => {
    await app.close();
    await new Promise((resolve) => composioStub.close(resolve));
    await db.end();
    process.env.DATABASE_URL = ADMIN_URL;
    delete process.env.COMPOSIO_BASE_URL;
  });

  beforeEach(() => {
    toolCalls = [];
  });

  /** Drive "Test this step" for one action node and return the RunResult body. */
  const testStep = (nodeType: string, parameters: Record<string, unknown>): request.Test =>
    asA(
      http()
        .post('/api/runs/test-step')
        .send({ node: { id: 'step', node_type: nodeType, parameters } }),
    );

  it('(i) maps a Composio-NAME gmail payload — recipient_email reaches GMAIL_SEND_EMAIL', async () => {
    const res = await testStep('gmail.send_email', {
      connectionId: gmailConnId,
      recipient_email: 'to@x.com',
      subject: 'hi',
      body: 'the body',
    }).expect(201);

    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]!.tool).toBe('GMAIL_SEND_EMAIL');
    expect(toolCalls[0]!.args).toMatchObject({
      recipient_email: 'to@x.com',
      subject: 'hi',
      body: 'the body',
    });
    // The step ran cleanly (its output is on the trace, no warnings).
    expect(res.body.outputs.step).toMatchObject({ ok: true });
  });

  it('(i-b) still maps the SDK-NAME gmail payload — `to` becomes recipient_email', async () => {
    await testStep('gmail.send_email', {
      connectionId: gmailConnId,
      to: 'to@x.com',
      body: 'the body',
    }).expect(201);
    expect(toolCalls[0]!.args.recipient_email).toBe('to@x.com');
    expect(toolCalls[0]!.args.to).toBeUndefined();
  });

  it('(i-c) an API that refuses inside a 200 fails the step instead of recording it green', async () => {
    const res = await testStep('gmail.send_email', {
      connectionId: gmailConnId,
      recipient_email: 'to@x.com',
      subject: 'REFUSE',
      body: 'nobody receives this',
    }).expect(422);

    // The call WAS made — this is the API's answer, not a pre-flight rejection.
    expect(toolCalls).toHaveLength(1);
    expect(String(res.body.detail)).toContain('channel_not_found');
  });

  it('(ii) a missing REQUIRED input is a clean 400 BEFORE Composio is called', async () => {
    const res = await testStep('gmail.send_email', {
      connectionId: gmailConnId,
      subject: 'only a subject', // no recipient_email, no body
    }).expect(400);
    expect(String(res.body.detail ?? res.body.message)).toContain('missing required input(s)');
    expect(toolCalls).toHaveLength(0); // never burned a Composio call
  });

  it('(ii-b) the curated one-of table fires for asana (team/workspace/user) as a clean 400', async () => {
    const res = await testStep('asana.get_team_memberships', {
      connectionId: asanaConnId, // no team/workspace/user
    }).expect(400);
    expect(String(res.body.detail ?? res.body.message)).toContain('provide at least one of');
    expect(toolCalls).toHaveLength(0);
  });

  it('(ii-c) names the field as the step has it where our own mapping renames it', async () => {
    const event = { connectionId: calendarConnId, title: 'Review' };
    const res = await testStep('calendar.create_google_calendar_event', event).expect(400);
    expect(res.body.detail).toContain('missing required input(s): Start');
    expect(toolCalls).toHaveLength(0);
    // The calendar is one the tool does not require, so a step without it runs as before.
    await testStep('calendar.create_google_calendar_event', {
      ...event,
      start: '2027-01-04T10:00:00Z',
    }).expect(201);
    expect(toolCalls).toHaveLength(1);
  });

  it('(iii) an array param supplied as a JSON string is healed to an array', async () => {
    await testStep('asana.get_team_memberships', {
      connectionId: asanaConnId,
      team: 't1',
      opt_fields: '["name","email"]',
    }).expect(201);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]!.tool).toBe('ASANA_GET_TEAM_MEMBERSHIPS');
    expect(toolCalls[0]!.args.opt_fields).toEqual(['name', 'email']);
    expect(toolCalls[0]!.args.team).toBe('t1');
  });

  it('(iv) a genuinely-unmapped prop is surfaced on the run trace (warnings), not swallowed', async () => {
    const res = await testStep('gmail.send_email', {
      connectionId: gmailConnId,
      recipient_email: 'to@x.com',
      body: 'the body',
      totally_unknown_field: 'x',
    }).expect(201);
    // The step still ran; the drop is now visible on the trace.
    const entry = (res.body.trace as Array<{ nodeId: string; warnings?: string[] }>).find((t) =>
      t.nodeId.endsWith('step'),
    );
    expect(entry?.warnings).toEqual([
      'Input "Totally Unknown Field" has no matching argument on GMAIL_SEND_EMAIL and was ignored.',
    ]);
  });

  it('(v) a calendar step emails the guests its Notify guests names, and a choice the tool cannot keep creates no event', async () => {
    const event = {
      connectionId: calendarConnId,
      calendarId: 'team',
      title: 'Review',
      start: '2027-01-04T10:00:00Z',
      attendees: ['ann@example.com'],
    };
    const create = (sendUpdates?: string) =>
      testStep('calendar.create_google_calendar_event', {
        ...event,
        ...(sendUpdates ? { sendUpdates } : {}),
      });

    await create().expect(201);
    await create('none').expect(201);
    expect(toolCalls.map((call) => call.args)).toEqual([
      expect.objectContaining({
        send_updates: true,
        exclude_organizer: true,
        attendees: ['ann@example.com'],
      }),
      expect.objectContaining({
        send_updates: false,
        exclude_organizer: true,
        attendees: ['ann@example.com'],
      }),
    ]);

    toolCalls = [];
    const res = await create('externalOnly').expect(400);
    expect(res.body.detail).toContain('Set Notify guests to "All guests" or "No one"');
    expect(toolCalls).toEqual([]);

    await testStep('calendar.list_calendars', { connectionId: calendarConnId }).expect(201);
    expect(toolCalls).toEqual([{ tool: 'GOOGLECALENDAR_LIST_CALENDARS', args: { max_results: 100 } }]);
  });

  it("(vi) a deleted event's guests may not hear of it, and the run says so unless nobody was to", async () => {
    const event = { connectionId: calendarConnId, calendarId: 'team', eventId: 'e1' };
    const warned = async (settings: object) => {
      const { body } = await testStep('calendar.delete_event', { ...event, ...settings }).expect(201);
      return (body.trace as Array<{ warnings?: string[] }>).flatMap(({ warnings }) => warnings ?? []);
    };
    expect(await warned({})).toEqual([expect.stringContaining('Notify guests was not passed on')]);
    expect(await warned({ sendUpdates: 'none' })).toEqual([]);
    expect(toolCalls).toEqual(
      Array(2).fill({
        tool: 'GOOGLECALENDAR_DELETE_EVENT',
        args: { calendar_id: 'team', event_id: 'e1' },
      }),
    );
  });

  it("(vii) appended text reaches the document's end, and the step answers as with your own credentials", async () => {
    const { body } = await testStep('docs.append_text', {
      connectionId: docsConnId,
      documentId: 'd1',
      text: 'One line',
    }).expect(201);
    expect(toolCalls).toEqual([
      {
        tool: 'GOOGLEDOCS_UPDATE_EXISTING_DOCUMENT',
        args: {
          document_id: 'd1',
          editDocs: [{ insertText: { endOfSegmentLocation: {}, text: 'One line' } }],
        },
      },
    ]);
    expect(body.outputs.step).toEqual({ documentId: 'd1' });

    const untouched = { connectionId: docsConnId, documentId: 'untouched', text: 'One line' };
    const nothing = await testStep('docs.append_text', untouched).expect(201);
    expect(nothing.body.outputs.step).toEqual({ documentId: 'untouched', replies: [] });
  });

  it('(viii) saving a workflow tells of a setting its step would fail by on a one-click account', async () => {
    const step = (id: string, name: string, node_type: string, parameters: object, x: number) => ({
      id,
      name,
      node_type,
      type_version: 1,
      parameters,
      position: { x, y: 0 },
      metadata: {},
    });
    const wire = (source_node_id: string, target_node_id: string) => ({
      id: `${source_node_id}->${target_node_id}`,
      source_node_id,
      source_port: 0,
      target_node_id,
      target_port: 0,
      port_type: 'main',
    });
    const event = { calendarId: 'team', title: 'Review', start: '2027-01-04T10:00:00Z' };
    const invite = { ...event, attendees: '{{trigger.guests}}', sendUpdates: 'externalOnly' };
    const row = { spreadsheetId: 'S', range: 'Sheet1', values: [['x']] };
    const start = step('start', 'Start', 'orchestr:trigger', {}, 0);
    const workflow_json = {
      version: '1.0',
      name: 'one-click settings',
      nodes: [
        { ...start, metadata: { trigger: true } },
        step('invite', 'Invite', 'calendar.create_google_calendar_event', invite, 200),
        step('fix', 'Fix', 'sheets.update_row', row, 400),
      ],
      edges: [wire('start', 'invite'), wire('invite', 'fix')],
      settings: { execution_order: 'v1', extra: {} },
      metadata: {},
    };
    const saved = await asA(http().post('/api/deploy').send({ workflow_json })).expect(201);
    expect(saved.body.warnings).toEqual([
      expect.objectContaining({
        code: 'fails_on_one_click',
        node_id: 'invite',
        message: expect.stringContaining('"Invite" fails when the event has guests. Set Notify guests to'),
      }),
      expect.objectContaining({
        code: 'fails_on_one_click',
        node_id: 'fix',
        message: expect.stringContaining('"Fix" fails. Range must name the sheet and its first cell'),
      }),
    ]);
  });

  it('(ix) a stored Composio key this instance cannot decrypt stops no save, no test run and no page', async () => {
    const say = (text: string) => ({
      version: '1.0',
      name: 'no one-click step',
      nodes: [
        {
          id: 'say',
          name: 'Say',
          node_type: 'text.concat',
          type_version: 1,
          parameters: { texts: [text], separator: '' },
          position: { x: 0, y: 0 },
          metadata: {},
        },
      ],
      edges: [],
      settings: { execution_order: 'v1', extra: {} },
      metadata: {},
    });
    const ofA = `name = 'composio_api_key' AND user_id = '${userA}'`;
    const { rows } = await db.query<{ secret: string }>(`SELECT secret FROM platform_secrets WHERE ${ofA}`);
    const store = (secret: string) =>
      db.query(`UPDATE platform_secrets SET secret = $1 WHERE ${ofA}`, [secret]);
    await store(`${rows[0]!.secret.slice(0, -12)}AAAAAAAAAAA=`);
    try {
      const made = await asA(
        http()
          .post('/api/deploy')
          .send({ workflow_json: say('one') }),
      ).expect(201);
      const at = `/api/workflows/${made.body.workflow_id as string}`;
      const send = (path: string, body: object) => asA(http().post(path).send(body)).expect(201);
      await send(`${at}/branches`, { name: 'lane' });
      const { body: lane } = await asA(http().get(`${at}/branches/lane/head`)).expect(200);
      await send(`${at}/commit`, {
        workflow_ir: say('two'),
        branch: 'lane',
        base_version_id: lane.head.version_id,
      });
      const merged = await send(`${at}/branches/lane/merge`, { target_branch: 'main' });
      expect(merged.body.status).toBe('merged');
      const run = await send('/api/runs/from-ir', { workflow_ir: say('three') });
      expect(run.body.outputs.say).toBe('three');
      await asA(http().get('/api/templates')).expect(200);
    } finally {
      await store(rows[0]!.secret);
    }
  });

  it("(x) an action on PagerDuty's triggers is a step behind the workflow's start, never a second start", async () => {
    const step = (id: string, node_type: string, parameters: object) => ({
      id,
      name: id,
      node_type,
      type_version: 1,
      parameters,
      position: { x: 0, y: 0 },
      metadata: {},
    });
    const act = (id: string, action: string, parameters: object = {}) =>
      step(id, `pagerduty.${action}`, { connectionId: pagerdutyConnId, ...parameters });
    const nodes = [
      step('hook', 'orchestr:webhook', {}),
      act('look', 'get_a_trigger_action', { id: '{{trigger.body.id}}' }),
      act('make', 'create_a_trigger_action'),
      act('change', 'update_a_trigger_action', { id: '{{look.id}}' }),
      act('add', 'add_service_to_incident_workflow_trigger_action', { id: 'T1', service__id: 'S1' }),
    ];
    const edges = nodes.slice(1).map(({ id }, i) => ({
      id: `to-${id}`,
      source_node_id: nodes[i]!.id,
      source_port: 0,
      target_node_id: id,
      target_port: 0,
      port_type: 'main',
    }));
    const workflow_json = {
      version: '1.0',
      name: 'look after triggers',
      nodes,
      edges,
      settings: { execution_order: 'v1', extra: {} },
      metadata: {},
    };
    const saved = await asA(http().post('/api/deploy').send({ workflow_json })).expect(201);
    expect(saved.body.warnings).toEqual([]);

    const run = await asA(
      http()
        .post('/api/runs/from-ir')
        .send({ workflow_ir: workflow_json, trigger_payload: { body: { id: 'T1' } } }),
    ).expect(201);
    expect(Object.keys(run.body.outputs as object)).toEqual(['trigger', 'look', 'make', 'change', 'add']);
    expect(toolCalls).toEqual([
      { tool: 'PAGERDUTY_GET_A_TRIGGER', args: { id: 'T1' } },
      { tool: 'PAGERDUTY_CREATE_A_TRIGGER', args: {} },
      { tool: 'PAGERDUTY_UPDATE_A_TRIGGER', args: { id: 'srv_1' } },
      { tool: 'PAGERDUTY_ADD_SERVICE_TO_INCIDENT_WORKFLOW_TRIGGER', args: { id: 'T1', service__id: 'S1' } },
    ]);
  });

  describe('an emptied field', () => {
    const milestone = { owner: 'acme', repo: 'web', title: 'v2' };

    it('is not sent where the tool takes a number or a fixed choice, and is sent as free text, which clears the field there', async () => {
      const res = await testStep('github.update_a_milestone', {
        connectionId: githubConnId,
        ...milestone,
        milestone_number: 7,
        state: '',
        due_on: '',
      }).expect(201);
      expect(toolCalls).toEqual([
        { tool: 'GITHUB_UPDATE_A_MILESTONE', args: { ...milestone, milestone_number: 7, due_on: '' } },
      ]);
      const entry = (res.body.trace as Array<{ nodeId: string; warnings?: string[] }>).find((t) =>
        t.nodeId.endsWith('step'),
      );
      expect(entry?.warnings ?? []).toEqual([]);
    });

    it.each(['', '  '])('that is required (%j) is a 400 naming it, and no call is made', async (blank) => {
      const res = await testStep('github.update_a_milestone', {
        connectionId: githubConnId,
        ...milestone,
        milestone_number: blank,
      }).expect(400);
      expect(res.body.detail).toContain('missing required input(s): Milestone Number');
      expect(toolCalls).toEqual([]);
    });

    it('is not one of the ids a tool needs at least one of', async () => {
      const res = await testStep('asana.get_team_memberships', {
        connectionId: asanaConnId,
        team: '',
        workspace: '',
      }).expect(400);
      expect(res.body.detail).toContain('provide at least one of: team, workspace, or user');
      expect(toolCalls).toEqual([]);
    });

    it("takes our action's own default, never the tool's", async () => {
      await testStep('gmail.list_messages', { connectionId: gmailConnId, limit: '' }).expect(201);
      expect(toolCalls[0]!.args).toMatchObject({ max_results: 100 });
    });

    it('that is required never becomes a default of the tool, such as the main calendar', async () => {
      const event = { connectionId: calendarConnId, title: 'Review', start: '2027-01-04T10:00:00Z' };
      const res = await testStep('calendar.create_google_calendar_event', {
        ...event,
        calendarId: '',
      }).expect(400);
      expect(res.body.detail).toContain('missing required input(s): Calendar');
      expect(toolCalls).toEqual([]);

      await testStep('calendar.create_google_calendar_event', {
        ...event,
        calendarId: 'team',
        end: '',
      }).expect(201);
      expect(toolCalls[0]!.args).toMatchObject({ calendar_id: 'team', summary: 'Review' });
    });
  });
});
