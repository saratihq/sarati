import { SHUTDOWN_WAIT_MS } from '../src/common/shutdown-deadline';
import { Collector } from './support/collector';
import { bootService, pinoLines, THIS_SERVICE, type ServiceProcess } from './support/service-process';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';
import { toolDoc } from './support/tool-workflow';

const MB = 1024 * 1024;

/** A service sending its traces to a receiver of its own, with a workflow to run. */
interface Traced {
  service: ServiceProcess;
  receiver: Collector;
  workflowId: string;
}

const median = (all: number[]): number => [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)]!;

describe('runs while the receiver takes the connection and never answers (e2e, spawned services)', () => {
  const started: Traced[] = [];

  async function traced(status?: number): Promise<Traced> {
    const receiver = new Collector(status);
    const service = await bootService({
      service: THIS_SERVICE,
      databaseUrl: await createE2eDatabase(ADMIN_URL),
      preload: 'many-entries',
      env: {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '',
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${await receiver.listen()}`,
      },
    });
    const one = { service, receiver, workflowId: '' };
    started.push(one);
    const deployed = await post(service, '/api/deploy', { workflow_json: toolDoc('note') });
    one.workflowId = String(deployed.workflow_id);
    return one;
  }

  async function post(
    service: ServiceProcess,
    path: string,
    body: unknown,
  ): Promise<Record<string, unknown>> {
    const res = await fetch(`${service.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path} answered ${res.status}: ${await res.text()}`);
    return (await res.json()) as Record<string, unknown>;
  }

  /** How long each of `times` runs took, one after the other. */
  async function runs({ service, workflowId }: Traced, times: number): Promise<number[]> {
    const took: number[] = [];
    for (let i = 0; i < times; i += 1) {
      const began = performance.now();
      const run = await post(service, `/api/workflows/${workflowId}/invoke`, { arguments: { who: 'Ada' } });
      took.push(performance.now() - began);
      expect(run).toMatchObject({ status: 'completed' });
    }
    return took;
  }

  /** The memory in use once another 20,000 entries were made. */
  async function inUseAfterMore({ service }: Traced, time: number): Promise<number> {
    process.kill(service.pid, 'SIGWINCH');
    const said = new RegExp(`^in use ${time}: (\\d+)$`, 'm');
    await service.logged(said);
    return Number(said.exec(service.log())![1]);
  }

  afterAll(async () => {
    for (const { service, receiver } of started) {
      await service.crash();
      receiver.close();
    }
  });

  it('are as fast and take no more memory, and what is lost is counted', async () => {
    const answered = await traced(200);
    const silent = await traced();
    const full = await inUseAfterMore(silent, 1);
    await inUseAfterMore(answered, 1);

    const took: Record<'answered' | 'silent', number[]> = { answered: [], silent: [] };
    await runs(answered, 10);
    await runs(silent, 10);
    // In turns, so that whatever else the machine does weighs on both.
    for (let round = 0; round < 10; round += 1) {
      took.answered.push(...(await runs(answered, 10)));
      took.silent.push(...(await runs(silent, 10)));
    }
    expect(median(took.silent)).toBeLessThan(median(took.answered) * 1.5 + 5);

    // Without a limit another 40,000 entries take about 50 MB.
    await inUseAfterMore(silent, 2);
    expect((await inUseAfterMore(silent, 3)) - full).toBeLessThan(20 * MB);
    expect(silent.receiver.deliveries.length).toBeGreaterThan(0);

    const asked = Date.now();
    await silent.service.terminate();
    expect(Date.now() - asked).toBeLessThan(SHUTDOWN_WAIT_MS / 2);
    const said = pinoLines<{ context?: string; msg: string }>(silent.service.log())
      .filter(({ context }) => context === 'Tracing')
      .map(({ msg }) => msg);
    const lost = said.map((line) =>
      /entries lost: (\d+), made in the same time: (\d+)\. Queue full: (\d+)/.exec(line),
    );
    const sum = (field: number) => lost.reduce((all, found) => all + Number(found![field]), 0);
    // Every entry it ever made, those of its runs included, and none left uncounted.
    expect(sum(1)).toBe(sum(2));
    expect(sum(1)).toBeGreaterThan(60_000);
    expect(sum(3)).toBeGreaterThan(sum(1) / 2);
  }, 240_000);
});
