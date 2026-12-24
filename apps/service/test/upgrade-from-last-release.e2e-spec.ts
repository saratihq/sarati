import { createHmac } from 'node:crypto';

import type { Client } from 'pg';

import { type ComposioFixture, startComposioFixture } from './support/composio-fixture';
import { lastRelease } from './support/earlier-build';
import { ir, irEdge, irNode } from './support/golden-docs';
import { rollbackSuite } from './support/rollback';
import type { ServiceProcess } from './support/service-process';

const LAST_RELEASE = lastRelease();
/** Ten seconds of `eventually`, inside a test's own limit, so that a failure shows the service's log. */
const TRIES = 100;
const WEBHOOK_SECRET = 'whsec-e2e-upgrade-from-last-release';
const PASSWORD = 'a-long-enough-passphrase-for-an-upgrade';
const PASSWORD_SIGN_IN = {
  MOCK_AUTH: 'false',
  LOCAL_AUTH_ENABLED: 'true',
  SECRET_KEY: 'an-e2e-secret-key-for-an-upgrade-from-the-last-release',
};

/** Someone signed in, and the workspace they work in. */
interface Person {
  token: string;
  refresh: string;
  org?: string;
}

interface Answer<T> {
  status: number;
  body: T;
  refresh: string;
}

interface Run {
  status: string;
  outputs?: Record<string, unknown>;
  error?: string;
}

/** Every row of every table of `public`, by table. */
async function everyRow(db: Client): Promise<Record<string, Array<Record<string, unknown>>>> {
  const { rows: tables } = await db.query<{ name: string }>(
    `SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`,
  );
  const all: Record<string, Array<Record<string, unknown>>> = {};
  for (const { name } of tables) {
    const { rows } = await db.query<{ row: Record<string, unknown> }>(
      `SELECT to_jsonb(t) AS row FROM public."${name}" t ORDER BY to_jsonb(t)::text`,
    );
    all[name] = rows.map(({ row }) => row);
  }
  return all;
}

/** Every column of `public`, as table.column: one that is empty in every row is in no comparison of rows. */
async function everyColumn(db: Client): Promise<string[]> {
  const { rows } = await db.query<{ name: string }>(
    `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
      WHERE table_schema = 'public' ORDER BY 1`,
  );
  return rows.map(({ name }) => name);
}

/** Every column, constraint, index, trigger and function of `public`. */
async function shapeOf(db: Client): Promise<string[]> {
  const { rows } = await db.query<{ line: string }>(
    `SELECT concat_ws(' ', table_name, column_name, data_type, is_nullable, column_default) AS line
       FROM information_schema.columns WHERE table_schema = 'public'
     UNION ALL SELECT concat_ws(' ', conrelid::regclass, conname, pg_get_constraintdef(oid), convalidated)
       FROM pg_constraint WHERE connamespace = 'public'::regnamespace
     UNION ALL SELECT indexdef FROM pg_indexes WHERE schemaname = 'public'
     UNION ALL SELECT pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace
     UNION ALL SELECT pg_get_functiondef(oid) FROM pg_proc
        WHERE pronamespace = 'public'::regnamespace AND prokind = 'f'
     ORDER BY 1`,
  );
  return rows.map(({ line }) => line);
}

/** The rows of `before` that `after` holds no more as they were; a column only `after` has is no difference. */
function lost(
  before: Awaited<ReturnType<typeof everyRow>>,
  after: Awaited<ReturnType<typeof everyRow>>,
): string[] {
  return Object.entries(before).flatMap(([table, rows]) => {
    const columns = Object.keys(rows[0] ?? {});
    const as = (row: Record<string, unknown>): string => JSON.stringify(columns.map((c) => [c, row[c]]));
    const kept = new Set((after[table] ?? []).map(as));
    return rows
      .map(as)
      .filter((row) => !kept.has(row))
      .map((row) => `${table} ${row}`);
  });
}

/** A workspace people use, filled by one build through its API and taken over by this one (child processes, DBOS on, password sign-in, Composio on loopback). */
describe.each([
  { from: LAST_RELEASE.tag, build: 'earlier' as const },
  // The last release of the next build: what fills the database has to work on it before its tag, not after.
  { from: 'this build', build: 'this' as const },
])('a workspace upgraded from $from to this build (e2e)', ({ build }) => {
  const calls: string[] = [];
  const rollback = rollbackSuite(
    LAST_RELEASE.sha,
    (req, res) => {
      calls.push(req.url ?? '');
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    },
    { startsOn: build },
  );
  let composio: ComposioFixture;
  let service: ServiceProcess;
  let ana: Person;
  let ben: Person;
  const workflows: Record<string, string> = {};
  const runs: Record<string, string> = {};
  let review = '';
  let finished: Run;
  let before: Awaited<ReturnType<typeof everyRow>>;
  let after: Awaited<ReturnType<typeof everyRow>>;
  let columnsBefore: string[];
  let columnsAfter: string[];

  const call = async <T>(
    who: Person | null,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Answer<T>> => {
    const res = await fetch(`${service.base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        ...(who ? { authorization: `Bearer ${who.token}`, cookie: who.refresh } : {}),
        ...(who?.org ? { 'x-org-id': who.org } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const refresh = res.headers.getSetCookie().find((c) => c.startsWith('sarati_refresh='));
    return {
      status: res.status,
      body: (await res.json().catch(() => ({}))) as T,
      refresh: refresh?.split(';')[0] ?? '',
    };
  };
  /** The answer's body; a refusal fails with its words. */
  const done = async <T>(who: Person | null, method: string, path: string, body?: unknown): Promise<T> => {
    const answer = await call<T>(who, method, path, body);
    if (answer.status >= 300)
      throw new Error(`${method} ${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const start = async (which: 'this' | 'earlier'): Promise<void> => {
    service = await rollback.boot(which, { ...PASSWORD_SIGN_IN, COMPOSIO_BASE_URL: composio.origin });
  };

  const signUp = async (name: string, invite_token?: string): Promise<Person> => {
    const body = { email: `${name}@e2e.local`, password: PASSWORD, name, invite_token };
    const answer = await call<{ token: string }>(null, 'POST', '/api/auth/local/register', body);
    expect([answer.status, answer.body]).toEqual([
      201,
      expect.objectContaining({ token: expect.any(String) as string }),
    ]);
    return { token: answer.body.token, refresh: answer.refresh };
  };
  const connect = async (app: string, environment: string): Promise<void> => {
    const { connection_id } = await done<{ connection_id: string }>(
      ana,
      'POST',
      '/api/connections/managed/link',
      { app },
    );
    expect(await done(ana, 'GET', `/api/connections/${connection_id}/status`)).toEqual({ status: 'active' });
    const { environments } = await done<{ environments: Array<{ id: string; name: string }> }>(
      ana,
      'GET',
      '/api/environments',
    );
    const { id } = environments.find((env) => env.name === environment)!;
    await done(ana, 'PUT', `/api/environments/${id}/slots/${app}`, { connection_id });
  };
  const deploy = async (name: string, nodes: unknown[], wires: Array<[string, string]>): Promise<void> => {
    const { workflow_id } = await done<{ workflow_id: string }>(ana, 'POST', '/api/deploy', {
      workflow_json: flow(name, nodes, wires),
      live: false,
    });
    workflows[name] = workflow_id;
  };
  const flow = (name: string, nodes: unknown[], wires: Array<[string, string]>) => ({
    ...ir(
      nodes,
      wires.map(([a, b]) => irEdge(a, b)),
    ),
    name,
  });
  const publish = (name: string): Promise<unknown> =>
    done(ana, 'POST', `/api/workflows/${workflows[name]}/publish`, {});
  const get = (path: string): Record<string, unknown> => ({ method: 'GET', url: rollback.fixtureUrl(path) });
  const fire = async (name: string, environment: string, payload: unknown): Promise<string> =>
    (await done<{ run_id: string }>(null, 'POST', `/api/hooks/${workflows[name]}/${environment}`, payload))
      .run_id;
  const read = (id: string): Promise<Run> => done<Run>(ana, 'GET', `/api/runs/${encodeURIComponent(id)}`);
  const completed = async (id: string): Promise<Run> => {
    const run = await rollback.eventually(
      () => read(id),
      ({ status }) => !['running', 'waiting'].includes(status),
      `run ${id} end`,
      TRIES,
    );
    if (run.status !== 'completed') throw new Error(`run ${id}: ${run.status}, ${run.error}`);
    return run;
  };
  /** Approves what the run `id` waits for, once it does and `seen` holds of the step that asks. */
  const approve = async (id: string, seen: (stepKey: string) => boolean = () => true): Promise<void> => {
    type Waiting = { id?: string; run_id: string; topic: string; step_key: string };
    const waits = await rollback.eventually(
      async () => {
        const { runs: inbox } = await done<{ runs: Waiting[] }>(ben, 'GET', '/api/runs/waiting');
        return inbox.filter((wait) => wait.run_id === id && seen(wait.step_key));
      },
      (found) => found.length === 1,
      `run ${id} wait for a decision`,
      TRIES,
    );
    const { topic, step_key, id: inboxId = id } = waits[0]!;
    await done(ben, 'POST', `/api/runs/${encodeURIComponent(inboxId)}/events`, {
      topic,
      step_key,
      payload: { decision: 'approve' },
    });
  };
  const slackPosts = (): Array<{ account: unknown; text: unknown }> =>
    composio.executions().map(({ body }) => ({
      account: body.connected_account_id,
      text: (body.body as { text?: unknown } | undefined)?.text,
    }));

  beforeAll(async () => {
    composio = await startComposioFixture();
    await rollback.migrate(build);
    await start(build);

    ana = await signUp('ana');
    ana.org = (await done<{ id: string }>(ana, 'POST', '/api/orgs', { name: 'Shop' })).id;
    for (const [name, value] of [
      ['composio_api_key', 'ck_e2e_fake_key'],
      ['composio_webhook_secret', WEBHOOK_SECRET],
    ])
      await done(ana, 'PUT', `/api/platform-keys/${name}`, { value });
    const invite = { email: 'ben@e2e.local', role: 'admin' };
    const { token } = await done<{ token: string }>(ana, 'POST', `/api/orgs/${ana.org}/invites`, invite);
    ben = { ...(await signUp('ben', token)), org: ana.org };
    await connect('slack', 'production');
    await connect('slack', 'staging');
    await connect('github', 'production');

    const hook = irNode('hook', 'orchestr:webhook', {});
    const tell = (version: string) =>
      irNode('tell', 'slack.send_channel_message', { channel: 'C1', text: `${version} {{trigger.name}}` });
    await deploy('orders', [hook, tell('first')], [['hook', 'tell']]);
    const orders = `/api/workflows/${workflows.orders}`;
    const { versions } = await done<{ versions: Array<{ id: string }> }>(ana, 'GET', `${orders}/versions`);
    await done(ana, 'POST', `${orders}/promote`, { environment: 'staging', version_id: versions[0]!.id });
    await done(ana, 'POST', `${orders}/commit`, {
      workflow_ir: flow('orders', [hook, tell('second')], [['hook', 'tell']]),
      branch: 'main',
    });
    await publish('orders');

    const wait = irNode('ok', 'orchestr:wait_for_event', { topic: 'approval', timeout_ms: 3_600_000 });
    await deploy(
      'refund',
      [
        hook,
        irNode('asked', 'http.send_request', get('/asked')),
        wait,
        irNode('paid', 'http.send_request', get('/paid?by={{trigger.name}}&ok={{ok.decision}}')),
      ],
      [
        ['hook', 'asked'],
        ['asked', 'ok'],
        ['ok', 'paid'],
      ],
    );
    await publish('refund');
    await deploy(
      'rounds',
      [
        hook,
        irNode('each', 'orchestr:loop', { items: '{{trigger.lines}}' }),
        wait,
        irNode('did', 'http.send_request', get('/round?line={{item}}')),
      ],
      [
        ['hook', 'each'],
        ['each', 'ok'],
        ['ok', 'did'],
      ],
    );
    await publish('rounds');
    await deploy(
      'commits',
      [
        {
          ...irNode('on', 'github.github_commit_event', { owner: 'o', repo: 'r' }),
          metadata: { trigger: true },
        },
        irNode('heard', 'http.send_request', get('/heard?says={{trigger.says}}')),
      ],
      [['on', 'heard']],
    );
    await publish('commits');

    const guarded = `/api/workflows/${workflows.refund}`;
    await done(ana, 'PATCH', `${guarded}/branches/main/protection`, { is_protected: true });
    await done(ana, 'POST', `${guarded}/branches`, { name: 'more' });
    await done(ana, 'POST', `${guarded}/commit`, {
      workflow_ir: flow(
        'refund',
        [hook, irNode('asked', 'http.send_request', get('/more'))],
        [['hook', 'asked']],
      ),
      branch: 'more',
    });
    review = (
      await done<{ id: string }>(ana, 'POST', `${guarded}/reviews`, {
        source_branch: 'more',
        target_branch: 'main',
        title: 'Ask for more',
      })
    ).id;

    runs.finished = await fire('orders', 'production', { name: 'ada' });
    finished = await completed(runs.finished);
    runs.refund = await fire('refund', 'production', { name: 'ada' });
    runs.rounds = await fire('rounds', 'production', { lines: ['one', 'two'] });
    await approve(runs.rounds, (key) => key.includes('#0'));
    await rollback.eventually(
      () => done<{ runs: Array<{ step_key: string }> }>(ben, 'GET', '/api/runs/waiting'),
      ({ runs: waits }) => waits.length === 2 && waits.some(({ step_key }) => step_key.includes('#1')),
      'the refund and the second round wait',
    );
    await service.crash();

    const db = rollback.db();
    [before, columnsBefore] = [await everyRow(db), await everyColumn(db)];
    await rollback.migrate('this');
    [after, columnsAfter] = [await everyRow(db), await everyColumn(db)];
    await start('this');
  }, 300_000);

  afterAll(() => composio.close());

  it('keeps every table and column, the empty ones too', () => {
    expect(columnsBefore).toContain('workflows.name');
    expect(columnsBefore.filter((column) => !columnsAfter.includes(column))).toEqual([]);
  });

  it('keeps every row as it was stored', () => {
    expect(Object.values(before).flat().length).toBeGreaterThan(20);
    expect(lost(before, after)).toEqual([]);
  });

  it('keeps everybody signed in', async () => {
    expect((await call(ana, 'GET', '/api/auth/me')).status).toBe(200);
    const again = await call<{ token: string }>(ben, 'POST', '/api/auth/session/refresh');
    expect(again.status).toBe(200);
    expect((await call({ ...ben, token: again.body.token }, 'GET', '/api/auth/me')).status).toBe(200);
  });

  it('shows a finished run as it ended', async () => {
    const { status, outputs } = finished;
    expect(await read(runs.finished!)).toMatchObject({ status, outputs });
  });

  it('carries on each waiting run from its decision, and sends nothing a second time', async () => {
    await approve(runs.refund!);
    await approve(runs.rounds!, (key) => key.includes('#1'));
    await Promise.all([completed(runs.refund!), completed(runs.rounds!)]);
    expect([...calls].sort()).toEqual([
      '/asked',
      '/paid?by=ada&ok=approve',
      '/round?line=one',
      '/round?line=two',
    ]);
  });

  it('runs in each environment the version that is live there, as the account connected there', async () => {
    const sent = slackPosts().length;
    for (const environment of ['production', 'staging'])
      await completed(await fire('orders', environment, { name: environment }));
    expect(slackPosts().slice(sent)).toEqual([
      { account: 'ca_1', text: 'second production' },
      { account: 'ca_2', text: 'first staging' },
    ]);
  });

  it('still takes what an app sends to a trigger set up before', async () => {
    const raw = JSON.stringify({ metadata: { trigger_id: 'ti_ca_3' }, data: { says: 'pushed' } });
    const at = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', WEBHOOK_SECRET).update(`push.${at}.${raw}`).digest('base64');
    const res = await fetch(`${service.base}/api/hooks/composio`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'webhook-id': 'push',
        'webhook-timestamp': at,
        'webhook-signature': `v1,${signature}`,
      },
      body: raw,
    });
    expect(await res.json()).toMatchObject({ fired: 1 });
    await rollback.eventually(
      () => Promise.resolve(calls),
      (seen) => seen.includes('/heard?says=pushed'),
      'the trigger’s run call out',
      TRIES,
    );
    expect(composio.deletes()).toEqual([]);
  });

  it('merges an open review into a protected branch only once it is approved', async () => {
    const path = `/api/workflows/${workflows.refund}/reviews/${review}`;
    type Review = { status: string; source_head_version_id: string; target_head_version_id: string };
    const open = await done<Review>(ana, 'GET', path);
    expect(open.status).toBe('open');
    const heads = {
      source_version_id: open.source_head_version_id,
      target_version_id: open.target_head_version_id,
    };
    expect((await call(ana, 'POST', `${path}/merge`, heads)).body).toMatchObject({
      detail: expect.stringContaining('review must be approved') as string,
    });
    await done(ben, 'POST', `${path}/approve`, { decision: 'approved', ...heads });
    await done(ana, 'POST', `${path}/merge`, heads);
    expect((await done<Review>(ana, 'GET', path)).status).toBe('merged');
  });

  it('changes nothing when every migration runs again, over what this build wrote too', async () => {
    await service.crash();
    const db = rollback.db();
    const was = [await everyRow(db), await shapeOf(db)];
    await rollback.migrate('this');
    expect([await everyRow(db), await shapeOf(db)]).toEqual(was);
  });
});
