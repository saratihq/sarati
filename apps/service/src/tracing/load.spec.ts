import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PassThroughDurableStep } from '../providers/durable-step';
import type * as Load from './load';

const APPS = join(__dirname, '../../..');

describe('what follows runs while tracing is off', () => {
  it('hands on what it is given and adds nothing to what a run is started with', () => {
    const before = process.env.OTEL_SDK_DISABLED;
    process.env.OTEL_SDK_DISABLED = 'true';
    let off!: typeof Load;
    jest.isolateModules(() => (off = jest.requireActual<typeof Load>('./load')));
    if (before === undefined) delete process.env.OTEL_SDK_DISABLED;
    else process.env.OTEL_SDK_DISABLED = before;

    expect(off.tracing).toBeNull();
    expect(off.traceLink()).toEqual({});
    const steps = new PassThroughDurableStep();
    expect(off.tracedSteps(steps)).toBe(steps);
    const failure = new Error('any');
    expect(off.causedBy(failure, 'cause')).toBe(failure);
    const [execute, facts] = [jest.fn(), jest.fn()];
    expect(off.runBegins({ id: 'any', facts, isCancellation: () => false }, execute)).toBe(execute);
    expect(facts).not.toHaveBeenCalled();
  });
});

/** Tracing starts before Nest reads the `.env` a clone runs with. */
describe.each(['service', 'agent'])('tracing in a clone of the %s', (app) => {
  let folder: string;
  beforeEach(() => (folder = mkdtempSync(join(tmpdir(), 'tracing-env-'))));
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  /** What a process started in `folder` with `env` makes of it: whether tracing is on, and its settings after. */
  function startedWith(env: Record<string, string>): { on: boolean; env: Record<string, string> } {
    const load = JSON.stringify(join(APPS, app, 'src/tracing/load.ts'));
    const script = `const on = require(${load}).tracing !== null; console.log(JSON.stringify({ on, env: process.env }))`;
    const out = execFileSync(process.execPath, ['-r', 'ts-node/register/transpile-only', '-e', script], {
      cwd: folder,
      env: {
        PATH: process.env.PATH,
        NODE_PATH: join(APPS, app, 'node_modules'),
        TS_NODE_PROJECT: join(APPS, app, 'tsconfig.json'),
        ...env,
      },
      encoding: 'utf8',
    });
    return JSON.parse(out) as { on: boolean; env: Record<string, string> };
  }

  it('is on with an address in its .env, and leaves the other settings there to Nest', () => {
    writeFileSync(
      join(folder, '.env'),
      '# ours\nOTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:2\nOTEL_EXPORTER_OTLP_HEADERS="authorization=Bearer%20k"\nSECRET_KEY=s\n',
    );
    const { on, env } = startedWith({});
    expect(on).toBe(true);
    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBe('authorization=Bearer%20k');
    expect(env).not.toHaveProperty('SECRET_KEY');
  }, 30_000);

  it('goes by what it was started with first, an empty address included', () => {
    writeFileSync(join(folder, '.env'), 'OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:2\n');
    expect(startedWith({ OTEL_EXPORTER_OTLP_ENDPOINT: '' }).on).toBe(false);
  }, 30_000);

  it('is off without one', () => {
    expect(startedWith({}).on).toBe(false);
  }, 30_000);
});
