import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** One request the fixture received: `METHOD path`, the API key it carried, and its JSON body. */
export interface ComposioArrival {
  call: string;
  key: string | undefined;
  body: Record<string, unknown>;
}

export interface ComposioMail {
  id: string;
  at: number;
  text?: string;
}

export interface ComposioFixtureTrigger {
  id: string;
  connected_account_id: string;
  disabled_at?: string | null;
  disabled_reason?: string | null;
}

/** A Composio stand-in on 127.0.0.1 that records every request and answers as Composio's v3 API does. */
export interface ComposioFixture {
  origin: string;
  arrivals: ComposioArrival[];
  /** The trigger instances `GET /trigger_instances/active` lists, at most 50 a page; one with `disabled_at` only when asked for those too. */
  active: ComposioFixtureTrigger[];
  /** The state of each account that isn't ACTIVE; `unreadable` answers 503. */
  accounts: Map<string, string>;
  /** Pages of the list, by their cursor (`0` the first), that answer 503. */
  unreadablePages: Set<string>;
  /** Whether setting a trigger up, or renewing it, is refused. */
  refusesSetUp: boolean;
  /** The app of Composio's each setup is on, by the setup's id: the one it named, else `ma_default`. */
  setups: Map<string, string>;
  /** The setup each account was connected through, by the account's id. */
  setupOf: Map<string, string>;
  /** By API key: the Slack setups its project has already, by id and app; `setups` holds them too once they are asked for. */
  slackSetupsBefore: Map<string, Array<{ id: string; app: string }>>;
  /** By API key: the status that answers a setup naming its app. */
  refusesNamedApp: Map<string, number>;
  /** The trigger types listed, a suite's own added to them. */
  triggerTypes: Array<{ slug: string; name: string; toolkit: { slug: string }; type: string }>;
  /** The mailbox `GMAIL_FETCH_EMAILS` searches by time, a page at a time and the newest first. */
  mails: ComposioMail[];
  /** Tool executions, typed and proxied, in arrival order. */
  executions: () => ComposioArrival[];
  /** The pages asked for of the live trigger instances, in arrival order. */
  listings: () => ComposioArrival[];
  /** The deletes of trigger instances, in arrival order. */
  deletes: () => ComposioArrival[];
  close: () => Promise<void>;
}

const MANAGED_TOOLKITS = ['trello', 'zendesk', 'slack', 'gmail', 'github', 'jira'];
const TRIGGER_TYPES = [
  {
    slug: 'GMAIL_NEW_GMAIL_MESSAGE',
    name: 'New Gmail Message Received Trigger',
    toolkit: { slug: 'gmail' },
    type: 'poll',
  },
  { slug: 'GITHUB_COMMIT_EVENT', name: 'Commit Event', toolkit: { slug: 'github' }, type: 'webhook' },
];
const ZENDESK_PAGE_2 = 'https://acme.zendesk.com/api/v2/tickets.json?page=2&per_page=100';

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
    });
  });
}

const INSTANCE_PAGE_MAX = 50;

function instancePage(
  all: readonly ComposioFixtureTrigger[],
  query: URLSearchParams,
): { status: number; page: Record<string, unknown> } {
  const limit = Number(query.get('limit'));
  if (limit > INSTANCE_PAGE_MAX) {
    return { status: 400, page: { error: `limit is at most ${INSTANCE_PAGE_MAX}` } };
  }
  const active = query.get('show_disabled') === 'true' ? all : all.filter((one) => !one.disabled_at);
  const from = Number(query.get('cursor') ?? 0);
  const next = from + limit;
  return {
    status: 200,
    page: { items: active.slice(from, next), next_cursor: next < active.length ? String(next) : null },
  };
}

// What the app behind Composio's proxy answers, by the request the action made.
function proxied(body: Record<string, unknown>): unknown {
  const call = `${String(body.method)} ${String(body.endpoint)}`;
  if (call === `GET ${ZENDESK_PAGE_2}`) return { tickets: [{ id: 8 }], next_page: null };
  if (call.startsWith('GET https://acme.zendesk.com/api/v2/tickets.json')) {
    return { tickets: [{ id: 7 }], next_page: ZENDESK_PAGE_2 };
  }
  if (call === 'POST https://slack.com/api/chat.postMessage') return { ok: true, channel: 'C1', ts: '1.0' };
  return null;
}

function mailPage(mails: ComposioMail[], args: Record<string, unknown>): unknown {
  const bound = (name: string, otherwise: number): number =>
    Number(new RegExp(`${name}:(\\d+)`).exec(String(args.query))?.[1] ?? otherwise);
  const [after, before] = [bound('after', 0), bound('before', Infinity)];
  const listed = mails
    .filter(({ at }) => Math.floor(at / 1000) > after && Math.floor(at / 1000) < before)
    .sort((a, b) => b.at - a.at);
  const from = Number(args.page_token ?? 0);
  const next = from + Number(args.max_results);
  return {
    messages: listed.slice(from, next).map((mail) => ({
      messageId: mail.id,
      messageTimestamp: new Date(mail.at).toISOString(),
      messageText: mail.text ?? '',
    })),
    ...(next < listed.length ? { nextPageToken: String(next) } : {}),
  };
}

function typed(slug: string): unknown {
  if (slug === 'SLACK_FETCH_TEAM_INFO') return { team: { id: 'T1', name: 'Acme' } };
  if (slug === 'GMAIL_GET_PROFILE') return { emailAddress: 'someone@e2e.local' };
  return { via: slug };
}

/** Starts the fixture; each connect link mints the next `ca_<n>` account. */
export async function startComposioFixture(): Promise<ComposioFixture> {
  const arrivals: ComposioArrival[] = [];
  const active: ComposioFixture['active'] = [];
  const mails: ComposioMail[] = [];
  const accounts: ComposioFixture['accounts'] = new Map();
  const unreadablePages: ComposioFixture['unreadablePages'] = new Set();
  let linked = 0;

  const fixture: ComposioFixture = {
    origin: '',
    arrivals,
    active,
    accounts,
    unreadablePages,
    refusesSetUp: false,
    setups: new Map(),
    setupOf: new Map(),
    slackSetupsBefore: new Map(),
    refusesNamedApp: new Map(),
    triggerTypes: [...TRIGGER_TYPES],
    mails,
    executions: () => arrivals.filter((a) => a.call.startsWith('POST /api/v3/tools/execute/')),
    listings: () => arrivals.filter((x) => x.call.startsWith('GET /api/v3/trigger_instances/active')),
    deletes: () => arrivals.filter((x) => x.call.startsWith('DELETE /api/v3/trigger_instances/')),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };

  const answer = ({ call, key, body }: ComposioArrival, res: ServerResponse): void => {
    const json = (status: number, payload: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    const path = call.slice(call.indexOf(' ') + 1).split('?')[0] ?? '';
    const method = call.slice(0, call.indexOf(' '));
    const execute = /^\/api\/v3\/tools\/execute\/([A-Za-z0-9_]+)$/.exec(path);
    if (method === 'GET' && path === '/api/v3/toolkits') {
      json(200, {
        items: MANAGED_TOOLKITS.map((slug) => ({
          slug,
          name: slug,
          composio_managed_auth_schemes: ['OAUTH2'],
        })),
        next_cursor: null,
      });
    } else if (method === 'GET' && path === '/api/v3/auth_configs') {
      const before = (call.includes('toolkit_slug=slack&') && fixture.slackSetupsBefore.get(key ?? '')) || [];
      for (const { id, app } of before) fixture.setups.set(id, app);
      json(200, {
        items: before.map(({ id, app }) => ({ id, is_composio_managed: true, managed_app_id: app })),
      });
    } else if (method === 'POST' && path === '/api/v3/auth_configs') {
      const named = (body.auth_config as { managed_app_id?: string } | undefined)?.managed_app_id;
      const refusal = named === undefined ? undefined : fixture.refusesNamedApp.get(key ?? '');
      if (refusal !== undefined) {
        json(refusal, { error: { message: `no managed app ${named}` } });
        return;
      }
      const slug = String((body.toolkit as { slug?: string } | undefined)?.slug);
      const id = `ac_${slug}_${fixture.setups.size + 1}`;
      fixture.setups.set(id, named ?? 'ma_default');
      json(201, { auth_config: { id } });
    } else if (method === 'GET' && path.startsWith('/api/v3/auth_configs/')) {
      const id = path.split('/').pop()!;
      const app = fixture.setups.get(id);
      if (app) json(200, { id, is_composio_managed: true, managed_app_id: app });
      else json(404, { error: `no setup ${id}` });
    } else if (method === 'POST' && path === '/api/v3/connected_accounts/link') {
      linked += 1;
      fixture.setupOf.set(`ca_${linked}`, String(body.auth_config_id));
      json(201, {
        redirect_url: `https://connect.composio.test/${linked}`,
        connected_account_id: `ca_${linked}`,
      });
    } else if (method === 'GET' && path.startsWith('/api/v3/connected_accounts/')) {
      const id = path.split('/').pop()!;
      const status = accounts.get(id) ?? 'ACTIVE';
      if (status === 'unreadable') json(503, { error: 'try later' });
      else {
        const setup = fixture.setupOf.get(id);
        const auth_config = setup && { id: setup, is_composio_managed: true };
        json(200, { id, status, auth_config, state: { val: { token_type: 'Bearer' } } });
      }
    } else if (method === 'DELETE' && path.startsWith('/api/v3/connected_accounts/')) {
      json(200, {});
    } else if (method === 'POST' && path === '/api/v3/tools/execute/proxy') {
      const data = proxied(body);
      json(200, { data: data ?? { error: 'not found' }, status: data === null ? 404 : 200, headers: {} });
    } else if (method === 'POST' && execute) {
      const slug = execute[1]!;
      const data =
        slug === 'GMAIL_FETCH_EMAILS'
          ? mailPage(mails, body.arguments as Record<string, unknown>)
          : typed(slug);
      json(200, { successful: true, data, error: null });
    } else if (method === 'GET' && path === '/api/v3/tools') {
      json(200, { items: [], next_cursor: null });
    } else if (method === 'GET' && path === '/api/v3/triggers_types') {
      json(200, { items: fixture.triggerTypes, next_cursor: null });
    } else if (method === 'GET' && path === '/api/v3/trigger_instances/active') {
      const query = new URL(call.slice(4), 'http://composio.test').searchParams;
      const { status, page } = unreadablePages.has(query.get('cursor') ?? '0')
        ? { status: 503, page: { error: 'try later' } }
        : instancePage(active, query);
      json(status, page);
    } else if (method === 'DELETE' && path.startsWith('/api/v3/trigger_instances/manage/')) {
      json(200, {});
    } else if (method === 'POST' && /^\/api\/v3\/trigger_instances\/[^/]+\/upsert$/.test(path)) {
      if (fixture.refusesSetUp) json(400, { error: 'no trigger can be set up on this account' });
      else json(200, { trigger_id: `ti_${String(body.connected_account_id)}` });
    } else {
      json(404, { error: `unexpected ${call}` });
    }
  };

  const server: Server = createServer((req, res) => {
    void readBody(req).then((body) => {
      const call = `${req.method ?? ''} ${req.url ?? ''}`;
      const arrival = { call, key: req.headers['x-api-key'] as string | undefined, body };
      arrivals.push(arrival);
      answer(arrival, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  Object.assign(fixture, { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  return fixture;
}
