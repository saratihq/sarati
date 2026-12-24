import { Logger } from '@nestjs/common';
import { compileWorkflowIrDag, type ErrorOutputs } from '../compiler/compile-ir-dag';
import type { WorkflowIR } from '../ir/models';
import type { ManagedIntegrationProvider } from '../providers/managed-integration-provider';
import type { AgentModelPort } from './agent';
import { DagInterpreter } from './dag-interpreter';
import type { DagPlan } from './dag-plan';
import { planAncestors, waitsRoutedByStep } from './event-wait';
import { withVariables } from './run-names';

/** What a step reads after a failure an error output handled, on the real compiler and engine, in memory. */

type Step = [id: string, name: string, type: string, parameters: Record<string, unknown>];

/** `from>to`, `from!to` for an error output, `from~to` for an agent's tool, `from>1>to` for its output 1. */
function document(steps: Step[], wires: string): WorkflowIR {
  const kinds: Record<string, string> = { '>': 'main', '!': 'error', '~': 'tool' };
  return {
    version: '1',
    name: 'flow',
    description: '',
    nodes: steps.map(([id, name, node_type, parameters]) => ({
      id,
      name,
      node_type,
      type_version: 1,
      parameters,
      position: { x: 0, y: 0 },
      metadata: {},
    })),
    edges: wires.split(' ').map((wire, i) => {
      const [, from, kind, port, to] = /^(\w+)([>!~])(?:(\d)>)?(\w+)$/.exec(wire)!;
      return {
        id: `e${i}`,
        source_node_id: from!,
        source_port: Number(port ?? 0),
        target_node_id: to!,
        target_port: 0,
        port_type: kinds[kind!]!,
      };
    }),
    settings: { execution_order: 'v1', extra: {} },
    metadata: {},
  };
}

/** Runs it, its actions answering with their `text` or failing where they have `fails`, and tells what each was given. */
async function run(
  steps: Step[],
  wires: string,
  errorOutputs: ErrorOutputs = 'paths',
  model?: AgentModelPort,
) {
  const given: Record<string, unknown[]> = {};
  const provider = {
    key: 'memory',
    runAction: ({ props, stepName }: { props: Record<string, unknown>; stepName: string }) => {
      (given[stepName] ??= []).push(props.text);
      if (props.fails === true) return Promise.reject(new Error(`${stepName} said no`));
      return Promise.resolve({ output: { text: `${stepName}'s`, rows: ['r1', 'r2'] } });
    },
  } as unknown as ManagedIntegrationProvider;
  const plan = compileWorkflowIrDag(document(steps, wires), undefined, undefined, errorOutputs);
  const interpreter = new DagInterpreter(provider, undefined, undefined, undefined, model);
  try {
    const initialScope = withVariables({ trigger: {} }, { city: 'Dubai', limit: 3 });
    const { outputs } = await interpreter.run(plan, { externalUserId: 'u', initialScope });
    return { given, outputs, error: null };
  } catch (err) {
    return { given, outputs: {}, error: (err as Error).message };
  }
}

const step = (id: string, name: string, text?: unknown, over: Record<string, unknown> = {}): Step => [
  id,
  name,
  'text.concat',
  { text, ...over },
];
const FETCH = step('a', 'Fetch', '', { fails: true });

describe('what a step reads after a failure its error output handled', () => {
  beforeAll(() => Logger.overrideLogger(false));

  it('takes the first alternative that has a value, where the paths meet again', async () => {
    const { given, error } = await run(
      [
        FETCH,
        step('f', 'Ask again', '{{a.error.message}}'),
        step('c', 'Send', 'Dear {{a.text ?? f.text ?? "you"}}'),
      ],
      'a>c a!f f>c',
    );
    expect(error).toBeNull();
    expect(given).toEqual({ Fetch: [''], 'Ask again': ['Fetch said no'], Send: ["Dear Ask again's"] });
  });

  it('takes the message of what failed before the alternatives behind it', async () => {
    const { given } = await run(
      [FETCH, step('c', 'Tell', '{{a.error.message ?? "none"}} / {{a.error.code ?? "none"}}')],
      'a!c',
    );
    expect(given.Tell).toEqual(['Fetch said no / none']);
  });

  it('is refused a value that isn’t there, by the names people gave their steps', async () => {
    const { given, error } = await run(
      [FETCH, step('f', 'Ask again', ''), step('c', 'Send', '{{a.text}}')],
      'a>c a!f f>c',
    );
    expect(error).toBe(
      '"Send" reads "text" from "Fetch", which failed. Write {{a.text ?? ...}} to say what to use then.',
    );
    expect(given.Send).toBeUndefined();
  });

  it.each([
    ['{{a.text??f.text}}', '{{a.text ?? f.text}}'],
    ['{{a.text??$vars.city}}', '{{a.text ?? $vars.city}}'],
    ['{{a.text ?? a.other??"none"}}', '{{a.text ?? a.other ?? "none"}}'],
  ])('is refused %s, whose ?? lacks its spaces, by what to write instead', async (tight, spaced) => {
    const { error } = await run([FETCH, step('f', 'Ask again', ''), step('c', 'Send', tight)], 'a>c a!f f>c');
    expect(error).toMatch(/^"Send" reads "text.* from "Fetch".*, which failed\. /);
    expect(error).toContain(`which failed. Put a space on each side of ??: ${spaced}`);
  });

  it('is told of the spaces before what a loop fills in, where there is a loop', async () => {
    const again = {
      mode: 'while',
      max_iterations: 2,
      condition: { left: '{{loopRound}}', op: 'lt', right: 1 },
    };
    const loop: Step[] = [['l', 'Again', 'orchestr:loop', again], step('x', 'Look', '')];
    for (const name of ['loopRound', 'item.x']) {
      const steps = [FETCH, step('f', 'Ask again', ''), step('c', 'Send', `{{a.text??${name}}}`)];
      const looped = await run([...steps, ...loop], 'f>l l>x a>c a!f f>c');
      expect(looped.error).toContain(`Put a space on each side of ??: {{a.text ?? ${name}}}`);
      expect((await run(steps, 'a>c a!f f>c')).error).toContain(`Write {{a.text??${name} ?? ...}}`);
    }
  });

  describe.each(['paths', 'lanes'] as const)(
    'takes a variable behind a ??, error outputs being %s',
    (rule) => {
      const START = step('s', 'Start', '');

      it.each<[string, unknown, unknown]>([
        ['where a step gave no such value', '{{s.none ?? $vars.city}}', 'Dubai'],
        ['with its type', '{{s.none ?? $vars.limit}}', 3],
        ['inside a text', 'To {{s.none ?? $vars.city}}!', 'To Dubai!'],
        ['behind two in a row', '{{s.none ?? trigger.none ?? $vars.city}}', 'Dubai'],
        ['in a list', ['{{s.none ?? $vars.city}}', '{{$vars.city}}'], ['Dubai', 'Dubai']],
        ['in an object', { to: { city: '{{s.none ?? $vars.city}}' } }, { to: { city: 'Dubai' } }],
        ['only where there is no value', '{{s.text ?? $vars.city}}', "Start's"],
      ])('%s', async (_says, text, value) => {
        const { given, error } = await run([START, step('c', 'Send', text)], 's>c', rule);
        expect(error).toBeNull();
        expect(given.Send).toEqual([value]);
      });

      it('where the step it reads failed', async () => {
        const { given } = await run([FETCH, step('h', 'Tell', '{{a.text ?? $vars.city}}')], 'a!h', rule);
        expect(given.Tell).toEqual(['Dubai']);
      });

      it.each(['$vars.city', 'vars$.city'])('and quotes %s as it was written', async (name) => {
        const unknown = `{{ghost.x ?? ${name}}}`;
        expect((await run([START, step('c', 'Send', unknown)], 's>c', rule)).error).toBe(
          `Reference ${unknown} points at unknown step "ghost"`,
        );
      });

      it.each(['vars$.city', 'vars$'])('and never one written as %s', async (name) => {
        const { given, error } = await run(
          [START, step('c', 'Send', `To {{s.none ?? ${name}}}`)],
          's>c',
          rule,
        );
        expect([given.Send, error]).toEqual([['To '], null]);
      });

      it('in an If, a Switch and a loop’s list', async () => {
        const read = { left: '{{s.none ?? $vars.city}}', op: 'eq', right: 'Dubai' };
        const { given, error } = await run(
          [
            START,
            ['i', 'Is it Dubai', 'orchestr:if', read],
            ['w', 'Which', 'orchestr:switch', { cases: [read] }],
            ['l', 'Each', 'orchestr:loop', { items: '["{{s.none ?? $vars.city}}"]' }],
            step('y', 'Yes', 'if'),
            step('n', 'No', 'if'),
            step('c', 'Case', 'switch'),
            step('o', 'Other', 'switch'),
            step('b', 'Round', '{{item}}'),
          ],
          's>i i>y i>1>n s>w w>c w>1>o s>l l>b',
          rule,
        );
        expect(given).toMatchObject({ Yes: ['if'], Case: ['switch'], Round: ['Dubai'] });
        expect(given).not.toHaveProperty('No');
        expect(given).not.toHaveProperty('Other');
        expect(error).toBeNull();
      });
    },
  );

  it('gives a step that only runs after the failure all of what failed', async () => {
    const { given } = await run([FETCH, step('f', 'Tell', '{{a}}')], 'a!f');
    expect(given.Tell).toEqual([{ error: { message: 'Fetch said no' }, __errored: true }]);
  });

  it('handles the reading step’s own failure by its own error output', async () => {
    const { given, error } = await run(
      [
        FETCH,
        step('f', 'Ask again', ''),
        step('c', 'Send', '{{a}}'),
        step('h', 'Tell', '{{c.error.message}}'),
      ],
      'a>c a!f f>c c!h',
    );
    expect(error).toBeNull();
    expect(given.Tell).toEqual([
      '"Send" reads "Fetch", which failed. Write {{a ?? ...}} to say what to use then.',
    ]);
  });

  it.each<[string, Step, string]>([
    ['an If', ['c', 'Is there one', 'orchestr:if', { left: '{{a.text}}', op: 'truthy' }], '"Is there one"'],
    [
      'a Switch',
      ['c', 'Which', 'orchestr:switch', { cases: [{ left: '{{a.text}}', op: 'eq', right: 'x' }] }],
      '"Which"',
    ],
  ])('ends the run at %s that reads one', async (_, router, by) => {
    const { error } = await run([FETCH, step('f', 'Ask again', ''), router], 'a>c a!f f>c');
    expect(error).toBe(
      `${by} reads "text" from "Fetch", which failed. Write {{a.text ?? ...}} to say what to use then.`,
    );
  });

  it('goes through the list of the other path', async () => {
    const { given } = await run(
      [
        FETCH,
        step('f', 'Ask again', ''),
        ['l', 'Each', 'orchestr:loop', { items: '{{a.rows ?? f.rows}}' }],
        step('x', 'Write', '{{item}}'),
      ],
      'a>l a!f f>l l>x',
    );
    expect(given.Write).toEqual(['r1', 'r2']);
  });

  it('reads the round before in a loop, and its own round in the loop’s test', async () => {
    const loop = (left: string): Step => [
      'l',
      'Until done',
      'orchestr:loop',
      { mode: 'while', condition: { left, op: 'truthy' }, max_iterations: 2 },
    ];
    const body = [FETCH, step('f', 'Tell', '{{loopPrev.a.text ?? "first"}}')];
    const { given, error } = await run([loop('{{a.text ?? "again"}}'), ...body], 'l>a a!f');
    expect(error).toBeNull();
    expect(given.Tell).toEqual(['first', 'first']);
    expect((await run([loop('{{a.text}}'), ...body], 'l>a a!f')).error).toBe(
      '"Until done" reads "text" from "Fetch", which failed. Write {{a.text ?? ...}} to say what to use then.',
    );
  });

  it('takes the error output of a step that is set to Continue as well', async () => {
    const { given } = await run(
      [
        step('a', 'Fetch', '', { fails: true, onError: 'continue' }),
        step('f', 'Tell', ''),
        step('b', 'Send', ''),
      ],
      'a>b a!f',
    );
    expect(Object.keys(given)).toEqual(['Fetch', 'Tell']);
  });

  it('gives an agent the error when a tool of it reads one, and lets an agent’s partial answer be read', async () => {
    const told: string[] = [];
    const model: AgentModelPort = {
      askAgainIn: () => null,
      call: ({ messages, tools }) => {
        told.push(...messages.filter((m) => m.role === 'tool').map((m) => JSON.stringify(m.content)));
        return Promise.resolve({
          text: 'half an answer',
          toolCalls: tools.map(({ name }) => ({ id: `${name}${told.length}`, name, input: {} })),
        });
      },
    };
    const { given, error } = await run(
      [
        FETCH,
        step('f', 'Ask again', ''),
        ['g', 'Think', 'orchestr:agent', { max_steps: 1 }],
        step('s', 'Look up', '{{a.text}}'),
        step('h', 'Tell', '{{g.text}}'),
        step('c', 'Send', '{{g.text ?? h.text}}'),
      ],
      'a>g a!f f>g g~s g!h g>c h>c',
      'paths',
      model,
    );
    expect(error).toBeNull();
    expect(given['Look up']).toBeUndefined();
    expect(given.Tell).toEqual(['half an answer']);
    expect(given.Send).toEqual(["Tell's"]);
  });

  it('reads as before in a plan whose error output is a plan of its own', async () => {
    const { given, error } = await run([FETCH, step('f', 'Tell', '{{a.text}}')], 'a!f', 'lanes');
    expect(error).toBeNull();
    expect(given.Tell).toEqual([undefined]);
  });
});

describe('waits around an error output', () => {
  const wait = (id: string): Step => [id, id, 'orchestr:wait_for_event', { topic: 'ok' }];
  const compiled = (steps: Step[], wires: string): DagPlan =>
    compileWorkflowIrDag(document(steps, wires), undefined, undefined, 'paths');

  it('lie behind the step that fails, and beside what doesn’t wait for it', () => {
    const plan = compiled([FETCH, wait('w'), step('b', 'Beside', ''), wait('v')], 'a!w b>v');
    const at = (id: string): number => plan.nodes.findIndex((node) => node.id === id);
    expect([...planAncestors(plan)[at('w')]!]).toEqual([at('a')]);
    expect([...waitsRoutedByStep(plan)].map(({ id }) => id).sort()).toEqual(['v', 'w']);
  });
});
