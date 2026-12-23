import { bootService, pinoLines, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

/** Set empty as compose passes an unset setting on, whatever the machine running this suite has. */
const NO_ADDRESS = { OTEL_EXPORTER_OTLP_ENDPOINT: '', OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '' };

const isTracing = (file: string): boolean => /opentelemetry|^src\/tracing\/on\//.test(file);

async function loadedBy(service: ServiceProcess): Promise<string[]> {
  process.kill(service.pid, 'SIGWINCH');
  await service.logged(/^loaded \[.*\]$/m);
  return JSON.parse(/^loaded (\[.*\])$/m.exec(service.log())![1]!) as string[];
}

const node = (id: string, node_type: string, parameters: unknown) => ({
  id,
  name: id,
  node_type,
  type_version: 1,
  parameters,
  position: { x: 0, y: 0 },
  metadata: {},
});
const edge = (from: string, to: string) => ({
  id: `${from}-${to}`,
  source_node_id: from,
  source_port: 0,
  target_node_id: to,
  target_port: 0,
  port_type: 'main',
});
const doc = {
  version: '1.0',
  name: 'adds a word',
  description: '',
  nodes: [
    node('trigger', 'orchestr:tool_trigger', {
      tool_name: 'add_a_word',
      description: 'Adds a word.',
      inputs: [],
    }),
    node('code', 'orchestr:code', { language: 'js', code: 'return { word: "traced" };' }),
    node('join', 'text.concat', { texts: ['un', '{{code.word}}'], separator: '' }),
  ],
  edges: [edge('trigger', 'code'), edge('code', 'join')],
  settings: { execution_order: 'v1', extra: {} },
  metadata: { engine: 'orchestr' },
};

/** Tracing is off unless an address is set, and off means that nothing of it is loaded. */
describe('the tracing switch (e2e, spawned service)', () => {
  let databaseUrl: string;
  let service: ServiceProcess | undefined;

  beforeAll(async () => {
    databaseUrl = await createE2eDatabase(ADMIN_URL);
  }, 60_000);
  afterEach(() => service?.crash());

  const boot = (env: Record<string, string>) =>
    bootService({
      service: THIS_SERVICE,
      databaseUrl,
      preload: 'loaded-files',
      env: { PGBOSS_ENABLED: 'true', ...env },
    });

  const post = async (path: string, body: unknown): Promise<Record<string, unknown>> => {
    const res = await fetch(`${service!.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
    return (await res.json()) as Record<string, unknown>;
  };

  it.each<[string, Record<string, string>]>([
    ['with no address', {}],
    [
      'with always_off',
      { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:2', OTEL_TRACES_SAMPLER: 'always_off' },
    ],
  ])(
    '%s loads no file of tracing, as it boots or while it runs a workflow',
    async (_when, env) => {
      service = await boot({ ...NO_ADDRESS, ...env });
      const { workflow_id } = await post('/api/deploy', { workflow_json: doc });
      const run = await post(`/api/workflows/${String(workflow_id)}/invoke`, { arguments: {} });
      expect(JSON.stringify(run)).toContain('untraced');

      const loaded = await loadedBy(service);
      expect(loaded).toEqual(
        expect.arrayContaining(['src/tracing/load.ts', '@nestjs/core', 'pg', '@dbos-inc/dbos-sdk']),
      );
      expect(loaded.filter(isTracing)).toEqual([]);
    },
    120_000,
  );

  it('with an address has tracing in place before anything it watches is loaded', async () => {
    service = await boot({ ...NO_ADDRESS, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:2' });
    const loaded = await loadedBy(service);
    const last = loaded.findLastIndex(isTracing);
    expect(last).toBeGreaterThan(0);
    // Not `pg`, whose queries tracing itself follows from their prototype, whenever that is loaded.
    for (const watched of ['@nestjs/core', 'express', '@dbos-inc/dbos-sdk']) {
      expect([watched, loaded.indexOf(watched) > last]).toEqual([watched, true]);
    }
  }, 120_000);

  it.each<Record<string, string>>([
    { OTEL_EXPORTER_OTLP_ENDPOINT: 'collector:4317/key-7' },
    { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:2/key-7', OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc' },
  ])(
    'runs with tracing off on settings it cannot use, and says so in one line: %j',
    async (env) => {
      service = await boot({ ...NO_ADDRESS, ...env });
      expect((await loadedBy(service)).filter(isTracing)).toEqual([]);
      await service.terminate();
      const said = pinoLines<{ level: number; msg: string }>(service.log()).filter(
        (line) => line.level >= 50,
      );
      expect(said).toEqual([expect.objectContaining({ level: 50, context: 'Tracing' })]);
      expect(said[0]!.msg).toContain(`Tracing is off: ${Object.keys(env).at(-1)} `);
      expect(service.log()).not.toContain('key-7');
    },
    120_000,
  );
});
