import { type AuthoringFacts, validateForSave } from '../compose/author-validation';
import { CodeRunner } from '../runtime/code-runner';
import type { DagCodeNode, DagPlan } from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';
import { planRefusal } from '../runtime/plan-size';
import { withVariables } from '../runtime/run-names';
import { RuntimeCompiler } from '../runtime/runtime-compiler';
import type { WorkflowIR } from '../ir/models';

type Node = { id: string; node_type: string; parameters: Record<string, unknown> };
const code = (id: string, text: string, language?: string): Node => ({
  id,
  node_type: 'orchestr:code',
  parameters: { code: text, ...(language ? { language } : {}) },
});
const wire = (from: string, to: string, port_type = 'main') => ({
  id: `${from}>${to}`,
  source_node_id: from,
  source_port: 0,
  target_node_id: to,
  target_port: 0,
  port_type,
});
const document = (nodes: Node[], edges: unknown[] = []): WorkflowIR =>
  ({
    name: 'w',
    nodes: nodes.map((node) => ({ ...node, name: node.id, type_version: 1, metadata: {} })),
    edges,
  }) as unknown as WorkflowIR;
const compile = (nodes: Node[], edges?: unknown[]): DagPlan =>
  new RuntimeCompiler().compile(document(nodes, edges));
const codesOf = (plan: DagPlan): DagCodeNode[] =>
  plan.nodes.flatMap((node) => [
    ...(node.kind === 'code' ? [node] : []),
    ...childPlans(node).flatMap(codesOf),
  ]);

describe('$vars in a Code step', () => {
  const runner = new CodeRunner();
  afterAll(() => runner.stop());

  /** What `text` answers in a run given `values`, as this release and an earlier one hand it over. */
  const run = (text: string, values: Record<string, unknown> = {}, language?: string): Promise<unknown> => {
    const [node] = codesOf(compile([code('sum', text, language)]));
    const steps = withVariables({ trigger: { n: 1 }, fetch: { total: 5 } }, values);
    return runner.run({ code: node!.code, input: { steps, trigger: steps.trigger } });
  };
  const sales = { channel: '#sales', limit: 0, on: false, empty: '' };

  it.each([
    ['one by its name', 'return $vars.channel;', '#sales'],
    ['one by a name in brackets', 'const name = "channel"; return $vars[name];', '#sales'],
    [
      'a number, a yes or no and an empty text as they are',
      'return [$vars.limit, $vars.on, $vars.empty];',
      [0, false, ''],
    ],
    [
      'several taken out at once',
      'const { channel, limit } = $vars; return [channel, limit];',
      ['#sales', 0],
    ],
    ['all of them', 'return $vars;', sales],
    ['all of them spread', 'return { ...$vars };', sales],
    ['all of them after a wait', 'return await $vars;', sales],
    ['their names', 'return Object.keys($vars);', Object.keys(sales)],
    [
      'whether one is there, which never throws',
      'return ["channel" in $vars, "team" in $vars];',
      [true, false],
    ],
    ['them inside a text', 'return `${$vars}`;', '[object Object]'],
    [
      'none in steps',
      'return [Object.keys(steps), steps.vars$ === undefined, $vars.on];',
      [['trigger', 'fetch'], true, false],
    ],
    ['a last line that is a comment', 'return $vars.channel; // done', '#sales'],
    ['code that waits', 'const a = await Promise.resolve(1);\nreturn [a, $vars.channel];', [1, '#sales']],
  ])('reads %s', async (_, text, answer) => {
    expect(await run(text, sales)).toEqual(answer);
  });

  it('reads one in TypeScript', async () => {
    expect(await run('const to: string = $vars.channel;\nreturn to;', sales, 'ts')).toBe('#sales');
  });

  it.each([
    ['const', 'const $vars = { channel: "mine" }; return $vars.channel;'],
    ['let', 'let $vars = { channel: "mine" }; return $vars.channel;'],
    ['var', 'var $vars = { channel: "mine" }; return $vars.channel;'],
    ['function', 'function $vars() { return "mine"; } return $vars();'],
    ['class', 'class $vars { static channel = "mine" } return $vars.channel;'],
    ['parameter', 'return (($vars) => $vars)("mine");'],
  ])('leaves a $vars of its own alone: %s', async (_, text) => {
    expect(await run(text, sales)).toBe('mine');
  });

  it.each([
    ['missing', 'return $vars.team;', 'team'],
    ['written with a capital', 'return $vars.Channel;', 'Channel'],
    ['in brackets', 'return $vars["the team"];', 'the team'],
    ['every object has', 'return $vars.constructor;', 'constructor'],
    ['taken out with another', 'const { channel, team } = $vars; return team;', 'team'],
  ])('throws for a name that is not set: %s', async (_, text, name) => {
    await expect(run(text, sales)).rejects.toThrow(`This run has no value for the variable "${name}"`);
  });

  it('reads one named like something every object has, and changes none', async () => {
    expect(await run('return $vars.constructor;', { constructor: 'x' })).toBe('x');
    await expect(run('$vars.channel = "#other"; return 1;', sales)).rejects.toThrow('read-only');
  });

  it.each([
    ['JavaScript', undefined],
    ['TypeScript', 'ts'],
  ])('leaves the line of an error where the person wrote it: %s', async (_, language) => {
    const text = 'const a = 1;\n\ntry { a.b.c; } catch (e) { return e.stack.match(/:(\\d+)/)[1]; }';
    const plain = codesOf(compile([code('sum', text, language)]))[0]!;
    const line = async (snippet: string): Promise<number> =>
      Number(await runner.run({ code: snippet, input: { steps: {}, trigger: 1 } }));
    const [reads, drops] = codesOf(
      compile([code('a', `${text}\nvoid $vars;`, language), code('b', text, language)]),
    );
    expect(reads!.takesVars).toBe(true);
    expect(drops!.code).not.toBe(plain.code);
    const written = await line(plain.code);
    expect(written).toBeGreaterThan(3);
    expect([await line(reads!.code), await line(drops!.code)]).toEqual([written, written]);
  });

  it('says where code that does not parse goes wrong as it does without', async () => {
    const failing = (text: string): Promise<string> =>
      run(text, sales).then(
        () => 'ran',
        (err: Error) => err.message,
      );
    expect(await failing('const a = ;\nreturn $vars.channel;')).toBe(await failing('const a = ;\nreturn 1;'));
  });
});

describe('which Code steps take the variables out', () => {
  const loop: Node = { id: 'each', node_type: 'orchestr:loop', parameters: { items: '{{trigger.list}}' } };
  const says: Node = { id: 'say', node_type: 'text.concat', parameters: { texts: ['{{$vars.x}}'] } };
  const calls: Node = {
    id: 'call',
    node_type: 'orchestr:call_workflow',
    parameters: { workflow_id: 'other', input: {} },
  };
  const all = 'return steps; // all';
  const taking = (plan: DagPlan): Record<string, 'reads' | 'drops' | 'as it was'> =>
    Object.fromEntries(
      codesOf(plan).map(({ id, code: text, takesVars }) => [
        id,
        takesVars ? 'reads' : text === all ? 'as it was' : 'drops',
      ]),
    );

  it('is every one where one mentions them, in a loop and in an error output too', () => {
    const plan = compile(
      [code('a', all), loop, code('b', 'return $vars.x;'), code('c', all)],
      [wire('a', 'each'), wire('each', 'b'), wire('a', 'c', 'error')],
    );
    expect(plan.allVars).toBe(true);
    expect(plan).not.toHaveProperty('vars');
    expect(taking(plan)).toEqual({ a: 'drops', b: 'reads', c: 'drops' });
  });

  it('is every one where another step reads one, which needs no others for it', async () => {
    const plan = compile(
      [code('a', `const steps_ = 1; const { fetch } = steps; ${all}`), says],
      [wire('a', 'say')],
    );
    expect(taking(plan)).toEqual({ a: 'drops' });
    expect(plan).not.toHaveProperty('allVars');

    // An earlier release hands a Code step whatever its run holds.
    const steps = withVariables({ fetch: 5 }, { x: 'secret' });
    const runner = new CodeRunner();
    const input = { steps, trigger: null };
    expect(await runner.run({ code: codesOf(plan)[0]!.code, input })).toEqual({ fetch: 5 });
    const own = compile([code('a', 'const steps = 1; return steps;'), says], [wire('a', 'say')]);
    expect(await runner.run({ code: codesOf(own)[0]!.code, input })).toBe(1);
    await runner.stop();
  });

  it('is none where a step only calls a workflow, as its own run is given no variable', () => {
    const plan = compile([code('a', all), calls], [wire('a', 'call')]);
    expect(taking(plan)).toEqual({ a: 'as it was' });
  });

  it.each(['return steps;', 'return my$vars;', 'return $varsity;', 'return a$vars$;'])(
    'is none in a workflow that reads none, whose code stays as it is: %s',
    (text) => {
      const plan = compile([code('a', text)]);
      expect(codesOf(plan)).toEqual([{ kind: 'code', id: 'a', name: 'a', code: text, guards: [] }]);
      expect(Object.keys(plan)).toEqual(['id', 'nodes']);
    },
  );
});

describe('the size of a workflow whose Code steps read variables', () => {
  /** 99 Code steps that share an error path of 99 more, which leads back to the second and so is copied for each; `reading` of them all read a variable. */
  const judged = (reading: number): (string | undefined)[] => {
    const text = (i: number): string => (i < reading ? 'return $vars.channel;' : 'return 1;');
    const ids = Array.from({ length: 198 }, (_, i) => `s${i}`);
    const lane = ids.slice(99);
    const doc = document(
      ids.map((id, i) => code(id, text(i))),
      [
        ...ids.slice(0, 99).map((id) => wire(id, lane[0]!, 'error')),
        ...lane.slice(1).map((id, i) => wire(lane[i]!, id)),
        wire(ids[0]!, ids[1]!),
        wire(lane.at(-1)!, ids[1]!),
      ],
    );
    const facts = {
      controlTypes: new Set(['orchestr:code']),
      authOf: () => 'none',
      isTriggerType: () => false,
      offersTrigger: () => false,
    } as unknown as AuthoringFacts;
    const saved = validateForSave(doc as unknown as Record<string, unknown>, facts).errors.map((e) => e.code);
    const started = planRefusal(new RuntimeCompiler().compile(doc));
    return [saved.join(), started?.details?.code as string | undefined];
  };

  it('is the same to a save and to a start, and one that reads them in a step or two still fits', () => {
    expect(judged(0)).toEqual(['', undefined]);
    expect(judged(2)).toEqual(['', undefined]);
    expect(judged(198)).toEqual(['plan_too_large', 'plan_too_large']);
  });
});
