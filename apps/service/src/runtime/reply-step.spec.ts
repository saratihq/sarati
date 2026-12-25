import { compileForRun } from '../compiler/compile-for-run';
import { emptySettings, type IREdge, type IRNode, type WorkflowIR } from '../ir/models';
import type { ManagedIntegrationProvider } from '../providers/managed-integration-provider';
import type { AgentStep, ModelTurn } from './agent';
import { ScriptedAgentModel } from './agent.testkit';
import { DagInterpreter } from './dag-interpreter';
import type { RunResult } from './run-plan';

const node = (id: string, node_type: string, parameters: Record<string, unknown> = {}): IRNode => ({
  id,
  name: id,
  node_type,
  type_version: 1,
  parameters,
  position: { x: 0, y: 0 },
  metadata: {},
});
const say = (id: string, says: string) => node(id, 'text.concat', { says });
const reply = (id: string, answer: unknown, more: Record<string, unknown> = {}) =>
  node(id, 'orchestr:respond', { answer, ...more });

/** `a>b` from output 0, `a>b:1` from output 1, `a>b:0:error` from the error output. */
const wires = (text: string): IREdge[] =>
  text.split(' ').map((wire) => {
    const [, source, target, port, type] = /^(\w+)>(\w+)(?::(\d))?(?::(\w+))?$/.exec(wire)!;
    return {
      id: wire,
      source_node_id: source!,
      source_port: Number(port ?? 0),
      target_node_id: target!,
      target_port: 0,
      port_type: type ?? 'main',
    };
  });

const drawn = (nodes: IRNode[], edges: string): WorkflowIR => ({
  version: '1',
  name: 'asked',
  description: '',
  nodes: [node('start', 'orchestr:chat'), ...nodes],
  edges: wires(edges),
  settings: emptySettings(),
  metadata: {},
});

/** What a run gave whoever waited for it, after which steps, and how it ended. */
interface Ran {
  told: { value: unknown; after: string[] }[];
  result: RunResult | Error;
}

const interpreterOf = (provider: ManagedIntegrationProvider): DagInterpreter =>
  new DagInterpreter(provider, undefined, undefined, undefined, undefined, undefined, undefined, 2_000);

/** Each app step gives what it `says`; one that says `boom` fails, one that says `slow` takes a while. */
async function ran(
  nodes: IRNode[],
  edges: string,
  { pins, filled = 0 }: { pins?: Record<string, unknown>; filled?: number } = {},
): Promise<Ran> {
  const done: string[] = [];
  const provider = {
    key: 'memory',
    runAction: async ({ props: { says } }: { props: { says: string } }) => {
      if (says === 'slow') await new Promise((resolve) => setTimeout(resolve, 20));
      done.push(says);
      if (says === 'boom') throw new Error('boom');
      return { output: says };
    },
  } as unknown as ManagedIntegrationProvider;
  const interpreter = interpreterOf(provider);
  const told: Ran['told'] = [];
  interpreter.answers.listen('run', ({ value }) => told.push({ value, after: [...done] }));
  const result = await interpreter
    .run(compileForRun(drawn(nodes, edges)), {
      externalUserId: 'u',
      runId: 'run',
      initialScope: { trigger: { chatInput: 'hi', ...(filled && { file: 'x'.repeat(filled) }) } },
      ...(pins && { pins }),
    })
    .catch((err: Error) => err);
  return { told, result };
}

const warningsOf = (result: RunResult | Error): Record<string, string[]> =>
  Object.fromEntries(
    (result as RunResult).trace.flatMap(({ nodeId, warnings }) => (warnings ? [[nodeId, warnings]] : [])),
  );

const ALREADY = ['This run had already answered, so nobody gets this reply.'];

describe('a Reply step', () => {
  it('answers as it runs, its references filled in, and the run goes on', async () => {
    const { told, result } = await ran(
      [
        say('ask', 'Ada'),
        reply('reply', 'Hello {{ask}}, you said {{trigger.chatInput}}'),
        say('save', 'saved'),
      ],
      'start>ask ask>reply reply>save',
    );
    expect(told).toEqual([{ value: 'Hello Ada, you said hi', after: ['Ada'] }]);
    expect(result).toMatchObject({ outputs: { reply: 'Hello Ada, you said hi', save: 'saved' } });
  });

  it('gives a whole value as it is, and null for one that isn’t there', async () => {
    expect((await ran([reply('reply', '{{trigger}}')], 'start>reply')).told[0]!.value).toEqual({
      chatInput: 'hi',
    });
    const { told, result } = await ran([reply('reply', '{{trigger.missing}}')], 'start>reply');
    expect(told[0]!.value).toBeNull();
    expect(warningsOf(result).reply).toEqual([expect.stringContaining('trigger.missing')]);
  });

  it('answers once: a later one says that the run had already answered', async () => {
    const { told, result } = await ran([reply('one', 'first'), reply('two', 'second')], 'start>one one>two');
    expect(told.map(({ value }) => value)).toEqual(['first']);
    expect(warningsOf(result)).toEqual({ two: ALREADY });
    expect((result as RunResult).outputs.two).toBe('second');
  });

  it('lets the faster of two ways answer', async () => {
    const { told, result } = await ran(
      [say('a', 'slow'), reply('one', 'late'), reply('two', 'soon')],
      'start>a a>one start>two',
    );
    expect(told).toEqual([{ value: 'soon', after: [] }]);
    expect(warningsOf(result)).toEqual({ one: ALREADY });
  });

  it('answers in the first round of a loop only', async () => {
    const { told, result } = await ran(
      [node('loop', 'orchestr:loop', { items: '["a", "b"]' }), reply('reply', 'for {{item}}')],
      'start>loop loop>reply',
    );
    expect(told.map(({ value }) => value)).toEqual(['for a']);
    expect(warningsOf(result)).toEqual({ 'loop#1/reply': ALREADY });
  });

  it('has answered when a later step fails the run', async () => {
    const { told, result } = await ran(
      [reply('reply', 'done'), say('save', 'boom')],
      'start>reply reply>save',
    );
    expect(told.map(({ value }) => value)).toEqual(['done']);
    expect(result).toBeInstanceOf(Error);
  });

  it('answers nothing on a way the run doesn’t take, or after a step that fails', async () => {
    const asked = node('if', 'orchestr:if', { left: '{{trigger.chatInput}}', op: 'eq', right: 'bye' });
    expect((await ran([asked, reply('reply', 'done')], 'start>if if>reply')).told).toEqual([]);
    expect((await ran([say('save', 'boom'), reply('reply', 'done')], 'start>save save>reply')).told).toEqual(
      [],
    );
  });

  it('that fails has not answered, so the next one does', async () => {
    const tooLong = 'x'.repeat(3_000);
    const { told, result } = await ran(
      [reply('one', tooLong, { onError: 'continue' }), reply('two', 'Sorry')],
      'start>one one>two',
    );
    expect(told.map(({ value }) => value)).toEqual(['Sorry']);
    expect((result as RunResult).outputs.one).toMatchObject({ __errored: true });
    expect(warningsOf(result)).toEqual({});
    const stopped = await ran([reply('one', tooLong), reply('two', 'Sorry')], 'start>one one>two');
    expect(stopped).toMatchObject({ told: [], result: expect.any(Error) });
  });

  it('that takes its run over the most data it may hold has not answered, so the next one does', async () => {
    const steps = [reply('one', 'x'.repeat(1_500), { onError: 'continue' }), reply('two', 'Sorry')];
    const most = 32 * 1024 * 1024;
    const { told, result } = await ran(steps, 'start>one one>two', { filled: most - 1_300 });
    expect(told.map(({ value }) => value)).toEqual(['Sorry']);
    expect((result as RunResult).outputs.one).toMatchObject({
      error: { message: expect.stringContaining('more data than one run can keep') },
    });
  });

  it('that is pinned answers nobody', async () => {
    const { told, result } = await ran([reply('reply', 'live')], 'start>reply', {
      pins: { reply: 'pinned' },
    });
    expect(told).toEqual([]);
    expect(result).toMatchObject({ outputs: { reply: 'pinned' } });
  });

  it('ends what a chat is shown of the steps an agent takes', async () => {
    const live: AgentStep[] = [];
    const turn = (text: string): ModelTurn => ({ text, toolCalls: [] });
    const interpreter = new DagInterpreter(
      { key: 'memory' } as unknown as ManagedIntegrationProvider,
      undefined,
      undefined,
      undefined,
      new ScriptedAgentModel([turn('hello'), turn('for the notes')]),
      undefined,
      { publish: (_channel, step) => live.push(step) },
    );
    const agent = (id: string) => node(id, 'orchestr:agent', { input: 'hi', max_steps: 2 });
    const { outputs } = await interpreter.run(
      compileForRun(
        drawn(
          [agent('ask'), reply('reply', '{{ask.text}}'), agent('note')],
          'start>ask ask>reply reply>note',
        ),
      ),
      { externalUserId: 'u', initialScope: { trigger: {} }, chatChannelKey: 'chat' },
    );
    expect(outputs.note).toMatchObject({ text: 'for the notes' });
    expect(new Set(live.map(({ text }) => text))).toEqual(new Set(['hello']));
  });

  it('tells nobody who has stopped waiting', () => {
    const interpreter = new DagInterpreter({ key: 'memory' } as unknown as ManagedIntegrationProvider);
    const told = jest.fn();
    interpreter.answers.listen('run', told)();
    interpreter.answers.give('run', { value: 1 });
    expect(told).not.toHaveBeenCalled();
  });
});
