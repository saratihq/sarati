import { SequencedDurableStep } from '../dbos/sequenced-durable-step';
import { SimExecution, SimWorkflow, VirtualClock, simOps } from '../dbos/sim-dbos.testkit';
import { DomainError } from '../common/domain-error';
import type { ManagedIntegrationProvider, RunActionInput } from '../providers/managed-integration-provider';
import type { ModelTurn } from './agent';
import { ScriptedAgentModel } from './agent.testkit';
import { ConditionBudget } from './condition-budget';
import type { Condition } from './condition';
import { evaluateCondition, routedPort } from './conditions';
import { DagInterpreter } from './dag-interpreter';
import type { DagAgentNode, DagNode, DagPlan, Guard } from './dag-plan';
import { resolveReference, resolveReferences } from './reference-resolver';
import { StepInputBudget, stepInputTooLarge } from './step-input-budget';
import { DEFAULT_STEP_OUTPUT_MAX_BYTES } from './step-output-cap';
import type { SubWorkflowCall } from './sub-workflow-runner';

const REFUSED = { status: 422, details: { code: 'step_input_too_large' } };
const refused = (fill: () => unknown): unknown => {
  try {
    return { filled: fill() };
  } catch (err) {
    return err;
  }
};
// 100 bytes an output: 400 bytes an input.
const small = (): StepInputBudget => new StepInputBudget(100);

describe('StepInputBudget', () => {
  it('one budget covers all fields of a step: each fits alone, together they are refused', () => {
    const scope = { a: { t: 'x'.repeat(250) } };
    const field = '<{{a.t}}>';

    expect(resolveReferences({ one: field }, scope, undefined, small())).toEqual({
      one: `<${scope.a.t}>`,
    });
    expect(
      refused(() => resolveReferences({ one: field, two: field }, scope, undefined, small())),
    ).toMatchObject(REFUSED);
  });

  it('an input of exactly the maximum passes and one byte more is refused, counted in bytes', () => {
    const fill = (t: string): unknown =>
      refused(() => resolveReference('{{a.t}}{{a.t}}', { a: { t } }, undefined, small()));

    expect(fill('é'.repeat(100))).toEqual({ filled: 'é'.repeat(200) });
    expect(fill(`${'é'.repeat(100)}x`)).toMatchObject(REFUSED);
  });

  it('stops at the piece that goes over, before any of it is joined', () => {
    let read = 0;
    const scope = {
      a: {
        get t(): string {
          read += 1;
          return 'x'.repeat(150);
        },
      },
    };

    expect(refused(() => resolveReference('{{a.t}}'.repeat(400), scope, undefined, small()))).toMatchObject(
      REFUSED,
    );
    expect(read).toBe(3);
  });

  it('an object past the budget is refused before it is printed, and one within it is counted as printed', () => {
    const big = { rows: Array.from({ length: 200 }, (_, i) => i) };
    const print = jest.spyOn(JSON, 'stringify');
    try {
      expect(refused(() => resolveReference('<{{a}}>', { a: big }, undefined, small()))).toMatchObject(
        REFUSED,
      );
      expect(print.mock.calls.filter(([value]) => value === big)).toEqual([]);
    } finally {
      print.mockRestore();
    }
    const row = { text: 'x'.repeat(180) };
    expect(resolveReference('{{a}} {{a}}', { a: row }, undefined, small())).toBe(
      `${JSON.stringify(row)} ${JSON.stringify(row)}`,
    );
    expect(
      refused(() => resolveReference('{{a}} {{a}} {{a}}', { a: row }, undefined, small())),
    ).toMatchObject(REFUSED);
  });

  it('the whole filled input counts, so fields of one reference each are refused once together too large', () => {
    const scope = { a: { t: 'x'.repeat(100) } };
    const fields = (n: number) => ({ list: Array.from({ length: n }, () => '{{a.t}}') });

    expect(resolveReferences(fields(3), scope, undefined, small())).toEqual({
      list: [scope.a.t, scope.a.t, scope.a.t],
    });
    expect(refused(() => resolveReferences(fields(4), scope, undefined, small()))).toMatchObject(REFUSED);
    expect(refused(() => resolveReference(fields(4).list, scope, undefined, small()))).toMatchObject(REFUSED);
  });

  it('a value that is exactly one reference copies nothing and is not counted', () => {
    const scope = { loop: Array.from({ length: 1_000 }, (_, i) => ({ i })) };

    expect(resolveReference('{{loop}}', scope, undefined, small())).toBe(scope.loop);
  });

  it('says how much was too much: four times the output maximum, 16 MB unless set; 0 is no maximum', () => {
    const t = 'x'.repeat(DEFAULT_STEP_OUTPUT_MAX_BYTES);
    const four = '{{a.t}}'.repeat(4);

    expect((resolveReference(four, { a: { t } }) as string).length).toBe(4 * DEFAULT_STEP_OUTPUT_MAX_BYTES);
    const err = refused(() => resolveReference(`${four}{{a.x}}`, { a: { t, x: '.' } })) as DomainError;
    expect(err.message).toMatch(
      /^This step's input is too large: more than 16 MB after its references were filled in/,
    );
    expect(
      resolveReferences({ x: [four, '{{a.t}}'] }, { a: { t } }, undefined, new StepInputBudget(0)),
    ).toEqual({
      x: [t.repeat(4), t],
    });
  });

  it('counts what {{$account…}} fills in the same way', () => {
    const name = 'n'.repeat(250);
    const text = 'Hi {{$account.name}}';
    const fill = (value: unknown) => resolveReference(value, {}, undefined, small(), () => name);

    expect(fill({ a: text })).toEqual({ a: `Hi ${name}` });
    expect(refused(() => fill(text.repeat(2)))).toMatchObject(REFUSED);
    expect(refused(() => fill({ a: text, b: 'x'.repeat(200) }))).toMatchObject(REFUSED);
  });
});

describe('conditions under a StepInputBudget', () => {
  const scope = { a: { t: 'x'.repeat(150), list: ['a'] } };
  const one = (): ConditionBudget => new ConditionBudget(undefined, 100);
  const twice: Condition = { left: '{{a.t}}{{a.t}}', op: 'contains', right: 'zzz' };

  it('both sides of a condition, and all cases of a switch, share one budget', () => {
    const none = { ...twice, right: 'zzz' };
    expect(evaluateCondition(none, scope, undefined, one())).toBe(false);
    expect(
      refused(() => evaluateCondition({ ...twice, right: '<{{a.t}}>' }, scope, undefined, one())),
    ).toMatchObject(REFUSED);
    const cases = [{ condition: none }, { condition: none }];
    expect(refused(() => routedPort({ kind: 'switch', cases }, scope, undefined, one()))).toMatchObject(
      REFUSED,
    );
    expect(
      refused(() =>
        routedPort(
          { kind: 'if', condition: { ...twice, left: '{{a.t}}'.repeat(3) } },
          scope,
          undefined,
          one(),
        ),
      ),
    ).toMatchObject(REFUSED);
    expect(routedPort({ kind: 'switch', cases }, scope)).toBe(2);
  });

  it('contains prints the value it looks for once, however long the list', () => {
    const wanted = { id: 'last', tags: ['a'] };
    const list = [null, 'last', ...Array.from({ length: 500 }, (_, i) => ({ id: i })), { ...wanted }];
    const print = jest.spyOn(JSON, 'stringify');
    try {
      const has = (left: unknown[]): boolean =>
        evaluateCondition(
          { left: '{{s.list}}', op: 'contains', right: '{{s.wanted}}' },
          { s: { list: left, wanted } },
        );
      expect(has(list)).toBe(true);
      expect(print.mock.calls.filter(([value]) => value === wanted)).toHaveLength(1);
      expect(has(list.slice(0, -1))).toBe(false);
    } finally {
      print.mockRestore();
    }
  });
});

describe('a step whose filled-in input is too large', () => {
  const T = 'x'.repeat(300);
  const TWICE = '{{trigger.t}}{{trigger.t}}';
  const guard = (source: string, port = 0): Guard => ({ source, port });
  const action = (id: string, props: Record<string, unknown> = {}, extra: Partial<DagNode> = {}): DagNode =>
    ({ kind: 'action', id, actionId: `act.${id}`, props, guards: [], ...extra }) as DagNode;
  const agent = (extra: Partial<DagAgentNode>): DagNode =>
    ({
      kind: 'agent',
      id: 'ai',
      guards: [],
      tools: [],
      maxSteps: 3,
      systemPrompt: '',
      model: { provider: 'anthropic', model: 'm' },
      auth: undefined,
      ...extra,
    }) as DagNode;
  const tools = [{ kind: 'action', name: 'send', actionId: 'act.send', props: {} }] as DagAgentNode['tools'];
  const plan = (...nodes: DagNode[]): DagPlan => ({ id: 'dag', nodes });

  function engine(
    outputMax = 100,
    answer: (input: RunActionInput) => Promise<unknown> = () => Promise.resolve('ok'),
    turns: ModelTurn[] = [{ text: 'done', toolCalls: [] }],
  ) {
    const calls: RunActionInput[] = [];
    const provider: ManagedIntegrationProvider = {
      key: 'rec',
      runAction: async (input) => {
        calls.push(input);
        return { output: await answer(input) };
      },
      enableTrigger: () => Promise.resolve(),
      pollTrigger: () => Promise.resolve({ events: [], more: false }),
      disableTrigger: () => Promise.resolve(),
    };
    const model = new ScriptedAgentModel(turns);
    const interpreter = new DagInterpreter(
      provider,
      undefined,
      undefined,
      undefined,
      model,
      undefined,
      undefined,
      outputMax,
    );
    const run = (dag: DagPlan) =>
      interpreter.run(dag, { externalUserId: 'u', initialScope: { trigger: { t: T, list: [1, 2] } } });
    return { calls, interpreter, model, run };
  }

  it('fails before the action runs, and an error output or continue-on-fail takes it', async () => {
    const { calls, run } = engine();
    await expect(run(plan(action('a', { x: TWICE })))).rejects.toMatchObject(REFUSED);
    const continued = await run(
      plan(action('a', { x: TWICE }, { onError: 'continue' }), action('b', {}, { guards: [guard('a')] })),
    );
    expect(continued.outputs.a).toMatchObject({ error: { message: stepInputTooLarge(400).message } });
    expect(calls.map((call) => call.actionId)).toEqual(['act.b']);
  });

  it('is not repeated by Retry on failure, wherever the refusal comes from', async () => {
    const retry = { maxAttempts: 3, backoffMs: 0 };
    const filled = engine();
    await expect(filled.run(plan(action('a', { x: TWICE }, { retry })))).rejects.toMatchObject(REFUSED);
    expect(filled.calls).toHaveLength(0);
    const account = engine(100, () => Promise.reject(stepInputTooLarge(400)));
    await expect(account.run(plan(action('a', {}, { retry })))).rejects.toMatchObject(REFUSED);
    expect(account.calls).toHaveLength(1);
  });

  it('holds what {{$account…}} fills in to the run’s limit, for a step and for an agent’s tool', async () => {
    const { calls, run } = engine(100, undefined, [
      { toolCalls: [{ id: 'c1', name: 'send', input: { y: 1 } }] },
      { text: 'done', toolCalls: [] },
    ]);
    const x = '{{$account.name}}';
    const own = [{ ...tools[0], props: { x } }] as DagAgentNode['tools'];
    await run(plan(action('a', { x }), agent({ input: 'go', tools: own })));
    expect(calls.map((call) => call.accountRefs?.fields)).toEqual([['name'], ['name']]);
    for (const { accountRefs } of calls) {
      expect(accountRefs?.fill(() => 'Me')).toMatchObject({ x: 'Me' });
      expect(refused(() => accountRefs?.fill(() => 'n'.repeat(500)))).toMatchObject(REFUSED);
    }
  });

  it('holds for an If, a switch, a loop, a called workflow and an agent, each naming what has no step of its own', async () => {
    const { calls, interpreter, model, run } = engine();
    const called: SubWorkflowCall[] = [];
    interpreter.setSubWorkflowRunner({
      run: (call) => {
        called.push(call);
        return Promise.resolve('called');
      },
    });
    const over: Condition = { left: TWICE, op: 'contains', right: 'zzz' };
    const body = plan(action('inside'));
    const nodes: Array<[DagNode, RegExp]> = [
      [{ kind: 'if', id: 'check', condition: over, guards: [] }, /^if "check": this step's input/],
      [
        { kind: 'switch', id: 'pick', cases: [{ condition: over }], guards: [] },
        /^switch "pick": this step's input/,
      ],
      [
        {
          kind: 'forEach',
          id: 'each',
          items: [TWICE] as never,
          itemVar: 'item',
          body,
          guards: [],
        },
        /^forEach "each": this step's input/,
      ],
      [
        { kind: 'callWorkflow', id: 'call', workflowId: 'w', input: { x: TWICE }, guards: [] },
        /^This step's input/,
      ],
      [agent({ input: TWICE }), /^This step's input/],
    ];
    for (const [node, message] of nodes) {
      await expect(run(plan(node))).rejects.toMatchObject({
        ...REFUSED,
        message: expect.stringMatching(message) as string,
      });
    }
    expect([calls, called, model.requests]).toEqual([[], [], []]);
    const loop = {
      kind: 'while',
      id: 'again',
      maxIterations: 2,
      condition: over,
      body,
      guards: [],
    } as DagNode;
    await expect(run(plan(loop))).rejects.toMatchObject({
      ...REFUSED,
      message: expect.stringMatching(/^while "again": /) as string,
    });
  });

  it("an agent's tool call too large is handed back to the model as the tool's error", async () => {
    const { calls, model, run } = engine(100, undefined, [
      { toolCalls: [{ id: 'c1', name: 'send', input: { y: 1 } }] },
      { text: 'sorry', toolCalls: [] },
    ]);
    const own = [{ ...tools[0], props: { x: TWICE } }] as DagAgentNode['tools'];
    const result = await run(plan(agent({ input: 'go', tools: own })));
    expect(result.outputs.ai).toMatchObject({ text: 'sorry' });
    expect(calls).toHaveLength(0);
    expect(JSON.stringify(model.requests[1])).toContain('input is too large');
  });

  it("counts what the model writes for a tool with the tool's own fields", async () => {
    const { calls, model, run } = engine(1_000, undefined, [
      { toolCalls: [{ id: 'c1', name: 'send', input: { y: 'z'.repeat(400) } }] },
      { toolCalls: [{ id: 'c2', name: 'send', input: { y: 'z' } }] },
      { text: 'done', toolCalls: [] },
    ]);
    const own = [{ ...tools[0], props: { x: '{{trigger.t}}'.repeat(13) } }] as DagAgentNode['tools'];
    await run(plan(agent({ input: 'go', tools: own })));
    expect(JSON.stringify(model.requests[1])).toContain('input is too large');
    expect(calls.map((call) => call.props)).toEqual([{ x: T.repeat(13), y: 'z' }]);
  });

  it('an If refused beside a running step waits for it before the run ends', async () => {
    let finish: () => void = () => undefined;
    const { calls, run } = engine(100, (input) =>
      input.actionId === 'act.slow'
        ? new Promise((done) => (finish = () => done('slow')))
        : Promise.resolve('ok'),
    );
    let ended = false;
    const running = run(
      plan(
        action('slow'),
        action('quick'),
        { kind: 'if', id: 'check', condition: { left: TWICE, op: 'truthy' }, guards: [guard('quick')] },
        action('after', {}, { guards: [guard('slow')] }),
      ),
    );
    void running.catch(() => (ended = true));
    await new Promise((later) => setTimeout(later, 20));
    expect(ended).toBe(false);
    finish();
    await expect(running).rejects.toMatchObject(REFUSED);
    expect(calls.map((call) => call.actionId)).toEqual(['act.slow', 'act.quick']);
  });

  it("is the step's recorded outcome, and a step that finished with a larger input keeps its own", async () => {
    const clock = new VirtualClock();
    const execute = async (wf: SimWorkflow, outputMax: number) => {
      const { calls, interpreter } = engine(outputMax);
      let settled: { outputs?: unknown; error?: unknown } | undefined;
      const durable = new SequencedDurableStep(simOps(new SimExecution(wf, () => 5), clock));
      void interpreter
        .run(plan(action('a', { x: TWICE })), {
          externalUserId: 'u',
          durable,
          initialScope: { trigger: { t: T } },
        })
        .then(
          ({ outputs }) => (settled = { outputs }),
          (error: unknown) => (settled = { error }),
        );
      await clock.drive(() => settled !== undefined);
      return { ...settled!, calls: calls.length };
    };
    const before = new SimWorkflow('before', clock);
    const finished = await execute(before, 0);
    expect(finished).toMatchObject({ outputs: { a: 'ok' }, calls: 1 });
    expect(await execute(before, 100)).toEqual({ ...finished, calls: 0 });

    const now = new SimWorkflow('now', clock);
    expect(await execute(now, 100)).toMatchObject({ error: REFUSED, calls: 0 });
    expect([...now.rows.values()].filter((op) => op.name === 'step|dag:a')).toMatchObject([
      { error: { message: stepInputTooLarge(400).message } },
    ]);
    expect(await execute(now, 0)).toMatchObject({ error: REFUSED, calls: 0 });
  });
});
