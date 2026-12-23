import { join } from 'node:path';

import { bootService, type ServiceProcess } from '../../../service/test/support/service-process';

const AGENT = join(__dirname, '..', '..');
const isTracing = (file: string): boolean => /opentelemetry|^src\/tracing\/on\//.test(file);

/** Tracing is off unless an address is set, and off means that nothing of it is loaded. */
describe('the tracing switch of the agent (e2e, its own main.ts)', () => {
  let agent: ServiceProcess | undefined;
  afterEach(() => agent?.crash());

  async function loadedWith(env: Record<string, string>): Promise<string[]> {
    agent = await bootService({
      service: AGENT,
      databaseUrl: '',
      preload: 'loaded-files',
      env: {
        MOCK_AUTH: 'false',
        OTEL_EXPORTER_OTLP_ENDPOINT: '',
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '',
        LOG_LEVEL: 'info',
        ...env,
      },
    });
    process.kill(agent.pid, 'SIGWINCH');
    await agent.logged(/^loaded \[.*\]$/m);
    return JSON.parse(/^loaded (\[.*\])$/m.exec(agent.log())![1]!) as string[];
  }

  it.each<[string, Record<string, string>]>([
    ['no address', {}],
    ['always_off', { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:2', OTEL_TRACES_SAMPLER: 'always_off' }],
  ])(
    'with %s loads no file of tracing',
    async (_when, env) => {
      const loaded = await loadedWith(env);
      expect(loaded).toEqual(
        expect.arrayContaining([
          'src/tracing/load.ts',
          '@nestjs/core',
          'pg',
          '@anthropic-ai/claude-agent-sdk',
        ]),
      );
      expect(loaded.filter(isTracing)).toEqual([]);
    },
    60_000,
  );

  it('with an address has tracing in place before anything it watches is loaded, and says what never arrived', async () => {
    const loaded = await loadedWith({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:2' });
    const last = loaded.findLastIndex(isTracing);
    expect(last).toBeGreaterThan(0);
    for (const watched of ['@nestjs/core', 'express']) {
      expect([watched, loaded.indexOf(watched) > last]).toEqual([watched, true]);
    }
    await fetch(`${agent!.base}/api/composer/status`);
    await agent!.terminate();
    expect(agent!.log()).toContain('Tracing entries lost: 1, made in the same time: 1. ');
  }, 60_000);

  it('with an address it cannot use runs all the same, and says so in one line that does not hold it', async () => {
    const loaded = await loadedWith({ OTEL_EXPORTER_OTLP_ENDPOINT: 'collector:4317/key-7' });
    expect(loaded.filter(isTracing)).toEqual([]);
    expect(agent!.log()).toContain('Tracing is off: OTEL_EXPORTER_OTLP_ENDPOINT ');
    expect(agent!.log()).not.toContain('key-7');
  }, 60_000);
});
