import { readFileSync } from 'node:fs';

import { actions, createDirectAuth, HttpClient } from '@sarati/actions-sdk';
import type { HttpMethod, HttpResponse, RequestOptions } from '@sarati/actions-sdk';

import { dataFile } from '../generation/data-dir';
import {
  composioToolFor,
  declaredProps,
  frozenClockArguments,
  sdkAction,
} from '../providers/sdk-actions.registry';
import { directOverride, directOverrideTypes } from './composio-direct-overrides';
import { fillDeclared } from './composio-tool-mapping';
import { COMPOSIO_DIRECT_APPS } from './managed-app-rails';
import { toComposioSlug } from './managed-connections.service';

interface CatalogTool {
  slug: string;
  params: Record<string, { required?: boolean }>;
}

/** The prebuilt Composio catalog, re-keyed by TOOL SLUG (the projection's inverse). */
function catalogTools(): Map<string, CatalogTool> {
  const path = dataFile(__dirname, 'composio_catalog.json');
  expect(path).not.toBeNull();
  const rows = JSON.parse(readFileSync(path!, 'utf8')) as Array<Record<string, unknown>>;
  const tools = new Map<string, CatalogTool>();
  for (const row of rows) {
    const type = String(row.type);
    const dot = type.indexOf('.');
    if (dot <= 0) continue;
    const app = type.slice(0, dot);
    const slug = `${toComposioSlug(app)}_${type.slice(dot + 1)}`.toUpperCase();
    tools.set(slug, { slug, params: (row.parameters ?? {}) as CatalogTool['params'] });
  }
  return tools;
}

/** A plausible sample value per SDK prop type (enough to exercise the mappers). */
function sampleValue(type: string, name: string): unknown {
  if (type === 'NUMBER') return 5;
  if (type === 'DATE_TIME') return '2026-07-12T10:00:00Z';
  if (type === 'JSON') return name === 'values' ? [['a', 'b']] : ['a@example.com'];
  if (name === 'range') return 'Sheet1!A2:C2';
  if (name === 'sendUpdates') return 'all';
  return 'x';
}

describe('composio-direct-overrides — catalog consistency', () => {
  const tools = catalogTools();

  it('covers only COMPOSIO_DIRECT apps, and only types the SDK actually ships', () => {
    const sdkTypes = new Set(actions.catalogActions.map((a) => a.type));
    for (const type of directOverrideTypes()) {
      expect(COMPOSIO_DIRECT_APPS.has(type.slice(0, type.indexOf('.')))).toBe(true);
      expect(sdkTypes.has(type)).toBe(true);
    }
  });

  it('every override names a real catalog tool, maps only real arguments, and satisfies the required ones', () => {
    for (const type of directOverrideTypes()) {
      const override = directOverride(type);
      if (!override) continue; // null = deliberately unsupported

      const tool = tools.get(override.toolSlug);
      expect(tool).toBeDefined(); // the pinned slug exists in the built catalog

      // Sample props: every prop of OUR action filled with a plausible value.
      const action = actions.catalogActions.find((a) => a.type === type)!;
      const manifest = action.toManifest();
      const props: Record<string, unknown> = {};
      for (const [name, prop] of Object.entries(manifest.props)) {
        props[name] = sampleValue(prop.type, name);
      }

      const args = override.toArguments(props);
      const paramNames = new Set(Object.keys(tool!.params));
      for (const key of Object.keys(args)) {
        expect(paramNames.has(key)).toBe(true); // no invented argument names
      }
      for (const [name, param] of Object.entries(tool!.params)) {
        if (param.required && name !== 'user_id') {
          expect(Object.keys(args)).toContain(name); // required args all covered
        }
      }
    }
  });

  it('no override leaves a frozen-clock default to the tool, even with every optional prop unset', () => {
    for (const type of directOverrideTypes()) {
      const override = directOverride(type);
      if (!override) continue;
      const sent = new Set(Object.keys(override.toArguments({})));
      const leftToTool = frozenClockArguments(override.toolSlug).filter((name) => !sent.has(name));
      expect({ type, leftToTool }).toEqual({ type, leftToTool: [] });
    }
  });

  // Each was compared with the SDK action's request; a new or changed one here is sent by us, or compared too.
  it("leaves to the tools only the defaults that are the SDK action's own values", () => {
    const leftToTool: Record<string, Record<string, unknown>> = {};
    for (const { type } of actions.catalogActions) {
      const override = directOverride(type);
      if (!COMPOSIO_DIRECT_APPS.has(type.slice(0, type.indexOf('.'))) || override === null) continue;
      const slug = override?.toolSlug ?? composioToolFor(type)!.slug;
      const sent = override?.toArguments(fillDeclared({}, declaredProps(type)).props) ?? {};
      const defaults = Object.entries(tools.get(slug)!.params as Record<string, { default?: unknown }>)
        .filter(([name, param]) => !(name in sent) && (param.default ?? null) !== null)
        .map(([name, param]) => [name, param.default]);
      if (defaults.length > 0) leftToTool[type] = Object.fromEntries(defaults);
    }
    const me = { user_id: 'me' };
    const plainMail = { ...me, is_html: false, extra_recipients: [], cc: [], bcc: [] };
    // The last two say how much of a message to fetch, and we ask for ids only.
    const listing = { ...me, include_spam_trash: false, include_payload: true, verbose: true };
    expect(leftToTool).toEqual({
      'gmail.get_profile': me,
      'gmail.list_messages': listing,
      'gmail.gmail_search_mail': listing,
      'gmail.gmail_get_mail': me,
      'gmail.send_email': plainMail,
      'gmail.list_labels': me,
      'gmail.create_draft': plainMail,
      'sheets.update_row': { includeValuesInResponse: false },
      'calendar.create_google_calendar_event': {
        calendar_id: 'primary', // our field is required
        eventType: 'default',
        event_duration_hour: 0,
        event_duration_minutes: 30, // no end: the SDK action ends the event 30 minutes after its start
        guests_can_modify: false,
        transparency: 'opaque',
        visibility: 'default',
      },
      'calendar.delete_event': { calendar_id: 'primary' }, // our field is required
      'calendar.list_calendars': { show_deleted: false, show_hidden: false },
    });
  });

  // Known and different: a field listed here does nothing on a managed connection.
  it('leaves out only these fields of ours', () => {
    const leftOut: Record<string, string[]> = {};
    for (const type of directOverrideTypes()) {
      const override = directOverride(type);
      if (!override) continue;
      const { props } = actions.catalogActions.find((a) => a.type === type)!.toManifest();
      const filled = Object.fromEntries(
        Object.entries(props).map(([name, prop]) => [name, sampleValue(prop.type, name)]),
      );
      const sent = (settings: object): string => JSON.stringify(override.toArguments({ ...settings }));
      const names = Object.keys(props).filter((name) => {
        const set = name === 'sendUpdates' ? { ...filled, sendUpdates: 'none' } : filled;
        return sent(set) === sent({ ...set, [name]: undefined });
      });
      if (names.length > 0) leftOut[type] = names;
    }
    expect(leftOut).toEqual({
      'calendar.delete_event': ['sendUpdates'], // the tool has no argument for it; the run says so
      'calendar.update_event': ['sendUpdates'],
    });
  });

  it('marks the known-unmappable actions as unsupported (never a silently wrong tool)', () => {
    expect(directOverride('calendar.google_calendar_get_event_by_id')).toBeNull();
    expect(directOverride('slack.listUsers')).toBeUndefined(); // non-direct apps stay on the matcher
  });
});

describe('composio-direct-overrides — argument mapping', () => {
  it('gmail.send_email: to → recipient_email; comma lists become address arrays', () => {
    const args = directOverride('gmail.send_email')!.toArguments({
      to: 'a@x.com',
      subject: 's',
      body: 'b',
      cc: 'c1@x.com, c2@x.com',
      bcc: '',
    });
    expect(args).toEqual({
      recipient_email: 'a@x.com',
      subject: 's',
      body: 'b',
      cc: ['c1@x.com', 'c2@x.com'],
    });
  });

  it('gmail.gmail_search_mail: composes the SDK query grammar; the label id rides label_ids', () => {
    const args = directOverride('gmail.gmail_search_mail')!.toArguments({
      from: 'boss@corp.com',
      subject: 'quarterly report',
      query: 'is:unread',
      label: 'Label_42',
      max: 10,
    });
    expect(args).toEqual({
      query: 'from:boss@corp.com subject:"quarterly report" is:unread',
      label_ids: ['Label_42'],
      max_results: 10,
      ids_only: true,
    });
  });

  it('gmail.list_messages: labelIds multi-select and limit map to label_ids / max_results', () => {
    expect(
      directOverride('gmail.list_messages')!.toArguments({ labelIds: ['INBOX', 'UNREAD'], limit: 7 }),
    ).toEqual({ label_ids: ['INBOX', 'UNREAD'], max_results: 7, ids_only: true });
  });

  it('sheets.read_range wraps the single range; sheets.update_row parses A1 into sheet + first cell', () => {
    expect(
      directOverride('sheets.read_range')!.toArguments({ spreadsheetId: 'S', range: 'Tab!A1:B2' }),
    ).toEqual({ spreadsheet_id: 'S', ranges: ['Tab!A1:B2'] });
    expect(
      directOverride('sheets.update_row')!.toArguments({
        spreadsheetId: 'S',
        range: "'My Tab'!B2:C3",
        values: ['x', 'y'], // a flat row becomes one-row 2D
      }),
    ).toEqual({
      spreadsheet_id: 'S',
      sheet_name: 'My Tab',
      first_cell_location: 'B2',
      values: [['x', 'y']],
      valueInputOption: 'USER_ENTERED',
    });
  });

  it('calendar.create_google_calendar_event derives the duration args from start/end', () => {
    const args = directOverride('calendar.create_google_calendar_event')!.toArguments({
      calendarId: 'primary',
      title: 'Standup',
      start: '2026-07-12T10:00:00Z',
      end: '2026-07-12T11:30:00Z',
    });
    expect(args).toEqual({
      calendar_id: 'primary',
      summary: 'Standup',
      start_datetime: '2026-07-12T10:00:00Z',
      event_duration_hour: 1,
      event_duration_minutes: 30,
      exclude_organizer: true,
      send_updates: true,
    });
    // No end → no duration args (the tool's default applies).
    const noEnd = directOverride('calendar.create_google_calendar_event')!.toArguments({
      calendarId: 'primary',
      title: 'S',
      start: '2026-07-12T10:00:00Z',
    });
    expect(noEnd).not.toHaveProperty('event_duration_hour');
  });

  it('calendar.create_google_calendar_event refuses an end the tool would replace with a length of its own', () => {
    const lasting = (end: string) =>
      directOverride('calendar.create_google_calendar_event')!.toArguments({
        calendarId: 'primary',
        title: 'S',
        start: '2026-07-12T10:00:00Z',
        end,
      });
    expect(lasting('2026-07-12T10:00:00Z')).toMatchObject({
      event_duration_hour: 0,
      event_duration_minutes: 0,
    });
    expect(() => lasting('2026-07-12T09:00:00Z')).toThrow('End must not be before Start');
    expect(() => lasting('tomorrow')).toThrow('End must be a date and time');
  });

  it('calendar.create_google_calendar_event invites and emails whom the SDK action would', async () => {
    const type = 'calendar.create_google_calendar_event';
    const event = { calendarId: 'primary', title: 'S', start: '2026-07-12T10:00:00Z' };
    const guests = ['ann@example.com', { email: 'ben@example.com' }];
    for (const [sendUpdates, emailed] of [
      ['all', true],
      ['none', false],
    ] as const) {
      const sdk = await sdkRequest(type, { ...event, attendees: guests, sendUpdates });
      expect(sdk.query).toEqual({ sendUpdates });
      expect(sdk.body).toMatchObject({
        attendees: [{ email: 'ann@example.com' }, { email: 'ben@example.com' }],
      });
      expect(directOverride(type)!.toArguments({ ...event, attendees: guests, sendUpdates })).toMatchObject({
        attendees: ['ann@example.com', 'ben@example.com'],
        exclude_organizer: true,
        send_updates: emailed,
      });
    }
  });

  it('calendar.create_google_calendar_event refuses to email only some guests, which the tool cannot, unless there are none', () => {
    const create = (props: Record<string, unknown>) =>
      directOverride('calendar.create_google_calendar_event')!.toArguments({
        calendarId: 'primary',
        title: 'S',
        start: '2026-07-12T10:00:00Z',
        sendUpdates: 'externalOnly',
        ...props,
      });
    const { label } = declaredProps('calendar.create_google_calendar_event').get('sendUpdates')!;
    expect(() => create({ attendees: ['ann@example.com'] })).toThrow(`Set ${label} to`);
    for (const attendees of [undefined, null, [], '', '[]']) {
      expect(create({ attendees })).not.toHaveProperty('attendees');
    }
  });

  it('calendar.create_google_calendar_event takes guests written as text, and refuses what is no list of addresses', () => {
    const guestsOf = (attendees: unknown) =>
      directOverride('calendar.create_google_calendar_event')!.toArguments({ attendees }).attendees;
    expect(guestsOf('["ann@example.com", {"email": "ben@example.com"}]')).toEqual([
      'ann@example.com',
      'ben@example.com',
    ]);
    expect(guestsOf('ann@example.com, ben@example.com')).toEqual(['ann@example.com', 'ben@example.com']);
    for (const wrong of [{ email: 'ann@example.com' }, [7], [{ name: 'Ann' }]]) {
      expect(() => guestsOf(wrong)).toThrow('Attendees must be a list of email addresses');
    }
  });

  it("docs.append_text hands the tool the SDK action's own edit, which finds the document's end itself", async () => {
    const props = { documentId: 'd1', text: 'One line\n' };
    const append = directOverride('docs.append_text')!;
    const { body } = await sdkRequest('docs.append_text', props);
    expect(append.toArguments(props)).toEqual({
      document_id: 'd1',
      editDocs: (body as { requests: unknown[] }).requests,
    });
    expect(append.toArguments({ documentId: 'd1' })).toEqual({ document_id: 'd1' });
    await expect(sdkRequest('docs.append_text', { ...props, text: 5 })).rejects.toThrow('must be a string');
    expect(() => append.toArguments({ ...props, text: 5 })).toThrow(
      'Text must be text, not a number or a list',
    );
  });

  it("calendar.list_calendars asks for Google's own page of 100, not the tool's 10", async () => {
    expect((await sdkRequest('calendar.list_calendars', {})).query).toBeUndefined();
    expect(directOverride('calendar.list_calendars')!.toArguments({})).toEqual({ max_results: 100 });
  });

  it('sheets.update_row refuses a range without a cell, where the tool would add rows instead of overwriting', () => {
    const update = (range: string) =>
      directOverride('sheets.update_row')!.toArguments({ spreadsheetId: 'S', range, values: [['x']] });
    for (const range of [
      'Sheet1',
      'Sheet1!',
      'A2:C2',
      '!A2',
      'Sheet1!A:C',
      'Sheet1!2:2',
      'Sheet1!$A:$C',
      "'Hey!'",
    ]) {
      expect(() => update(range)).toThrow('Range must name the sheet and its first cell');
    }
    expect(update('Sheet1!A2')).toMatchObject({ sheet_name: 'Sheet1', first_cell_location: 'A2' });
  });

  it("sheets.update_row reads a tab's name the way Google writes it into a range", () => {
    for (const [range, sheet_name, first_cell_location] of [
      ["'My tab'!A2:C2", 'My tab', 'A2'],
      ["'Ann''s'!b3", "Ann's", 'b3'],
      ["Ann's!A2", "Ann's", 'A2'],
      ["'Hey!'!$A$2:$C$2", 'Hey!', '$A$2'],
    ]) {
      const update = directOverride('sheets.update_row')!;
      expect(update.toArguments({ spreadsheetId: 'S', range, values: [['x']] })).toMatchObject({
        sheet_name,
        first_cell_location,
      });
    }
  });

  it('calendar.google_calendar_get_events sends the SDK request and never leaves a bound to the tool', () => {
    const list = directOverride('calendar.google_calendar_get_events')!;
    expect(list.toArguments({ calendarId: 'primary' })).toEqual({
      calendarId: 'primary',
      timeMin: '1970-01-01T00:00:00Z',
      timeMax: '9999-12-31T23:59:59Z',
      singleEvents: true,
      orderBy: 'startTime',
    });
    expect(
      list.toArguments({
        calendarId: 'team@example.com',
        timeMin: '2026-09-30T00:00:00Z',
        timeMax: '2026-10-07T00:00:00Z',
        query: 'standup',
        limit: 10,
      }),
    ).toEqual({
      calendarId: 'team@example.com',
      timeMin: '2026-09-30T00:00:00Z',
      timeMax: '2026-10-07T00:00:00Z',
      q: 'standup',
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 10,
    });
    // A cleared field is unset, not an empty bound.
    expect(list.toArguments({ calendarId: 'primary', timeMin: '  ', timeMax: '' })).toMatchObject({
      timeMin: '1970-01-01T00:00:00Z',
      timeMax: '9999-12-31T23:59:59Z',
    });
  });

  it('docs.create_document supplies the tool-required empty text', () => {
    expect(directOverride('docs.create_document')!.toArguments({ title: 'T' })).toEqual({
      title: 'T',
      text: '',
    });
  });

  it('drive.list_files asks what the SDK action asks: live files, newest first, shared drives included', () => {
    const list = directOverride('drive.list_files')!;
    const always = {
      orderBy: 'modifiedTime desc',
      fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,size,webViewLink,parents)',
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    };
    expect(list.toArguments({ limit: 3 })).toEqual({ q: 'trashed=false', pageSize: 3, ...always });
    // A query the user wrote is passed through verbatim — it replaces the default filter, as on the SDK rail.
    expect(list.toArguments({ query: "name contains 'x'", limit: 3 })).toEqual({
      q: "name contains 'x'",
      pageSize: 3,
      ...always,
    });
    expect(list.toArguments({ query: '   ' })).toMatchObject({ q: 'trashed=false' });
  });

  it('drive.create_folder: folder name/parent → folder_name/parent_id', () => {
    expect(directOverride('drive.create_folder')!.toArguments({ name: 'Reports', parentId: 'root' })).toEqual(
      { folder_name: 'Reports', parent_id: 'root' },
    );
  });

  it('sheets.insert_row inserts rows instead of writing over what sits below the table, as the SDK action does', async () => {
    const props = { spreadsheetId: 's1', range: 'Sheet1!A1:B3', values: [['c', 3]] };
    const sent = directOverride('sheets.insert_row')!.toArguments(props);
    expect(sent).toEqual({ ...props, valueInputOption: 'USER_ENTERED', insertDataOption: 'INSERT_ROWS' });

    // The two choices the SDK action puts on its own request, read off that request rather than copied.
    const recorded = await sdkRequest('sheets.insert_row', props);
    expect(recorded.query).toEqual({
      valueInputOption: sent.valueInputOption,
      insertDataOption: sent.insertDataOption,
    });
  });
});

/** Run an SDK action for real against a transport that records its one request instead of sending it. */
async function sdkRequest(type: string, props: Record<string, unknown>): Promise<RequestOptions> {
  const requests: RequestOptions[] = [];
  class Recorder extends HttpClient {
    override request<T = unknown>(
      _method: HttpMethod,
      _url: string,
      options: RequestOptions,
    ): Promise<HttpResponse<T>> {
      requests.push(options);
      return Promise.resolve({ status: 200, headers: {}, data: { updates: {} } as T });
    }
  }
  const auth = createDirectAuth(sdkAction(type)!.auth, { type: 'bearer', token: 'not-a-real-token' });
  await sdkAction(type)!.execute({ auth, props, http: new Recorder() });
  expect(requests).toHaveLength(1);
  return requests[0]!;
}
