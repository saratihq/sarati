import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { ir, irEdge, irNode } from './support/golden-docs';
import { listenOnLoopback } from './support/listen';
import { ADMIN_URL, createE2eDatabase } from './support/test-db';

const TEST_FERNET_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

/** Code node end-to-end over HTTP: compile the TS, then run it in the CodeRunner WASM sandbox. */
describe('code node over /api/runs/from-ir (e2e, isolated DB)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const e2eUrl = await createE2eDatabase(ADMIN_URL);
    process.env.DATABASE_URL = e2eUrl;
    process.env.PGBOSS_ENABLED = 'false';
    process.env.THROTTLE_LIMIT = '10000';
    process.env.MOCK_AUTH = 'true';
    process.env.FERNET_KEY = TEST_FERNET_KEY;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false, bufferLogs: true });
    configureApp(app);
    await app.init();
    await listenOnLoopback(app);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    process.env.DATABASE_URL = ADMIN_URL;
    process.env.MOCK_AUTH = 'false';
  }, 30_000);

  const codeNode = (id: string, parameters: Record<string, unknown>) =>
    irNode(id, 'orchestr:code', parameters);
  const runIr = (workflow_ir: unknown, trigger_payload?: unknown) =>
    request(app.getHttpServer()).post('/api/runs/from-ir').send({ workflow_ir, trigger_payload });
  const runTs = (id: string, code: string, trigger_payload?: unknown) =>
    runIr(ir([codeNode(id, { language: 'ts', code })], []), trigger_payload);

  it('runs a JS snippet that transforms the trigger payload and feeds a downstream ref', async () => {
    const workflow_ir = ir(
      [
        codeNode('total', {
          language: 'js',
          code: 'return { sum: trigger.items.reduce((a, b) => a + b, 0), count: trigger.items.length };',
        }),
      ],
      [],
    );
    const res = await runIr(workflow_ir, { items: [10, 20, 12] }).expect(201);
    expect(res.body.outputs.total).toEqual({ sum: 42, count: 3 });
  });

  it('transpiles + runs a TypeScript snippet in the sandbox', async () => {
    const res = await runTs(
      'shape',
      'const label: string = trigger.name as string; return { greeting: `hi ${label}` };',
      { name: 'ada' },
    ).expect(201);
    expect(res.body.outputs.shape).toEqual({ greeting: 'hi ada' });
  });

  it('a TypeScript snippet may await and return, as the async function body it runs as', async () => {
    const code = [
      'const seen: number[] = [];',
      'for await (const v of [Promise.resolve(1), 2]) seen.push(v);',
      'const r: number = await Promise.resolve(trigger.n as number);',
      'return { doubled: r * 2, seen };',
    ].join('\n');
    const res = await runTs('dbl', code, { n: 21 });
    expect(res.body).toMatchObject({ outputs: { dbl: { doubled: 42, seen: [1, 2] } } });
    expect(res.status).toBe(201);
  });

  it('a TypeScript snippet that awaits and returns saves through the commit door', async () => {
    const trigger = irNode('trigger', 'orchestr:trigger', {});
    const withCode = (language: string, code: string) =>
      ir([trigger, codeNode('calc', { language, code })], [irEdge('trigger', 'calc')]);
    const dep = await request(app.getHttpServer())
      .post('/api/deploy')
      .send({ workflow_json: withCode('js', 'return 1;') })
      .expect(201);
    const saved = await request(app.getHttpServer())
      .post(`/api/workflows/${dep.body.workflow_id as string}/commit`)
      .send({ workflow_ir: withCode('ts', 'const r: number = await Promise.resolve(2); return r * 2;') });
    expect(saved.body).not.toHaveProperty('detail');
    expect(saved.status).toBe(201);
  });

  it('braces in code stay as written: saving says what to write for a name the workflow has, and only then', async () => {
    const trigger = irNode('trigger', 'orchestr:trigger', {});
    const withCode = (code: string) =>
      ir([trigger, codeNode('calc', { language: 'js', code })], [irEdge('trigger', 'calc')]);
    const save = async (code: string): Promise<unknown> => {
      const res = await request(app.getHttpServer())
        .post('/api/deploy')
        .send({ workflow_json: withCode(code) })
        .expect(201);
      return res.body.ref_warnings;
    };
    const ran = async (code: string): Promise<unknown> =>
      (await runIr(withCode(code), { name: 'ada' }).expect(201)).body.outputs.calc;

    const own = 'return "{{gone.x}}";';
    expect([await ran(own), await save(own)]).toEqual(['{{gone.x}}', []]);
    const meant = 'return "{{trigger.name}}";';
    expect([await ran(meant), await save(meant)]).toEqual([
      '{{trigger.name}}',
      [
        '"calc" has {{trigger.name}} in its code, where references are not filled in — write trigger… instead',
      ],
    ]);
    const asSaid = 'return [trigger.name, steps.trigger.name];';
    expect([await ran(asSaid), await save(asSaid)]).toEqual([['ada', 'ada'], []]);
  });

  it('TypeScript is type-stripped, not type-checked: a type error compiles and runs as JS', async () => {
    const res = await runTs('loose', 'const n: number = "y"; return { n, kind: typeof n };').expect(201);
    expect(res.body.outputs.loose).toEqual({ n: 'y', kind: 'string' });
  });

  it('a language the sandbox does not run is refused before any step runs, never run as JavaScript', async () => {
    const refusal = (prefix: string): string =>
      `${prefix}The Code step "calc" has "language": "python", which the sandbox does not run — set it to "js" or "ts", or remove it for "js"`;
    const step = await request(app.getHttpServer())
      .post('/api/runs/test-step')
      .send({
        node: {
          id: 'calc',
          name: 'Calc',
          node_type: 'orchestr:code',
          parameters: { language: 'python', code: 'return 1;' },
        },
      })
      .expect(400);
    expect(step.body.detail).toBe(refusal("Step can't run: "));

    const drafted = await runIr(ir([codeNode('calc', { language: 'python', code: 'return 1;' })], [])).expect(
      400,
    );
    expect(drafted.body).toMatchObject({
      code: 'compile_failed',
      steps: [],
      detail: refusal("Workflow can't run: "),
    });

    const plan = await request(app.getHttpServer())
      .post('/api/runs')
      .send({
        plan: { id: 'py', nodes: [{ kind: 'code', id: 'calc', language: 'python', code: 'return 1;' }] },
      })
      .expect(400);
    expect(plan.body).toMatchObject({
      code: 'compile_failed',
      steps: [],
      detail: refusal("Workflow can't run: "),
    });
  });

  /** TypeScript reads `f < a > (b)` as a call of `f`, so this snippet answers only when it runs as JavaScript. */
  it('a Code step with no language, or a null one, runs as JavaScript, a raw plan too', async () => {
    const jsOnly = 'const f = 3, a = 2, b = 1; return { v: f < a > (b) };';
    const res = await runIr(
      ir([codeNode('unset', { code: jsOnly }), codeNode('nulled', { language: null, code: jsOnly })], []),
    ).expect(201);
    expect(res.body.outputs).toMatchObject({ unset: { v: false }, nulled: { v: false } });

    const plan = await request(app.getHttpServer())
      .post('/api/runs')
      .send({ plan: { id: 'plain', nodes: [{ kind: 'code', id: 'plain', code: jsOnly }] } });
    expect(plan.body).toMatchObject({ outputs: { plain: { v: false } } });
    expect(plan.status).toBe(201);
  });

  it("a TS syntax error is refused before any step runs, at the snippet's own line and column", async () => {
    const res = await runTs('bad', 'const total = 1;\nconst note = "€"; const x: = total;').expect(400);
    expect(res.body.code).toBe('compile_failed');
    expect(res.body.detail).toContain(
      'The Code step "bad" has a TypeScript syntax error at line 2, column 28: Unexpected "="',
    );
  });

  it('an unclosed TypeScript snippet is refused at its end, not at a line it does not have', async () => {
    const res = await runTs('open', 'if (trigger) {\n  return 1;').expect(400);
    expect(res.body.detail).toContain(
      'The Code step "open" has a TypeScript syntax error at the end of the snippet: Unexpected end of file',
    );
  });

  it('a stray closing brace is refused at its own line, not where it closed the step early', async () => {
    const res = await runTs('stray', 'const a = await Promise.resolve(1);\n}\nreturn a;').expect(400);
    expect(res.body.detail).toContain(
      'The Code step "stray" has a TypeScript syntax error at line 2, column 1: Unexpected "}"',
    );
  });

  it('a snippet that throws fails the run with a clean sandbox error (no raw host trace)', async () => {
    const workflow_ir = ir([codeNode('boom', { code: 'throw new Error("intentional");' })], []);
    const res = await runIr(workflow_ir).expect(400);
    expect(JSON.stringify(res.body)).toContain('intentional');
  });

  /** The editor's language dropdown is built from what this serves: its options and the one a step naming none runs in. */
  it('lists orchestr:code as a placeable Code node in the catalog, serving the languages it runs in and its default', async () => {
    const res = await request(app.getHttpServer()).get('/api/node-types').expect(200);
    const code = (res.body.node_types as Array<{ type: string; name: string; category: string }>).find(
      (n) => n.type === 'orchestr:code',
    );
    expect(code).toMatchObject({
      name: 'Code',
      category: 'control',
      parameters: {
        language: {
          required: false,
          default: 'js',
          options: [
            { label: 'JavaScript', value: 'js' },
            { label: 'TypeScript', value: 'ts' },
          ],
        },
      },
    });
  });
});
