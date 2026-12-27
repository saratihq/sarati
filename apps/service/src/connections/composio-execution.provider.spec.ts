import { createServer, type Server, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';

import { DomainError } from '../common/domain-error';
import type { EnvConfig } from '../config/env.config';
import { ComposioProvider } from './composio.provider';
import { ComposioExecutionProvider } from './composio-execution.provider';
import type { ComposioUsageService } from '../platform/composio-usage.service';
import { PlatformKeysService } from '../platform/platform-keys.service';
import { composioToolFor, declaredProps } from '../providers/sdk-actions.registry';

const noCharge = { charge: () => Promise.resolve() } as unknown as ComposioUsageService;

/** Any scope will do here — the tests are about behaviour, not about whose key it is. */
const SCOPE = { kind: 'user', userId: '11111111-1111-1111-1111-111111111111' } as const;

/**
 * The Composio execution fallback against a STUBBED Composio (a local server via COMPOSIO_BASE_URL), proving the
 * real HTTP path: tool mapping, prop→argument translation, and the envelope → RunActionResult / step error.
 */
function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch {
        resolve({});
      }
    });
  });
}

// The tool the mapper should resolve `slack.send_channel_message` to, with its real snake_case arg names.
const SEND_TOOL = {
  slug: 'SLACK_SENDS_A_MESSAGE_TO_A_SLACK_CHANNEL',
  name: 'Send message to a channel',
  input_parameters: {
    type: 'object',
    properties: { channel: {}, text: {}, thread_ts: {}, as_user: {} },
  },
};

describe('ComposioExecutionProvider (stubbed Composio)', () => {
  let server: Server;
  let baseUrl: string;
  let provider: ComposioExecutionProvider;
  let executeCalls: Array<{ slug: string; body: Record<string, unknown> }> = [];
  let listToolsCalls = 0;
  // Per-test override of what `tools/execute` returns.
  let executeResponse: { status: number; body: unknown } = {
    status: 200,
    body: { successful: true, data: { ok: true, ts: '1710000000.1' }, error: null },
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'GET' && url.pathname === '/api/v3/tools') {
        listToolsCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items: [SEND_TOOL], next_cursor: null }));
        return;
      }
      const execMatch = url.pathname.match(/^\/api\/v3\/tools\/execute\/(.+)$/);
      if (req.method === 'POST' && execMatch) {
        void readJson(req).then((body) => {
          executeCalls.push({ slug: decodeURIComponent(execMatch[1]!), body });
          res.writeHead(executeResponse.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(executeResponse.body));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const config = {
      get: () => ({ composioBaseUrl: baseUrl }) as Partial<EnvConfig>,
    } as unknown as ConfigService<{ env: EnvConfig }, true>;
    const keys = {
      composioApiKey: () => Promise.resolve('test-key'),
      composioPartition: () => 'project',
    } as unknown as PlatformKeysService;
    const composio = new ComposioProvider({} as DataSource, config, keys, noCharge);
    provider = new ComposioExecutionProvider(composio);
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    executeCalls = [];
    listToolsCalls = 0;
    executeResponse = {
      status: 200,
      body: { successful: true, data: { ok: true, ts: '1710000000.1' }, error: null },
    };
  });

  it('routes by the EXACT slug when the caller supplies the tool — never re-derives it', async () => {
    // The recorded tool is deliberately NOT what the name matcher would pick: it must win,
    // and the tool list must never be fetched.
    const result = await provider.execute({
      scope: SCOPE,
      appSlug: 'slack',
      actionName: 'send_channel_message',
      props: { channel: 'C123', text: 'hi', threadTs: '1.2' },
      connectedAccountId: 'ca__stub',
      userId: 'user-1',
      tool: { slug: 'SLACK_EXACT_SEND', inputProperties: ['channel', 'text', 'thread_ts'] },
    });

    expect(result).toEqual({ output: { ok: true, ts: '1710000000.1' } });
    expect(executeCalls).toHaveLength(1);
    expect(executeCalls[0]!.slug).toBe('SLACK_EXACT_SEND'); // exact, not the matched SEND_TOOL
    expect(listToolsCalls).toBe(0); // no name matching — the slug is authoritative
    expect(executeCalls[0]!.body.arguments).toEqual({ channel: 'C123', text: 'hi', thread_ts: '1.2' });
  });

  it('maps the action to a tool, translates props → snake_case args, returns the data', async () => {
    const result = await provider.execute({
      scope: SCOPE,
      appSlug: 'slack',
      actionName: 'send_channel_message',
      props: { channel: 'C123', text: 'hello', threadTs: '1710304378.4', sendAsBot: true },
      connectedAccountId: 'ca__stub',
      userId: 'user-1',
    });

    expect(result.output).toEqual({ ok: true, ts: '1710000000.1' });
    expect(executeCalls).toHaveLength(1);
    const call = executeCalls[0]!;
    expect(call.slug).toBe('SLACK_SENDS_A_MESSAGE_TO_A_SLACK_CHANNEL');
    // camelCase → snake_case; the required managed-execute fields are present.
    expect(call.body).toMatchObject({
      connected_account_id: 'ca__stub',
      user_id: 'user-1',
      arguments: { channel: 'C123', text: 'hello', thread_ts: '1710304378.4' },
    });
    // sendAsBot has no tool counterpart (tool wants as_user) → dropped, not sent…
    expect((call.body.arguments as Record<string, unknown>).sendAsBot).toBeUndefined();
    // …and the drop is surfaced on the honesty channel, not silent.
    expect(result.warnings).toEqual([
      'Input "Send As Bot" has no matching argument on SLACK_SENDS_A_MESSAGE_TO_A_SLACK_CHANNEL and was ignored.',
    ]);
  });

  it('names the reason in the data when a failed tool gives no error text', async () => {
    executeResponse = {
      status: 200,
      body: { successful: false, data: { message: '403 Forbidden' }, error: null },
    };
    await expect(
      provider.execute({
        scope: SCOPE,
        appSlug: 'slack',
        actionName: 'send_channel_message',
        props: { channel: 'C123', text: 'x' },
        connectedAccountId: 'ca__stub',
        userId: 'user-1',
      }),
    ).rejects.toThrow('403 Forbidden');
  });

  it('turns a ran-but-failed tool into a structured step error (not a 500)', async () => {
    executeResponse = {
      status: 200,
      body: { successful: false, data: {}, error: 'channel_not_found' },
    };
    await expect(
      provider.execute({
        scope: SCOPE,
        appSlug: 'slack',
        actionName: 'send_channel_message',
        props: { channel: 'bad', text: 'x' },
        connectedAccountId: 'ca__stub',
        userId: 'user-1',
      }),
    ).rejects.toMatchObject({
      constructor: DomainError,
      status: 422,
      message: expect.stringContaining('channel_not_found'),
    });
  });

  it('says in plain words that a one-click post was refused for the channel, with the code in the details', async () => {
    executeResponse = {
      status: 200,
      body: { successful: true, data: { ok: false, error: 'not_in_channel' }, error: null },
    };
    const post = provider.execute({
      scope: SCOPE,
      appSlug: 'slack',
      actionName: 'send_channel_message',
      props: { channel: 'C123', text: 'x' },
      connectedAccountId: 'ca__stub',
      userId: 'user-1',
    });
    await expect(post).rejects.toMatchObject({
      status: 422,
      message:
        "slack.send_channel_message failed: The Slack account this step uses isn't in that channel, so nothing was posted. Join the channel with that account, then run this again.",
      details: { code: 'refused_by_app', app_code: 'not_in_channel' },
    });
  });

  it('rejects an action with no equivalent managed tool as a 400 DomainError', async () => {
    await expect(
      provider.execute({
        scope: SCOPE,
        appSlug: 'slack',
        actionName: 'teleport_widget',
        props: {},
        connectedAccountId: 'ca__stub',
        userId: 'user-1',
      }),
    ).rejects.toMatchObject({ constructor: DomainError, status: 400 });
    expect(executeCalls).toHaveLength(0); // never attempted execution
  });

  // ── Curated override, ADDITIVE merge: the override targets the SAME tool the catalog records,
  //    so the base translation runs first and the SDK-name overlay lands on top. Either naming maps. ──
  const GMAIL_SEND = {
    slug: 'GMAIL_SEND_EMAIL',
    inputProperties: ['recipient_email', 'subject', 'body', 'cc', 'bcc', 'is_html'],
    inputTypes: { cc: 'array', bcc: 'array', is_html: 'boolean' },
    required: ['recipient_email', 'body'],
  };
  const gmailArgs = (): Record<string, unknown> => executeCalls[0]!.body.arguments as Record<string, unknown>;

  it('maps a Composio-NAME payload (recipient_email) straight through the base translation', async () => {
    await provider.execute({
      scope: SCOPE,
      appSlug: 'gmail',
      actionName: 'send_email',
      props: { recipient_email: 'to@x.com', subject: 'hi', body: 'yo' },
      connectedAccountId: 'ca__stub',
      userId: 'user-1',
      tool: GMAIL_SEND,
    });
    expect(executeCalls[0]!.slug).toBe('GMAIL_SEND_EMAIL');
    expect(gmailArgs()).toMatchObject({ recipient_email: 'to@x.com', subject: 'hi', body: 'yo' });
  });

  it('maps an SDK-NAME payload (to) via the override overlay to recipient_email', async () => {
    await provider.execute({
      scope: SCOPE,
      appSlug: 'gmail',
      actionName: 'send_email',
      props: { to: 'to@x.com', subject: 'hi', body: 'yo' },
      connectedAccountId: 'ca__stub',
      userId: 'user-1',
      tool: GMAIL_SEND,
    });
    expect(gmailArgs().recipient_email).toBe('to@x.com');
    expect(gmailArgs().to).toBeUndefined(); // the SDK alias never reaches Composio
  });

  it("the override overlay wins on conflict — the SDK's cc array beats a raw base string", async () => {
    await provider.execute({
      scope: SCOPE,
      appSlug: 'gmail',
      actionName: 'send_email',
      // `cc` supplied SDK-style as a comma string; the override's emailList splits it,
      // and the overlay wins over whatever the base produced for the same arg.
      props: { to: 'to@x.com', body: 'yo', cc: 'a@x.com, b@y.com' },
      connectedAccountId: 'ca__stub',
      userId: 'user-1',
      tool: GMAIL_SEND,
    });
    expect(gmailArgs().recipient_email).toBe('to@x.com');
    expect(gmailArgs().cc).toEqual(['a@x.com', 'b@y.com']);
  });

  // ── Curated override, RETARGET — must NOT be base-merged ──
  it('does NOT base-merge an override that RETARGETS a different tool (calendar.update_event)', async () => {
    // The override deliberately retargets PATCH_EVENT; merging a base built from UPDATE_EVENT's args
    // would smuggle the wrong tool's arguments, so only the overlay reaches Composio.
    await provider.execute({
      scope: SCOPE,
      appSlug: 'calendar',
      actionName: 'update_event',
      props: {
        calendarId: 'primary',
        eventId: 'ev1',
        title: 'New title',
        start: '2026-01-01T10:00:00Z',
        end: '2026-01-01T11:00:00Z',
      },
      connectedAccountId: 'ca__stub',
      userId: 'user-1',
      tool: {
        slug: 'GOOGLECALENDAR_UPDATE_EVENT',
        inputProperties: ['event_id', 'start_datetime', 'summary'],
        required: ['event_id', 'start_datetime'],
      },
    });
    expect(executeCalls[0]!.slug).toBe('GOOGLECALENDAR_PATCH_EVENT');
    expect(gmailArgs()).toEqual({
      calendar_id: 'primary',
      event_id: 'ev1',
      summary: 'New title',
      start_time: '2026-01-01T10:00:00Z',
      end_time: '2026-01-01T11:00:00Z',
    });
    // The wrong tool's arg never leaks in, and the retarget is NOT blocked by its required flags.
    expect(gmailArgs().start_datetime).toBeUndefined();
  });

  // ── Pre-flight required validation — a clean 400 before Composio ──
  it('throws a clean 400 listing the missing required inputs BEFORE calling Composio', async () => {
    await expect(
      provider.execute({
        scope: SCOPE,
        appSlug: 'gmail',
        actionName: 'send_email',
        props: { subject: 'only a subject' }, // no recipient_email, no body
        connectedAccountId: 'ca__stub',
        userId: 'user-1',
        tool: GMAIL_SEND,
      }),
    ).rejects.toMatchObject({
      constructor: DomainError,
      status: 400,
      message: expect.stringContaining('missing required input(s): To, Body'),
    });
    expect(executeCalls).toHaveLength(0); // never burned a Composio call
  });

  it('checks what an ordinary tool requires, and names it', async () => {
    const run = (props: Record<string, unknown>) =>
      provider.execute({
        scope: SCOPE,
        appSlug: 'github',
        actionName: 'update_a_milestone',
        props,
        connectedAccountId: 'ca_1',
        userId: 'u1',
        tool: composioToolFor('github.update_a_milestone'),
      });
    await expect(run({ owner: 'acme', repo: 'web', milestone_number: '' })).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/missing required input\(s\): Milestone Number$/),
    });
    expect(executeCalls).toHaveLength(0);
  });

  it('refuses to leave a frozen-clock argument to the tool — a clean 400 naming them, before any call', async () => {
    const eventsList = {
      slug: 'GOOGLESUPER_EVENTS_LIST',
      inputProperties: ['calendarId', 'timeMin', 'timeMax', 'maxResults'],
      required: ['calendarId'],
    };
    await expect(
      provider.execute({
        scope: SCOPE,
        appSlug: 'googlesuper',
        actionName: 'events_list',
        props: { calendarId: 'primary', timeMin: '2026-09-01T00:00:00Z' },
        connectedAccountId: 'ca_1',
        userId: 'u1',
        tool: eventsList,
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining(
        'set "Time Max" — left empty, the provider fills in a fixed past date',
      ),
    });
    await expect(
      provider.execute({
        scope: SCOPE,
        appSlug: 'googlesuper',
        actionName: 'events_list',
        props: { calendarId: 'primary', timeMin: '2026-09-01T00:00:00Z', timeMax: '' },
        connectedAccountId: 'ca_1',
        userId: 'u1',
        tool: eventsList,
      }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('set "Time Max"') });
    expect(executeCalls).toHaveLength(0);

    await provider.execute({
      scope: SCOPE,
      appSlug: 'googlesuper',
      actionName: 'events_list',
      props: { calendarId: 'primary', timeMin: '2026-09-01T00:00:00Z', timeMax: '2026-10-01T00:00:00Z' },
      connectedAccountId: 'ca_1',
      userId: 'u1',
      tool: eventsList,
    });
    expect(executeCalls).toHaveLength(1);
  });

  it("an override maps the SDK action's declared defaults — the props its own rail would run with", async () => {
    const run = async (actionName: string, props: Record<string, unknown>) => {
      executeCalls = [];
      const [appSlug, name] = actionName.split('.') as [string, string];
      await provider.execute({
        scope: SCOPE,
        appSlug,
        actionName: name,
        props,
        connectedAccountId: 'ca_1',
        userId: 'u1',
      });
      return executeCalls[0]!.body.arguments as Record<string, unknown>;
    };
    // Left unset, the tool's own page size is 1; the SDK action's is 100 and 10.
    expect(await run('gmail.list_messages', {})).toEqual({ max_results: 100, ids_only: true });
    expect(await run('gmail.gmail_search_mail', { subject: 'invoice' })).toEqual({
      query: 'subject:invoice',
      max_results: 10,
      ids_only: true,
    });
    expect((await run('calendar.google_calendar_get_events', { calendarId: 'primary' })).maxResults).toBe(
      250,
    );
    // A value the user set always wins over the declared default, and an explicit null is an unset prop.
    expect((await run('gmail.list_messages', { limit: 7 })).max_results).toBe(7);
    expect((await run('gmail.list_messages', { limit: null })).max_results).toBe(100);
    // So is an emptied number, date, choice or JSON field; emptied text is a value.
    expect((await run('gmail.list_messages', { limit: '' })).max_results).toBe(100);
    expect(
      await run('calendar.update_event', { calendarId: 'c1', eventId: 'e1', start: '', description: '' }),
    ).toEqual({ calendar_id: 'c1', event_id: 'e1', description: '' });
    expect(await run('docs.create_document', { title: 'Notes' })).toEqual({ title: 'Notes', text: '' });
  });

  it.each([
    ['gmail.gmail_get_mail', 'messageId'],
    ['gmail.create_draft', 'body, subject, to'],
    ['sheets.create_spreadsheet', 'title'],
    ['sheets.read_range', 'spreadsheetId'],
    ['sheets.insert_row', 'range, values, spreadsheetId'],
    ['sheets.update_row', 'values, range, spreadsheetId'],
    ['sheets.list_sheets', 'spreadsheetId'],
    ['sheets.clear_sheet', 'range, spreadsheetId'],
    ['docs.read_document', 'documentId'],
    ['calendar.create_google_calendar_event', 'start'],
    ['calendar.google_calendar_get_events', 'calendarId'],
    ['calendar.update_event', 'eventId, calendarId'],
    ['drive.get_file', 'fileId'],
  ])(
    '%s without what its tool requires is a 400 naming our own fields (%s) as the editor does, before any call',
    async (type, fields) => {
      const [appSlug, actionName] = type.split('.') as [string, string];
      const run = (props: Record<string, unknown>) =>
        provider.execute({
          scope: SCOPE,
          appSlug,
          actionName,
          props,
          connectedAccountId: 'ca_1',
          userId: 'u1',
        });
      const refusal = await run({}).catch((err: DomainError) => err);
      expect(refusal).toMatchObject({ status: 400 });
      const named = /missing required input\(s\): ([^;]*)/
        .exec((refusal as DomainError).message)![1]!
        .split(', ');
      const own = fields.split(', ').map((field) => declaredProps(type).get(field)!.label);
      expect(named.sort()).toEqual(own.sort());
      expect(executeCalls).toHaveLength(0);

      const nulls = Object.fromEntries(fields.split(', ').map((name) => [name, null]));
      await expect(run(nulls)).rejects.toMatchObject({ message: (refusal as DomainError).message });

      // With only those filled in, the step runs: nothing else is demanded of one that works today.
      const filled = Object.fromEntries(
        fields.split(', ').map((name) => [name, name === 'values' ? [['1']] : 'Sheet1!A1']),
      );
      await run(filled);
      expect(executeCalls).toHaveLength(1);
    },
  );

  const notRows = 'Values must be a list of rows, such as [["Ann", 3], ["Ben", 5]]';
  it.each([
    ['insert_row', { spreadsheetId: '', values: '  ' }, 'missing required input(s): Spreadsheet, Values'],
    ['update_row', { range: '' }, 'missing required input(s): Range'],
    ['update_row', { range: '', values: [] }, 'missing required input(s): Values, Range'],
    ['insert_row', { values: 'a,b' }, notRows],
    ['update_row', { values: '{"a":1}' }, notRows],
    ['insert_row', { values: { a: 1 } }, notRows],
  ])(
    'sheets.%s with %j is a 400 naming the field, whatever the tool would fill in',
    async (actionName, props, message) => {
      await expect(
        provider.execute({
          scope: SCOPE,
          appSlug: 'sheets',
          actionName,
          props: { spreadsheetId: 's1', range: 'Sheet1!A1', values: [['a']], ...props },
          connectedAccountId: 'ca_1',
          userId: 'u1',
        }),
      ).rejects.toMatchObject({ status: 400, message: expect.stringContaining(message) });
      expect(executeCalls).toHaveLength(0);
    },
  );

  it('calendar.google_calendar_get_events with no bounds still sends both, so the tool fills in neither', async () => {
    await provider.execute({
      scope: SCOPE,
      appSlug: 'calendar',
      actionName: 'google_calendar_get_events',
      props: { calendarId: 'primary' },
      connectedAccountId: 'ca_1',
      userId: 'u1',
    });
    expect(executeCalls).toHaveLength(1);
    expect(executeCalls[0]!.slug).toBe('GOOGLECALENDAR_EVENTS_LIST');
    expect(executeCalls[0]!.body.arguments).toMatchObject({
      timeMin: '1970-01-01T00:00:00Z',
      timeMax: '9999-12-31T23:59:59Z',
      singleEvents: true,
      orderBy: 'startTime',
    });
  });

  it('enforces the curated one-of table (asana team/workspace/user) with a clean 400', async () => {
    await expect(
      provider.execute({
        scope: SCOPE,
        appSlug: 'asana',
        actionName: 'get_team_memberships',
        props: {}, // none of team/workspace/user → a bare call Composio under-declares
        connectedAccountId: 'ca__stub',
        userId: 'user-1',
        tool: {
          slug: 'ASANA_GET_TEAM_MEMBERSHIPS',
          inputProperties: ['team', 'workspace', 'user', 'opt_fields'],
          required: [],
        },
      }),
    ).rejects.toMatchObject({
      constructor: DomainError,
      status: 400,
      message: expect.stringContaining('provide at least one of: team, workspace, or user'),
    });
    expect(executeCalls).toHaveLength(0);
  });

  it('passes the one-of pre-flight once any member is present, and coerces a JSON-string array param', async () => {
    await provider.execute({
      scope: SCOPE,
      appSlug: 'asana',
      actionName: 'get_team_memberships',
      props: { team: 't1', opt_fields: '["name","email"]' },
      connectedAccountId: 'ca__stub',
      userId: 'user-1',
      tool: {
        slug: 'ASANA_GET_TEAM_MEMBERSHIPS',
        inputProperties: ['team', 'workspace', 'user', 'opt_fields'],
        inputTypes: { opt_fields: 'array' },
        required: [],
      },
    });
    expect(executeCalls).toHaveLength(1);
    const args = executeCalls[0]!.body.arguments as Record<string, unknown>;
    expect(args.team).toBe('t1');
    expect(args.opt_fields).toEqual(['name', 'email']); // string → array (P0.4c)
  });

  // ── Warnings channel — non-fatal honesty notes ──
  it('surfaces a genuinely-unmapped prop as a warning (override path), but never a rescued SDK alias', async () => {
    const result = await provider.execute({
      scope: SCOPE,
      appSlug: 'gmail',
      actionName: 'send_email',
      // `to` is rescued by the overlay (→ recipient_email); `bogusField` is genuinely unknown.
      props: { to: 'to@x.com', body: 'yo', bogusField: 'x' },
      connectedAccountId: 'ca__stub',
      userId: 'user-1',
      tool: GMAIL_SEND,
    });
    // `to` was rescued, not dropped, so nothing is said of it.
    expect(result.warnings).toEqual([
      'Input "Bogus Field" has no matching argument on GMAIL_SEND_EMAIL and was ignored.',
    ]);
  });

  it('surfaces a coercion skip as a soft warning (value left a string against a declared type)', async () => {
    const result = await provider.execute({
      scope: SCOPE,
      appSlug: 'asana',
      actionName: 'get_team_memberships',
      props: { team: 't1', opt_fields: 'name' }, // not JSON → stays a string against declared array
      connectedAccountId: 'ca__stub',
      userId: 'user-1',
      tool: {
        slug: 'ASANA_GET_TEAM_MEMBERSHIPS',
        inputProperties: ['team', 'opt_fields'],
        inputTypes: { opt_fields: 'array' },
        required: [],
      },
    });
    expect(result.warnings).toEqual([
      `Input "Opt Fields" couldn't be converted to its declared type; ASANA_GET_TEAM_MEMBERSHIPS may reject it.`,
    ]);
  });

  it('says nothing of a list it sends properly, such as addresses in Cc and Bcc parted by commas', async () => {
    const result = await provider.execute({
      scope: SCOPE,
      appSlug: 'gmail',
      actionName: 'send_email',
      props: { to: 'to@x.com', subject: 'S', body: 'yo', cc: 'a@x.com, b@y.com', bcc: 'c@x.com' },
      connectedAccountId: 'ca__stub',
      userId: 'user-1',
      tool: composioToolFor('gmail.send_email')!,
    });
    expect(gmailArgs()).toMatchObject({ cc: ['a@x.com', 'b@y.com'], bcc: ['c@x.com'] });
    expect(result.warnings).toBeUndefined();
  });

  it('still says it of a field that only the tool knows, and which goes out as it was written', async () => {
    const result = await provider.execute({
      scope: SCOPE,
      appSlug: 'gmail',
      actionName: 'send_email',
      props: { to: 'to@x.com', subject: 'S', body: 'yo', cc: 'a@x.com', is_html: 'abc' },
      connectedAccountId: 'ca__stub',
      userId: 'user-1',
      tool: composioToolFor('gmail.send_email')!,
    });
    expect(gmailArgs().is_html).toBe('abc');
    expect(result.warnings).toEqual([
      `Input "Is HTML" couldn't be converted to its declared type; GMAIL_SEND_EMAIL may reject it.`,
    ]);
  });

  it('says that the guests of a deleted event may not hear of it, unless nobody was to', async () => {
    const deleting = async (props: Record<string, unknown>, named = true) => {
      const { warnings } = await provider.execute({
        scope: SCOPE,
        appSlug: 'calendar',
        actionName: 'delete_event',
        props: { calendarId: 'c1', eventId: 'e1', ...props },
        connectedAccountId: 'ca__stub',
        userId: 'user-1',
        tool: named ? composioToolFor('calendar.delete_event') : undefined,
      });
      return warnings;
    };
    const lost = [expect.stringContaining('Notify guests was not passed on')];
    expect(await deleting({})).toEqual(lost);
    expect(await deleting({}, false)).toEqual(lost);
    for (const sendUpdates of ['', 'all', 'externalOnly']) {
      expect(await deleting({ sendUpdates })).toEqual(lost);
    }
    expect(await deleting({ sendUpdates: 'none' })).toBeUndefined();
    expect(executeCalls.map(({ slug }) => slug)).toEqual(Array(6).fill('GOOGLECALENDAR_DELETE_EVENT'));
    expect(gmailArgs()).toEqual({ calendar_id: 'c1', event_id: 'e1' });
  });

  it('a clean run carries no warnings field', async () => {
    const result = await provider.execute({
      scope: SCOPE,
      appSlug: 'gmail',
      actionName: 'send_email',
      props: { recipient_email: 'to@x.com', body: 'yo' },
      connectedAccountId: 'ca__stub',
      userId: 'user-1',
      tool: GMAIL_SEND,
    });
    expect(result.warnings).toBeUndefined();
  });
});
