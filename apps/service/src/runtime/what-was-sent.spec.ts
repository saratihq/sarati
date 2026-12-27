import type { ManagedIntegrationProvider } from '../providers/managed-integration-provider';
import { PassThroughDurableStep } from '../providers/durable-step';
import { type RunLimits, stepLimitReached } from '../entitlements/run-limits';
import type { AgentModelPort } from './agent';
import { DagInterpreter } from './dag-interpreter';
import type { DagNode } from './dag-plan';
import { beforeSending, bothSent, havingSent, type Sent, sentBefore } from './what-was-sent';
import type { RunMeter } from './run-meter';
import type { RunRecorder } from './run-recorder.service';

describe('what a failed step sent', () => {
  it('is unknown of an error nobody marked', () => {
    expect(sentBefore(new Error('x'))).toBeUndefined();
    expect(sentBefore('x')).toBeUndefined();
  });

  it('is what was last said of the error', () => {
    const err = new Error('x');
    expect(sentBefore(havingSent(err, 'refused'))).toBe('refused');
    expect(sentBefore(havingSent(err, undefined))).toBeUndefined();
  });

  it('is unknown of two tries as soon as it is of one', () => {
    expect(bothSent('nothing', 'nothing')).toBe('nothing');
    expect(bothSent('nothing', 'refused')).toBe('refused');
    expect(bothSent('refused', 'nothing')).toBe('refused');
    expect(bothSent('unanswered', 'unanswered')).toBe('unanswered');
    expect(bothSent('nothing', 'unanswered')).toBe('unanswered');
    expect(bothSent('unanswered', 'refused')).toBeUndefined();
    expect(bothSent(undefined, 'refused')).toBeUndefined();
    expect(bothSent('nothing', undefined)).toBeUndefined();
  });

  it('is everything where a step failed before it sent anything', async () => {
    const failed = beforeSending(() => {
      throw new Error('no account');
    });
    expect(sentBefore(await failed.catch((err: unknown) => err))).toBe('nothing');
  });
});

describe('what a run says a failed step sent', () => {
  type Known = Sent | 'may have worked';
  const failing = (sent: Known): Error =>
    havingSent(new Error(sent), sent === 'may have worked' ? undefined : sent);

  /** What the durable record is handed of each op that failed. */
  class Handed extends PassThroughDurableStep {
    readonly failed: Record<string, Known> = {};

    override run<T>(name: string, fn: () => Promise<T>): Promise<T> {
      return super.run(name, fn).catch((err: unknown) => {
        this.failed[name] = sentBefore(err) ?? 'may have worked';
        throw err;
      });
    }
  }

  // Calls its one tool, then answers.
  const model: AgentModelPort = {
    askAgainIn: () => null,
    call: ({ messages }) =>
      Promise.resolve({
        text: 'done',
        toolCalls: messages.length > 1 ? [] : [{ id: 'c1', name: 'post', input: {} }],
      }),
  };

  /** Runs `node` in a run whose record says whether it begins for the first time, each try or call failing as `tries` say, or `refusal` refusing the op before it; what it says of the op `op`. */
  async function sentBy(
    node: DagNode,
    tries: Known[],
    first = true,
    op = `p:${node.id}`,
    refusal?: Error,
  ): Promise<Known> {
    const none = (): Promise<void> => Promise.resolve();
    const durable = new Handed();
    const left = [...tries];
    const fails = () => Promise.reject(failing(left.shift()!));
    const recorder = {
      ...{ runStarted: none, runFinished: none, stepFinished: none, stepAttempts: none, stepWarnings: none },
      ...{ stepTryFailed: none, stepTryBegins: none, stepMovedOn: none },
      stepStarted: () => Promise.resolve(first),
      isStopped: () => Promise.resolve(false),
      failedTries: () => Promise.resolve(null),
      stepRefusal: () => Promise.resolve(null),
    } as unknown as RunRecorder;
    const provider = { runAction: fails } as unknown as ManagedIntegrationProvider;
    const interpreter = new DagInterpreter(
      provider,
      undefined,
      undefined,
      undefined,
      model,
      undefined,
      undefined,
      100,
    );
    interpreter.setSubWorkflowRunner({ run: fails });
    const initialScope = { trigger: 'x'.repeat(1_000) };
    const meter: RunMeter = {
      charge: () => (refusal ? Promise.reject(refusal) : Promise.resolve()),
      resuming: () => Promise.resolve(),
    };
    const limited = { limits: { 'run.steps': 1 } as RunLimits, meter };
    await interpreter
      .run(
        { id: 'p', nodes: [node] },
        { externalUserId: 'u', runId: 'r', recorder, durable, initialScope, ...limited },
      )
      .catch(() => undefined);
    expect(left).toEqual([]);
    return durable.failed[op]!;
  }

  const action = (tries: number, props = {}): DagNode => ({
    ...{ kind: 'action', id: 'a', actionId: 'act.a', props, guards: [] },
    retry: { maxAttempts: tries, backoffMs: 0 },
  });

  it.each<[Known[], Known]>([
    [['refused'], 'refused'],
    [['nothing', 'nothing'], 'nothing'],
    [['refused', 'nothing'], 'refused'],
    [['may have worked', 'nothing', 'refused'], 'may have worked'],
    [['refused', 'may have worked'], 'may have worked'],
    [['unanswered', 'nothing', 'unanswered'], 'unanswered'],
  ])('is what all its tries sent together: %j', async (tries, sent) => {
    expect(await sentBy(action(tries.length), tries)).toBe(sent);
  });

  it('is unknown of a step that had begun before the service went down', async () => {
    expect(await sentBy(action(1), ['refused'], false)).toBe('may have worked');
  });

  it('is nothing where a limit of the run refused it, unless it had begun before the service went down', async () => {
    const refused = (first: boolean) => sentBy(action(1), [], first, undefined, stepLimitReached(1));
    expect(await refused(true)).toBe('nothing');
    expect(await refused(false)).toBe('may have worked');
  });

  it('is everything where its input was too large to send', async () => {
    expect(await sentBy(action(2, { text: '{{trigger}}' }), [])).toBe('nothing');
  });

  it('is unknown of a step that calls a workflow, whose other steps may have worked, unless that never began', async () => {
    const call: DagNode = { kind: 'callWorkflow', id: 'c', workflowId: 'child', input: {}, guards: [] };
    expect(await sentBy(call, ['refused'])).toBe('may have worked');
    expect(await sentBy(call, ['nothing'])).toBe('nothing');
  });

  it('is said of each call an agent makes', async () => {
    const tool = { kind: 'action', name: 'post', actionId: 'act.a', props: {}, inputSchema: undefined };
    const agent = {
      ...{ kind: 'agent', id: 'g', systemPrompt: '', model: { provider: 'openai', model: 'm' }, maxSteps: 3 },
      ...{ input: 'go', tools: [tool], guards: [] },
    } as unknown as DagNode;
    expect(await sentBy(agent, ['refused'], true, 'p:g#0:tool:c1')).toBe('refused');
    expect(await sentBy(agent, ['refused'], false, 'p:g#0:tool:c1')).toBe('may have worked');
  });
});
