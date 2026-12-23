// usage: node measure.cjs <form,form,…> <rounds>. Forms: off, on (tracing). The receiver answers after $RECEIVER_MS, the database $DATABASE_MS later than it would.
// Runs the built images on this machine's network and appends one JSON line per process and slot to $OUT.
const { execFileSync, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { appendFileSync, readFileSync } = require('node:fs');
const http = require('node:http');
const os = require('node:os');

const forms = process.argv[2].split(',');
const rounds = Number(process.argv[3]);
const { OUT, MEMORY } = process.env;
const SETTLE = Number(process.env.SETTLE_MS ?? 30_000);
const REST = Number(process.env.REST_MS ?? 60_000);
const RECEIVER_MS = Number(process.env.RECEIVER_MS ?? 0);
const DATABASE_MS = Number(process.env.DATABASE_MS || 0);
const DATABASE = 5432;
const RELAY = 5433;
const REQUESTS = 1000;
const RUNS = 100;

const SERVICE = 'http://127.0.0.1:8001';
const AGENT = 'http://127.0.0.1:8010';
const RECEIVER = 8162;
const STEP_TARGET = 8163;

/** Put into every place that must never be sent: names, inputs, outputs, headers, addresses, the database's name. */
const MARK = `mark${randomBytes(6).toString('hex')}`;
const VISITORS = '198.51.';
let secrets = [];
const receiver = { bodies: 0, bytes: 0, leaks: new Set(), route: false, sums: false };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const mb = (bytes) => Math.round((bytes / 1024 / 1024) * 10) / 10;
const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 1 << 28,
  }).trim();
const remove = (...names) => {
  for (const name of names)
    try {
      docker('rm', '-f', '-v', name);
    } catch {
      // Not there.
    }
};
const listen = (port, handler) =>
  new Promise((resolve) => {
    const server = http.createServer(handler).listen(port, '127.0.0.1', () => resolve(server));
  });

function run(name, image, env, command = []) {
  const limit = MEMORY ? ['--memory', MEMORY, '--memory-swap', MEMORY] : [];
  const vars = Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
  docker(
    'run',
    '-d',
    '--name',
    name,
    '--network',
    'host',
    ...limit,
    '-v',
    `${__dirname}:/measure:ro`,
    ...vars,
    image,
    ...command,
  );
}

/** Node is the one child of the image's tini. */
const pidOf = (name) =>
  execFileSync('pgrep', ['-P', docker('inspect', '-f', '{{.State.Pid}}', name)], { encoding: 'utf8' }).trim();

/** What the process holds itself, without files the system can drop. */
function held(pid) {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const kb = (field) => Number(new RegExp(`^${field}:\\s+(\\d+) kB`, 'm').exec(status)?.[1] ?? 0);
  return { own: (kb('RssAnon') + kb('VmSwap')) * 1024, resident: kb('VmRSS') * 1024 };
}

/** The processor time a process has used so far, in ms: Linux counts it in hundredths of a second. */
function worked(pid) {
  const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
  return (Number(fields[11]) + Number(fields[12])) * 10;
}

/** The processor's time so far, and what other machines on the same host took of it. */
function processorTime() {
  const ticks = readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number);
  return { all: ticks.reduce((a, b) => a + b, 0), stolen: ticks[7] };
}

async function up(url) {
  for (let i = 0; i < 600; i++) {
    if (
      await fetch(url).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
    await wait(200);
  }
  throw new Error(`${url} never answered`);
}

let visitor = 0;
async function call(url, method = 'GET', body, token) {
  visitor += 1;
  const res = await fetch(`${url}?q=${MARK}`, {
    method,
    headers: {
      'x-forwarded-for': `${VISITORS}${Math.floor(visitor / 200) % 200}.${visitor % 200}`,
      'user-agent': MARK,
      'x-mark': MARK,
      cookie: `mark=${MARK}`,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** Ten at a time; answers the milliseconds it took. */
async function many(count, each) {
  const since = Date.now();
  let next = 0;
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      while (next < count) await each(next++);
    }),
  );
  return Date.now() - since;
}

const node = (id, node_type, parameters) => ({
  id: `${MARK}-${id}`,
  name: `${MARK} ${id}`,
  node_type,
  type_version: 1,
  parameters,
  position: { x: 0, y: 0 },
  metadata: {},
});
const text = (id) => node(id, 'text.concat', { texts: ['{{trigger.body.t}}', MARK], separator: ' ' });
const steps = [
  text('one'),
  text('two'),
  text('call'),
  node('code', 'orchestr:code', { language: 'js', code: `return { said: trigger.body.t + '${MARK}' };` }),
  text('four'),
  text('five'),
];
const nodes = [node('trigger', 'orchestr:webhook', {}), ...steps];
const workflow = {
  version: '1.0',
  name: `${MARK} six steps`,
  description: '',
  nodes,
  edges: steps.map((to, i) => ({
    id: `edge-${i}`,
    source_node_id: nodes[i].id,
    source_port: 0,
    target_node_id: to.id,
    target_port: 0,
    port_type: 'main',
  })),
  settings: { execution_order: 'v1', extra: {} },
  metadata: {},
};

const sql = (query) =>
  docker('exec', 'db', 'psql', '-U', 'sarati', '-d', MARK, '-tA', '-F', ',', '-c', query);

async function runsEnded() {
  for (let i = 0; i < 240; i++) {
    const [ended, failed] = sql(
      `SELECT count(*) FILTER (WHERE status = 'completed'), count(*) FILTER (WHERE status = 'error') FROM runtime_runs`,
    )
      .split(',')
      .map(Number);
    if (failed)
      throw new Error(
        `${failed} runs failed: ${sql('SELECT error FROM runtime_runs WHERE error IS NOT NULL LIMIT 1')}`,
      );
    if (ended === RUNS) break;
    await wait(500);
  }
  const [ended, ms, median, done] = sql(
    `SELECT count(*), extract(epoch FROM max(finished_at) - min(started_at)) * 1000, percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - started_at) * 1000), (SELECT count(*) FROM runtime_run_steps) FROM runtime_runs WHERE status = 'completed'`,
  )
    .split(',')
    .map(Number);
  if (ended !== RUNS || done !== RUNS * steps.length)
    throw new Error(`${ended} runs ended with ${done} steps`);
  return { runsMs: Math.round(ms), medianRunMs: Math.round(median) };
}

/** What the probe says about its process, once asked by a signal. */
async function inside(name) {
  docker('kill', '--signal=WINCH', name);
  for (let i = 0; i < 50; i++) {
    const line = docker('logs', name)
      .split('\n')
      .findLast((l) => l.startsWith('MEASURED '));
    if (line) return JSON.parse(line.slice('MEASURED '.length));
    await wait(200);
  }
  throw new Error(`${name} did not say what it holds`);
}

async function slot(round, form) {
  const traced = form !== 'off';
  const command = ['node', '-r', '/measure/probe.cjs', 'dist/main.js'];
  const password = randomBytes(12).toString('hex');
  const shared = {
    SECRET_KEY: randomBytes(36).toString('base64url'),
    LISTEN_HOST: '127.0.0.1',
    CORS_ORIGINS: SERVICE,
    TRUST_PROXY_HOPS: '1',
    ...(traced ? { M_RECEIVER: `http://127.0.0.1:${RECEIVER}/v1/traces` } : {}),
  };
  Object.assign(receiver, { bodies: 0, bytes: 0, route: false, sums: false });
  secrets = [MARK, VISITORS];

  run('db', 'postgres:16-alpine', {
    POSTGRES_USER: 'sarati',
    POSTGRES_PASSWORD: password,
    POSTGRES_DB: MARK,
  });
  run(
    'service',
    'ghcr.io/saratihq/sarati-service:latest',
    {
      ...shared,
      M_NAME: 'sarati-service',
      M_STEP_CALLS: `http://127.0.0.1:${STEP_TARGET}/`,
      DATABASE_URL: `postgresql://sarati:${password}@127.0.0.1:${DATABASE_MS ? RELAY : DATABASE}/${MARK}`,
      FERNET_KEY: `${randomBytes(32).toString('base64url')}=`,
      FRONTEND_URL: SERVICE,
      PUBLIC_BASE_URL: SERVICE,
    },
    command,
  );
  await up(`${SERVICE}/api/ready`);
  run(
    'agent',
    'ghcr.io/saratihq/sarati-agent:latest',
    { ...shared, M_NAME: 'sarati-agent', WORKFLOW_SERVICE_URL: SERVICE },
    command,
  );
  await up(`${AGENT}/api/health`);

  const account = { email: `${MARK}@example.test`, password: `${MARK}-${password}`, name: MARK };
  const { token } = await call(`${SERVICE}/api/auth/local/register`, 'POST', account);
  const { workflow_id: id } = await call(`${SERVICE}/api/deploy`, 'POST', { workflow_json: workflow }, token);
  if (!token || !id) throw new Error('no session or no workflow to measure with');
  secrets.push(token, id);
  await wait(SETTLE);

  const pids = { service: pidOf('service'), agent: pidOf('agent') };
  const highest = { service: 0, agent: 0 };
  let load = 0;
  let gone;
  const look = () => {
    for (const [name, pid] of Object.entries(pids))
      try {
        highest[name] = Math.max(highest[name], held(pid).own);
      } catch {
        gone ??= name;
      }
    load = Math.max(load, os.loadavg()[0]);
  };
  const before = processorTime();
  const watch = setInterval(look, 1000);
  try {
    const pages = [
      'auth/me',
      'workflows',
      'runs',
      'orgs',
      `workflows/${id}`,
      'account/sessions',
      'connections',
      'health',
    ];
    const started = worked(pids.service);
    const requestsMs = await many(REQUESTS, (i) =>
      call(`${SERVICE}/api/${pages[i % pages.length]}`, 'GET', undefined, token),
    );
    const between = worked(pids.service);
    await many(RUNS, (i) => call(`${SERVICE}/api/hooks/${id}/prod`, 'POST', { t: `${MARK} ${i}` }));
    const runs = await runsEnded();
    const work = { requestsCpu: between - started, runsCpu: worked(pids.service) - between };
    const agentMs = await many(REQUESTS, (i) =>
      call(`${AGENT}/api/${i % 2 ? 'composer/status' : 'health'}`, 'GET', undefined, token),
    );
    look();
    await wait(REST);
    const after = processorTime();
    if (gone) throw new Error(`the ${gone} ended during the slot`);
    const stolen = Math.round(((after.stolen - before.stolen) / (after.all - before.all)) * 1000) / 10;

    for (const [name, speed] of [
      ['service', { requestsMs, ...runs, ...work }],
      ['agent', { requestsMs: agentMs }],
    ]) {
      const rest = held(pids[name]);
      const { newArea, oldArea, used, sent = 0, failed = 0, lost = 0 } = await inside(name);
      if (failed || traced !== sent > 0)
        throw new Error(`${name} sent ${sent} entries and failed to send ${failed} as ${form}`);
      const line = {
        machine: process.env.MACHINE ?? 'here',
        memory: MEMORY || null,
        databaseMs: DATABASE_MS,
        cores: os.cpus().length,
        load: Math.round(load * 100) / 100,
        stolen,
        round,
        form,
        process: name,
        own: mb(rest.own),
        highest: mb(highest[name]),
        resident: mb(rest.resident),
        used: mb(used),
        newArea: mb(newArea),
        oldArea: mb(oldArea),
        sent,
        lost,
        ...speed,
      };
      appendFileSync(OUT, `${JSON.stringify(line)}\n`);
      console.log(JSON.stringify(line));
    }
  } finally {
    clearInterval(watch);
  }
  if (receiver.leaks.size)
    throw new Error(`a trace held what it must never hold: ${[...receiver.leaks].join(', ')}`);
  if (traced && !(receiver.route && receiver.sums))
    throw new Error('the search of the traces found no route or no queries, so it proves nothing');
  if (traced)
    console.log(
      `searched ${receiver.bodies} deliveries, ${mb(receiver.bytes)} MB: nothing in them that must not be`,
    );
}

/** Every delivery is searched as raw bytes for what must never be in one, and for two things that must. */
function receive(req, res) {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    receiver.bodies += 1;
    receiver.bytes += body.length;
    for (const [i, secret] of secrets.entries())
      if (body.includes(secret))
        receiver.leaks.add(['a marked value', "a visitor's address", 'a session', "a workflow's id"][i]);
    receiver.route ||= body.includes('/api/workflows/:');
    receiver.sums ||= body.includes('sarati.queries.count');
    setTimeout(() => res.writeHead(200, { 'content-type': 'application/x-protobuf' }).end(), RECEIVER_MS);
  });
}

(async () => {
  const servers = [await listen(RECEIVER, receive), await listen(STEP_TARGET, (_, res) => res.end('ok'))];
  // A process of its own, since this one stands still while it waits for a command.
  const relay =
    DATABASE_MS && spawn(process.execPath, [`${__dirname}/relay.cjs`, RELAY, DATABASE, DATABASE_MS], { stdio: 'inherit' });
  try {
    for (let round = 0; round < rounds; round++)
      for (let i = 0; i < forms.length; i++) {
        // Each round starts with another form, so none always comes first.
        const form = forms[(i + round) % forms.length];
        for (let s = 0; s < 180 && os.loadavg()[0] >= 1; s++) await wait(1000);
        remove('agent', 'service', 'db');
        await slot(round + 1, form);
      }
  } catch (err) {
    console.log(`FAILED ${err.stack}`);
    for (const name of ['service', 'agent'])
      try {
        console.log(`--- ${name}\n${docker('logs', '--tail', '40', name)}`);
      } catch {
        // It never started.
      }
    process.exitCode = 1;
  } finally {
    remove('agent', 'service', 'db');
    if (relay) relay.kill();
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  }
})();
