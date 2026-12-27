import { compileWorkflowIrDag } from '../compiler/compile-ir-dag';
import { emptySettings, type IREdge, type IRNode, type WorkflowIR } from '../ir/models';
import { SequencedDurableStep } from '../dbos/sequenced-durable-step';
import { SimExecution, SimWorkflow, VirtualClock, simOps } from '../dbos/sim-dbos.testkit';
import { calledLoopTooLarge } from './sub-workflow-runner';
import { TOOL_RESULT_LEFT_OUT, type AgentResult, type AgentStep, type ModelTurn } from './agent';
import { ScriptedAgentModel } from './agent.testkit';
import type { DagAgentNode } from './dag-plan';
import { DagInterpreter } from './dag-interpreter';
import type { RunResult } from './run-plan';
import type { AfterFailedTry } from './run-recorder.service';
import type { TakenOver } from './taken-over';
import { DeterminismError, PassThroughDurableStep } from '../providers/durable-step';
import type { ManagedIntegrationProvider, RunActionInput } from '../providers/managed-integration-provider';
import { FatalStepDurable } from './fatal-step.testkit';

/**
 * The `orchestr:agent` engine: the compiler's tool-edge peel plus the durable loop.
 * A recording provider proves a tool actually ran through the durable dispatch, and the model is
 * scripted so the loop's control flow is exercised deterministically without a network.
 */

// ─── Recording provider: echoes each action + captures the calls it received ───
interface ActionCall {
  actionId: string;
  props: Record<string, unknown>;
}
function recordingProvider(
  calls: ActionCall[],
  onCall: (actionId: string) => unknown = (id) => ({ ran: id }),
): ManagedIntegrationProvider {
  return {
    key: 'rec',
    runAction: (input) => {
      calls.push({ actionId: input.actionId, props: input.props });
      return Promise.resolve({ output: onCall(input.actionId) });
    },
    enableTrigger: () => Promise.resolve(),
    pollTrigger: () => Promise.resolve({ events: [], more: false }),
    disableTrigger: () => Promise.resolve(),
  };
}

// ─── Native IR builders ────────────────────────────────────────────────────────
function node(id: string, nodeType: string, parameters: Record<string, unknown> = {}): IRNode {
  return {
    id,
    name: id,
    node_type: nodeType,
    type_version: 1,
    parameters,
    position: { x: 0, y: 0 },
    metadata: {},
  };
}
function edge(source: string, target: string, portType = 'main', sourcePort = 0): IREdge {
  return {
    id: `${source}-${portType}-${sourcePort}->${target}`,
    source_node_id: source,
    source_port: sourcePort,
    target_node_id: target,
    target_port: 0,
    port_type: portType,
  };
}
function ir(nodes: IRNode[], edges: IREdge[]): WorkflowIR {
  return {
    version: '1',
    name: 'agent-wf',
    description: '',
    nodes,
    edges,
    settings: emptySettings(),
    metadata: {},
  };
}

/** chat trigger → agent (bound to ONE action tool) → reply — the flow the constitution pins. */
function chatAgentIr(agentParams: Record<string, unknown> = {}): WorkflowIR {
  return ir(
    [
      node('chat', 'orchestr:chat'),
      node('agent', 'orchestr:agent', {
        system_prompt: 'You are helpful.',
        max_steps: 25,
        input: '{{trigger.chatInput}}',
        ...agentParams,
      }),
      node('search', 'slack.send_message', { channel: '#ops' }), // the bound tool node
      node('reply', 'text.concat', { texts: ['{{agent.text}}'], separator: '' }),
    ],
    [edge('chat', 'agent'), edge('agent', 'search', 'tool'), edge('agent', 'reply')],
  );
}

const modelTurn = (over: Partial<ModelTurn> = {}): ModelTurn => ({ toolCalls: [], ...over });

describe('orchestr:agent — compiler tool-edge peel (invariant #14)', () => {
  it('peels the tool edge: the tool target leaves the main flow and attaches to the agent step', () => {
    const plan = compileWorkflowIrDag(chatAgentIr());
    // The main flow is agent → reply; the `search` tool node is NOT a standalone step.
    expect(plan.nodes.map((n) => n.id)).toEqual(['agent', 'reply']);
    const agent = plan.nodes.find((n) => n.id === 'agent') as DagAgentNode;
    expect(agent.kind).toBe('agent');
    expect(agent.tools).toEqual([
      {
        kind: 'action',
        // The model-facing name is sanitized to a provider-legal identifier (the dotted
        // `slack.send_message` node_type would 400 the model call); actionId is untouched.
        name: 'slack_send_message',
        // What a refusal names: the step as the canvas shows it, never the model-facing name.
        stepName: 'search',
        actionId: 'slack.send_message',
        props: { channel: '#ops' },
      },
    ]);
    expect(agent.tools[0]!.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    // Config is first-class IR on the node.
    expect(agent.systemPrompt).toBe('You are helpful.');
    expect(agent.maxSteps).toBe(25);
    expect(agent.model).toEqual({ provider: 'claude', model: 'claude-opus-4-8' });
  });

  it('a sub-workflow tool binds an orchestr:call_workflow node (not a workflow id in params)', () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 5 }),
        node('sub', 'orchestr:call_workflow', { workflow_id: 'wf-123', tool_name: 'run_report' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'sub', 'tool')],
    );
    const agent = compileWorkflowIrDag(doc).nodes.find((n) => n.id === 'agent') as DagAgentNode;
    expect(agent.tools).toEqual([{ kind: 'workflow', name: 'run_report', workflowId: 'wf-123' }]);
  });

  it('rejects a tool target that is also a main-flow node (a tool must be dedicated)', () => {
    const doc = ir(
      [node('chat', 'orchestr:chat'), node('agent', 'orchestr:agent', {}), node('shared', 'text.concat')],
      [edge('chat', 'agent'), edge('agent', 'shared'), edge('agent', 'shared', 'tool')],
    );
    expect(() => compileWorkflowIrDag(doc)).toThrow(/"shared" can't be an agent's tool/);
  });

  it('rejects a tool node with an outgoing MAIN edge — it would orphan the downstream into a DAG root', () => {
    // agent —tool→ search —main→ leak : `search` is a leaf; a main edge off it would peel `search`
    // out of the flow yet leave `leak` behind as an unconditional root (fires detached from the agent).
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 5 }),
        node('search', 'slack.send_message', { channel: '#ops' }),
        node('leak', 'text.concat', { texts: ['{{search}}'], separator: '' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'search', 'tool'), edge('search', 'leak')],
    );
    expect(() => compileWorkflowIrDag(doc)).toThrow(/Agent tool "search" cannot have an outgoing main edge/);
  });

  it('rejects a tool node with an outgoing ERROR edge (same leaf rule)', () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 5 }),
        node('search', 'slack.send_message'),
        node('handler', 'text.concat'),
      ],
      [edge('chat', 'agent'), edge('agent', 'search', 'tool'), edge('search', 'handler', 'error')],
    );
    expect(() => compileWorkflowIrDag(doc)).toThrow(/Agent tool "search" cannot have an outgoing error edge/);
  });

  it('a tool bound with NO outgoing edge still compiles fine (the leaf case)', () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 5 }),
        node('search', 'slack.send_message', { channel: '#ops' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'search', 'tool')],
    );
    const plan = compileWorkflowIrDag(doc);
    expect(plan.nodes.map((n) => n.id)).toEqual(['agent']);
    const agent = plan.nodes.find((n) => n.id === 'agent') as DagAgentNode;
    expect(agent.tools.map((t) => t.name)).toEqual(['slack_send_message']);
  });

  it('a normal (non-tool) main edge off the agent is unaffected — only tool nodes are leaves', () => {
    // agent —tool→ search (leaf) alongside agent —main→ reply —main→ next : the reply→next main
    // edge leaves a NON-tool node, so the leaf guard must NOT fire — the chain compiles.
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 5 }),
        node('search', 'slack.send_message', { channel: '#ops' }),
        node('reply', 'text.concat', { texts: ['{{agent.text}}'], separator: '' }),
        node('next', 'text.concat', { texts: ['{{reply}}'], separator: '' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'search', 'tool'), edge('agent', 'reply'), edge('reply', 'next')],
    );
    const plan = compileWorkflowIrDag(doc);
    expect(plan.nodes.map((n) => n.id)).toEqual(['agent', 'reply', 'next']);
  });

  it('rejects a non-positive max_steps (the hard loop cap is required)', () => {
    expect(() => compileWorkflowIrDag(chatAgentIr({ max_steps: 0 }))).toThrow(/max_steps/);
  });
});

describe('orchestr:agent — durable loop (scripted model)', () => {
  const runWith = (
    doc: WorkflowIR,
    turns: ModelTurn[],
    provider: ManagedIntegrationProvider,
    calls: ActionCall[] = [],
  ) => {
    const model = new ScriptedAgentModel(turns);
    const interpreter = new DagInterpreter(provider, undefined, undefined, undefined, model);
    return { model, interpreter, calls, plan: compileWorkflowIrDag(doc) };
  };

  it("hands the model the sub-workflow's DECLARED contract, and its own text still wins", async () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 3 }),
        node('sub', 'orchestr:call_workflow', { workflow_id: 'wf-doubler', tool_name: 'doubler' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'sub', 'tool')],
    );
    const { model, interpreter, plan } = runWith(
      doc,
      [{ text: 'done', toolCalls: [], usage: { totalTokens: 1 } }],
      recordingProvider([], () => ({})),
    );
    interpreter.setAgentWorkflowCatalog({
      describeWorkflow: () =>
        Promise.resolve({
          description: 'Doubles a number. Pass the number as n.',
          parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
        }),
    });

    await interpreter.run(plan, { externalUserId: 'u1', initialScope: { trigger: { chatInput: 'go' } } });

    const tool = model.requests[0]!.tools[0]!;
    expect(tool.description).toBe('Doubles a number. Pass the number as n.');
    // Without this the model is handed an open schema and can only ever call the tool with {}.
    expect(tool.parameters).toEqual({
      type: 'object',
      properties: { n: { type: 'number' } },
      required: ['n'],
    });
  });

  it('loads no tool of an agent an earlier run finished, and asks its model nothing', async () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 3 }),
        node('sub', 'orchestr:call_workflow', { workflow_id: 'wf-gone', tool_name: 'gone' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'sub', 'tool')],
    );
    const { model, interpreter, plan } = runWith(
      doc,
      [{ text: 'asked again', toolCalls: [] }],
      recordingProvider([], () => ({})),
    );
    interpreter.setAgentWorkflowCatalog({ describeWorkflow: () => Promise.reject(new Error('no database')) });
    const takenOver: TakenOver = {
      ...{ runs: ['u:old'], routes: {}, begun: {}, steps: { agent: { kind: 'agent' } } },
      ops: { 'agent#0:model': { output: { text: 'done', toolCalls: [] } } },
    };

    const initialScope = { trigger: { chatInput: 'go' } };
    const { outputs } = await interpreter.run(plan, { externalUserId: 'u1', initialScope, takenOver });

    expect(outputs.agent).toMatchObject({ text: 'done' });
    expect(model.requests).toEqual([]);
  });

  it('offers an open schema when the sub-workflow declares nothing, rather than failing the run', async () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 3 }),
        node('sub', 'orchestr:call_workflow', { workflow_id: 'wf-bare', tool_name: 'bare' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'sub', 'tool')],
    );
    const { model, interpreter, plan } = runWith(
      doc,
      [{ text: 'done', toolCalls: [], usage: { totalTokens: 1 } }],
      recordingProvider([], () => ({})),
    );
    interpreter.setAgentWorkflowCatalog({ describeWorkflow: () => Promise.resolve(undefined) });

    await interpreter.run(plan, { externalUserId: 'u1', initialScope: { trigger: { chatInput: 'go' } } });

    const tool = model.requests[0]!.tools[0]!;
    expect(tool.description).toBe('Runs the bare workflow');
    expect(tool.parameters).toEqual({ type: 'object', properties: {} });
  });

  it('ends the run on a fatal error at a tool step, never feeding it back to the model', async () => {
    const calls: ActionCall[] = [];
    const { model, interpreter, plan } = runWith(
      chatAgentIr(),
      [
        modelTurn({ toolCalls: [{ id: 'c1', name: 'slack_send_message', input: { text: 'hello' } }] }),
        modelTurn({ text: 'recovered' }),
      ],
      recordingProvider(calls),
    );

    const run = interpreter.run(plan, {
      externalUserId: 'u',
      initialScope: { trigger: { chatInput: 'go' } },
      durable: new FatalStepDurable((name) => name.endsWith(':tool:c1')),
    });

    await expect(run).rejects.toBeInstanceOf(DeterminismError);
    expect(model.callCount).toBe(1);
    expect(calls).toEqual([]);
  });

  it('runs the tool via the durable dispatch, returns {text,...}, and records steps[] in the pinned shape', async () => {
    const calls: ActionCall[] = [];
    const provider = recordingProvider(calls, () => ({ ok: true, msg: 'sent' }));
    const { model, interpreter, plan } = runWith(
      chatAgentIr(),
      [
        modelTurn({
          text: 'searching',
          // The model calls the tool by its SANITIZED model-facing name (what it saw in the schema).
          toolCalls: [{ id: 'c1', name: 'slack_send_message', input: { text: 'hello' } }],
          usage: { totalTokens: 10 },
        }),
        modelTurn({ text: 'all done', usage: { totalTokens: 5 } }),
      ],
      provider,
    );

    const result = await interpreter.run(plan, {
      externalUserId: 'u',
      initialScope: { trigger: { chatInput: 'find the thing' } },
    });

    // The tool ACTUALLY ran through the provider seam — base props merged with the model's input —
    // and the downstream reply node then ran, reading the agent's deterministic text.
    expect(calls).toEqual([
      { actionId: 'slack.send_message', props: { channel: '#ops', text: 'hello' } },
      { actionId: 'text.concat', props: { texts: ['all done'], separator: '' } },
    ]);

    // The agent output is the deterministic reply object.
    const agentOut = result.outputs.agent as AgentResult;
    expect(agentOut.text).toBe('all done');
    expect(agentOut.usage).toEqual({ totalTokens: 15 });
    expect(agentOut.steps).toEqual([
      { step_index: 0, kind: 'model', text: 'searching' },
      {
        step_index: 1,
        kind: 'tool',
        tool: 'slack_send_message',
        input: { text: 'hello' },
        output: { ok: true, msg: 'sent' },
      },
      { step_index: 2, kind: 'model', text: 'all done' },
      { step_index: 3, kind: 'final', text: 'all done' },
    ]);

    // The first user message is the resolved input; the model saw the tool's schema under its
    // sanitized, provider-legal name (no dot — that would 400 the model call).
    expect(model.requests[0]!.messages[0]).toEqual({ role: 'user', content: 'find the thing' });
    expect(model.requests[0]!.tools.map((t) => t.name)).toEqual(['slack_send_message']);
    expect(model.requests[0]!.tools[0]!.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });

  it('feeds a tool error back to the model — the agent recovers within the budget', async () => {
    const provider = recordingProvider([], (id) => {
      if (id === 'slack.send_message') throw new Error('slack 500');
      return { ran: id };
    });
    const { interpreter, plan } = runWith(
      chatAgentIr(),
      [
        modelTurn({ toolCalls: [{ id: 'c1', name: 'slack_send_message', input: {} }] }),
        modelTurn({ text: 'recovered without the tool' }),
      ],
      provider,
    );
    const result = await interpreter.run(plan, {
      externalUserId: 'u',
      initialScope: { trigger: { chatInput: 'x' } },
    });
    const agentOut = result.outputs.agent as AgentResult;
    expect(agentOut.text).toBe('recovered without the tool');
    // The tool step captured the normalized error (fed back, not thrown).
    const toolStep = agentOut.steps.find((s) => s.kind === 'tool')!;
    expect(toolStep.output).toEqual({ error: { message: 'slack 500' } });
  });

  it('at max_steps (no error lane) synthesizes a final answer and returns the partial (never a bare throw)', async () => {
    const calls: ActionCall[] = [];
    const provider = recordingProvider(calls);
    const { model, interpreter, plan } = runWith(
      chatAgentIr({ max_steps: 3 }),
      // An always-tool-calling turn (repeats forever) that also carries text + usage.
      [
        modelTurn({
          text: 'partial progress',
          toolCalls: [{ id: 'c', name: 'slack_send_message', input: {} }],
          usage: { totalTokens: 4 },
        }),
      ],
      provider,
      calls,
    );
    const result = await interpreter.run(plan, {
      externalUserId: 'u',
      initialScope: { trigger: { chatInput: 'x' } },
    });
    // The accumulated answer + transcript + usage SURVIVE — not destroyed by a throw.
    const agentOut = result.outputs.agent as AgentResult;
    expect(agentOut.truncated).toBe(true);
    expect(agentOut.text).toBe('partial progress'); // from the final tool-less synth pass
    expect(agentOut.usage.totalTokens).toBeGreaterThan(0); // synth usage aggregated in too (4×4)
    expect(agentOut.usage.totalTokens).toBe(16);
    expect(agentOut.steps.length).toBeGreaterThan(0);
    expect(agentOut.steps.at(-1)).toEqual({
      step_index: agentOut.steps.length - 1,
      kind: 'final',
      text: 'partial progress',
    });
    // Bounded: exactly max_steps tool-calling rounds + ONE tool-less synth call, no more tool runs.
    expect(model.callCount).toBe(4); // 3 loop rounds + 1 synth
    expect(calls.filter((c) => c.actionId === 'slack.send_message')).toHaveLength(3);
    // The synth call forced a natural-language close-out — it was made with NO tools.
    expect(model.requests.at(-1)!.tools).toEqual([]);
  });

  it('routes max_steps exhaustion to the error lane — CARRYING the partial (§7)', async () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 2 }),
        node('tool', 'slack.send_message'),
        node('handler', 'text.concat', { texts: ['handled'], separator: '' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'tool', 'tool'), edge('agent', 'handler', 'error')],
    );
    const provider = recordingProvider([]);
    const { interpreter, plan } = runWith(
      doc,
      [
        modelTurn({
          text: 'still working',
          toolCalls: [{ id: 'c', name: 'slack_send_message', input: {} }],
          usage: { totalTokens: 3 },
        }),
      ],
      provider,
    );
    const result = await interpreter.run(plan, {
      externalUserId: 'u',
      initialScope: { trigger: { chatInput: 'x' } },
    });
    // The error lane ran (in place of the agent's main successors) — the run completes.
    // (The handler runs through the recording provider, so its output is the provider echo.)
    expect(result.outputs.handler).toEqual({ ran: 'text.concat' });
    // The partial agent result SURVIVED to scope (not discarded): synth text + transcript + usage,
    // flagged truncated + errored — so the error lane / downstream refs can still read it.
    const agentOut = result.outputs.agent as AgentResult & { __errored?: boolean };
    expect(agentOut.__errored).toBe(true);
    expect(agentOut.truncated).toBe(true);
    expect(agentOut.text).toBe('still working');
    expect(agentOut.usage.totalTokens).toBeGreaterThan(0);
    expect(agentOut.steps.length).toBeGreaterThan(0);
  });

  describe('an agent set to Continue on failure', () => {
    const failing = (): ScriptedAgentModel => {
      const model = new ScriptedAgentModel([modelTurn({ text: 'never' })]);
      const call = model.call.bind(model);
      model.call = (req, auth) => call(req, auth).then(() => Promise.reject(new Error('model is down')));
      return model;
    };
    const runs = async (doc: WorkflowIR, model: ScriptedAgentModel): Promise<RunResult> =>
      new DagInterpreter(recordingProvider([]), undefined, undefined, undefined, model).run(
        compileWorkflowIrDag(doc),
        { externalUserId: 'u', initialScope: { trigger: { chatInput: 'x' } } },
      );

    it('lets the run go on when it fails, and a later step reads why', async () => {
      const result = await runs(chatAgentIr({ onError: 'continue' }), failing());
      expect(result.outputs.agent).toEqual({ error: { message: 'model is down' }, __errored: true });
      expect(result.outputs.reply).toEqual({ ran: 'text.concat' });
    });

    it('ends the run when it is not set, or set to anything else', async () => {
      await expect(runs(chatAgentIr(), failing())).rejects.toThrow('model is down');
      await expect(runs(chatAgentIr({ onError: 'stop' }), failing())).rejects.toThrow('model is down');
    });

    it('leaves the failure to its error output where one is wired', async () => {
      const doc = chatAgentIr({ onError: 'continue' });
      doc.nodes.push(node('handler', 'text.concat'));
      doc.edges.push(edge('agent', 'handler', 'error'));
      const result = await runs(doc, failing());
      expect(result.outputs.handler).toBeDefined();
      expect(result.outputs.reply).toBeUndefined();
    });

    it('still answers with what it has when it runs out of steps', async () => {
      const looping = new ScriptedAgentModel([
        modelTurn({
          text: 'so far',
          toolCalls: [{ id: 'c', name: 'slack_send_message', input: {} }],
          usage: { totalTokens: 1 },
        }),
      ]);
      const result = await runs(chatAgentIr({ onError: 'continue', max_steps: 2 }), looping);
      expect(result.outputs.agent).toMatchObject({ text: 'so far', truncated: true });
      expect(result.outputs.agent).not.toHaveProperty('error');
    });
  });

  describe('an agent set to retry on failure', () => {
    const retry = { maxAttempts: 3, backoffMs: 0 };
    const toolThen = (text: string): ModelTurn[] => [
      modelTurn({
        toolCalls: [{ id: 'c', name: 'slack_send_message', input: {} }],
        usage: { totalTokens: 1 },
      }),
      modelTurn({ text, usage: { totalTokens: 2 } }),
    ];
    /** Runs the agent on a model that fails each call numbered in `busy`, asking to be left alone for `asked` ms. */
    const runs = async (params: Record<string, unknown>, busy: number[], asked: number | null = 0) => {
      const model = new ScriptedAgentModel(toolThen('done'));
      model.waitAsked = asked;
      const call = model.call.bind(model);
      const tools: ActionCall[] = [];
      const [attempts, waits]: [number[], number[]] = [[], []];
      const tries: string[] = [];
      let made = 0;
      model.call = (req, auth) =>
        busy.includes(++made) ? Promise.reject(new Error(`busy ${made}`)) : call(req, auth);
      const none = (): Promise<void> => Promise.resolve();
      const recorder = {
        ...{ runStarted: none, runFinished: none, stepStarted: none, stepFinished: none, stepWarnings: none },
        ...{ stepRefusal: () => Promise.resolve(null), stepMovedOn: none },
        isStopped: () => Promise.resolve(false),
        stepAttempts: (_run: string, _step: string, n: number) => Promise.resolve(void attempts.push(n)),
        stepTryFailed: (_run: string, _step: string, n: number, then: AfterFailedTry) =>
          Promise.resolve(void (attempts.push(n), tries.push(Object.keys(then)[0]!))),
        stepTryBegins: (_run: string, step: string) => Promise.resolve(void tries.push(`${step} begins`)),
      } as unknown as Parameters<DagInterpreter['run']>[1]['recorder'];
      class Waits extends PassThroughDurableStep {
        override waitInStep(ms: number): Promise<void> {
          waits.push(ms);
          return Promise.resolve();
        }
      }
      const ended = await new DagInterpreter(recordingProvider(tools), undefined, undefined, undefined, model)
        .run(compileWorkflowIrDag(chatAgentIr(params)), {
          externalUserId: 'u',
          initialScope: { trigger: { chatInput: 'x' } },
          durable: new Waits(),
          runId: 'run-1',
          recorder,
        })
        .then(
          (result) => result.outputs.agent as AgentResult,
          (err: Error) => err.message,
        );
      const sent = tools.filter((tool) => tool.actionId === 'slack.send_message').length;
      return { ended, made, sent, attempts, tries, waited: waits.reduce((sum, ms) => sum + ms, 0) };
    };

    it('makes only the model call that failed again: the tool it had used is not run a second time', async () => {
      const { ended, made, sent } = await runs({ retry }, [2, 3]);
      expect(ended).toMatchObject({ text: 'done', usage: { totalTokens: 3 } });
      expect({ made, sent }).toEqual({ made: 4, sent: 1 });
    });

    it('gives each call its own tries, and counts on the step every call made again', async () => {
      const { ended, made, attempts } = await runs({ retry }, [1, 2, 4, 5]);
      expect(ended).toMatchObject({ text: 'done' });
      expect(made).toBe(6);
      expect(attempts.at(-1)).toBe(5);
    });

    it('fails with the last error once a call is out of tries', async () => {
      expect(await runs({ retry }, [2, 3, 4])).toMatchObject({ ended: 'busy 4', made: 4, sent: 1 });
    });

    it('waits for its next try on its own row, until that begins', async () => {
      const { tries, attempts } = await runs({ retry }, [1, 2]);
      expect(tries).toEqual(['againInMs', 'agent begins', 'againInMs', 'agent begins']);
      expect(attempts).toEqual([1, 2, 3]);
    });

    it('fails at once on a failure that asking again can not help', async () => {
      expect(await runs({ retry }, [1], null)).toMatchObject({ ended: 'busy 1', made: 1, waited: 0 });
    });

    it('fails at once when it is not set to retry', async () => {
      expect(await runs({}, [1])).toMatchObject({ ended: 'busy 1', made: 1 });
    });

    it.each([
      ['its own wait, when the vendor names none', 5_000, 0, 5_000],
      ['as long as the vendor asks', 1_000, 25_000, 25_000],
      ['its own wait, when that is longer', 5_000, 2_000, 5_000],
      ['a minute at most', 1_000, 3_600_000, 60_000],
    ])('waits before the next try %s', async (_, backoffMs, asked, waited) => {
      expect(await runs({ retry: { maxAttempts: 2, backoffMs } }, [1], asked)).toMatchObject({ waited });
    });

    it('makes the last call without tools again too', async () => {
      const { ended, made } = await runs({ retry, max_steps: 1 }, [2]);
      expect(ended).toMatchObject({ truncated: true });
      expect(made).toBe(3);
    });
  });

  it('hands every workflow its tools run the one total of what called runs hold', async () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 3 }),
        node('sub', 'orchestr:call_workflow', { workflow_id: 'wf-doubler', tool_name: 'doubler' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'sub', 'tool')],
    );
    const both = ['a', 'b'].map((id) => ({ id, name: 'doubler', input: {} }));
    const { interpreter, plan } = runWith(
      doc,
      [modelTurn({ toolCalls: both }), modelTurn({ text: 'done' })],
      recordingProvider([]),
    );
    const totals: unknown[] = [];
    interpreter.setSubWorkflowRunner({
      run: (_call, ctx) => Promise.resolve(totals.push(ctx.calledRunsData)),
    });
    const calledRunsData = { bytes: 7, cost: 7 };
    await interpreter.run(plan, {
      externalUserId: 'u',
      initialScope: { trigger: { chatInput: 'x' } },
      calledRunsData,
    });
    expect(totals).toHaveLength(2);
    expect(totals.every((total) => total === calledRunsData)).toBe(true);
    expect(calledRunsData).toEqual({ bytes: 7, cost: 7 });
  });

  it('tells the model a workflow it called did run, when the loop it ended in returned too much', async () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 3 }),
        node('sub', 'orchestr:call_workflow', { workflow_id: 'wf-mailer', tool_name: 'mailer' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'sub', 'tool')],
    );
    const { interpreter, plan } = runWith(
      doc,
      [modelTurn({ toolCalls: [{ id: 'c', name: 'mailer', input: {} }] }), modelTurn({ text: 'done' })],
      recordingProvider([]),
    );
    interpreter.setSubWorkflowRunner({ run: () => Promise.reject(calledLoopTooLarge()) });
    const result = await interpreter.run(plan, {
      externalUserId: 'u',
      initialScope: { trigger: { chatInput: 'x' } },
    });
    const { steps, text } = result.outputs.agent as AgentResult;
    expect(text).toBe('done');
    expect(steps.find((step) => step.kind === 'tool')?.output).toEqual({
      error: { message: TOOL_RESULT_LEFT_OUT },
    });
  });

  it('counts the partial it hands the error lane once, and hands it the refusal where the run is full', async () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 2 }),
        node('tool', 'slack.send_message'),
        node('handler', 'text.concat', { texts: ['handled'], separator: '' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'tool', 'tool'), edge('agent', 'handler', 'error')],
    );
    // Two rounds of 800,000 characters beside what the trigger holds, in a run that may hold 32 MB.
    const agentOut = async (triggerHolds: number) => {
      const turn = modelTurn({
        text: 'partial',
        toolCalls: [{ id: 'c', name: 'slack_send_message', input: {} }],
      });
      const interpreter = new DagInterpreter(
        recordingProvider([], (id) => (id === 'slack.send_message' ? 'x'.repeat(800_000) : null)),
        undefined,
        undefined,
        undefined,
        new ScriptedAgentModel([turn]),
        undefined,
        undefined,
        1_048_576,
      );
      const { outputs } = await interpreter.run(compileWorkflowIrDag(doc), {
        externalUserId: 'u',
        initialScope: { trigger: { chatInput: 'x', held: 'x'.repeat(triggerHolds) } },
      });
      return outputs.agent as Partial<AgentResult> & { error: { message: string } };
    };
    const fits = await agentOut(31_500_000);
    expect(fits.text).toBe('partial');
    expect(fits.error.message).not.toContain('This run holds');
    const full = await agentOut(33_000_000);
    expect(full.error.message).toMatch(/^This run holds more data than one run can keep \(32 MB\)/);
    expect(Object.keys(full)).toEqual(['error', '__errored']);
  });

  it('a sub-workflow tool is unavailable without a bound runner → the error is fed back (never crashes)', async () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 5 }),
        node('sub', 'orchestr:call_workflow', { workflow_id: 'wf-9', tool_name: 'sub' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'sub', 'tool')],
    );
    const provider = recordingProvider([]);
    const { interpreter, plan } = runWith(
      doc,
      [modelTurn({ toolCalls: [{ id: 'c', name: 'sub', input: { q: 1 } }] }), modelTurn({ text: 'ok' })],
      provider,
    );
    const result = await interpreter.run(plan, {
      externalUserId: 'u',
      initialScope: { trigger: { chatInput: 'x' } },
    });
    const agentOut = result.outputs.agent as AgentResult;
    const toolStep = agentOut.steps.find((s) => s.kind === 'tool')!;
    expect(toolStep.output).toEqual({
      error: { message: 'sub-workflow tools are not available in this runtime' },
    });
    expect(agentOut.text).toBe('ok');
  });
});

describe('orchestr:agent — what its tools return in all', () => {
  const LEFT_OUT = { error: { message: TOOL_RESULT_LEFT_OUT } };
  const rows = (length: number) => ({ rows: 'x'.repeat(length) });
  const call = (id: string) => ({ id, name: 'slack_send_message', input: { page: id } });
  // Three calls over two rounds, then the answer.
  const turns = [
    modelTurn({ toolCalls: [call('c1'), call('c2')] }),
    modelTurn({ toolCalls: [call('c3')] }),
    modelTurn({ text: 'done' }),
  ];

  /** An agent whose tool returns each of `results` in turn, over `wf`'s record when given one. */
  async function agentWith(results: unknown[], outputMax?: number, wf?: SimWorkflow) {
    const calls: ActionCall[] = [];
    const left = [...results];
    const provider = recordingProvider(calls, (id) => {
      const next = id === 'slack.send_message' ? left.shift() : 'ok';
      if (next instanceof Error) throw next;
      return next;
    });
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
    const running = interpreter.run(compileWorkflowIrDag(chatAgentIr()), {
      externalUserId: 'u',
      initialScope: { trigger: { chatInput: 'go' } },
      durable: wf && new SequencedDurableStep(simOps(new SimExecution(wf, () => 1), wf.clock)),
    });
    let settled = false;
    const end = (): boolean => (settled = true);
    running.then(end, end);
    if (wf) await wf.clock.drive(() => settled);
    const agent = (await running).outputs.agent as AgentResult;
    return {
      calls: calls.filter((c) => c.actionId === 'slack.send_message').length,
      asked: model.callCount,
      agent,
      outputs: agent.steps.filter((s) => s.kind === 'tool').map((s) => s.output),
      read: model.requests
        .at(-1)
        ?.messages.filter((m) => m.role === 'tool')
        .map((m) => m.content),
    };
  }

  it('leaves out a result past what one step may return, for the model and in its steps, and keeps a later one that fits', async () => {
    const [first, over, fits] = [rows(600), rows(400), rows(300)];
    const { agent, calls, outputs, read } = await agentWith([first, over, fits], 1_000);
    expect(agent.text).toBe('done');
    expect(calls).toBe(3);
    expect(outputs).toEqual([first, LEFT_OUT, fits]);
    expect(read).toEqual([first, LEFT_OUT, fits].map((output) => JSON.stringify(output)));
  });

  it('keeps the first 500 characters of a failed call’s own error past that, and counts an error that fits', async () => {
    const refused = `This call was refused. ${'y'.repeat(2_000)}`;
    const { outputs, read } = await agentWith([rows(900), new Error(refused), rows(300)], 1_000);
    const cut = { error: { message: refused.slice(0, 500) } };
    expect(outputs).toEqual([rows(900), cut, LEFT_OUT]);
    expect(read).toEqual([rows(900), cut, LEFT_OUT].map((output) => JSON.stringify(output)));

    const fits = new Error('z'.repeat(600));
    const counted = await agentWith([fits, rows(600), 'x'], 1_000);
    expect(counted.outputs).toEqual([{ error: { message: fits.message } }, LEFT_OUT, 'x']);
  });

  it('counts bytes, and keeps a result that comes to exactly the most', async () => {
    const half = { t: 'é'.repeat(246) }; // 500 bytes as JSON, 254 characters
    expect((await agentWith([half, half, 'x'], 1_000)).outputs).toEqual([half, half, LEFT_OUT]);
    expect((await agentWith([half, half, 'x'], 999)).outputs).toEqual([half, LEFT_OUT, 'x']);
  });

  it('leaves out nothing where STEP_OUTPUT_MAX_BYTES is 0', async () => {
    const results = [1, 2, 3].map(() => rows(5_000_000));
    expect((await agentWith(results, 0)).outputs).toEqual(results);
  });

  it('is the same as before for an agent with three ordinary results', async () => {
    const results = [{ id: 1 }, 'two', [3]];
    const { agent, read } = await agentWith(results);
    expect(read).toEqual(['{"id":1}', 'two', '[3]']);
    expect(agent).toEqual({
      text: 'done',
      steps: [
        { step_index: 0, kind: 'model', text: undefined },
        { step_index: 1, kind: 'tool', tool: 'slack_send_message', input: { page: 'c1' }, output: { id: 1 } },
        { step_index: 2, kind: 'tool', tool: 'slack_send_message', input: { page: 'c2' }, output: 'two' },
        { step_index: 3, kind: 'model', text: undefined },
        { step_index: 4, kind: 'tool', tool: 'slack_send_message', input: { page: 'c3' }, output: [3] },
        { step_index: 5, kind: 'model', text: 'done' },
        { step_index: 6, kind: 'final', text: 'done' },
      ],
      usage: {},
    });
  });

  it('leaves out the same on a replay, and records the same steps as a run started without it', async () => {
    const results = [rows(600), rows(400), rows(300)];
    const names = (wf: SimWorkflow): string[] => [...wf.rows.values()].map((row) => row.name);
    const limited = new SimWorkflow('limited', new VirtualClock());
    const first = await agentWith(results, 1_000, limited);
    expect(first.outputs).toEqual([results[0], LEFT_OUT, results[2]]);
    const recorded = names(limited);
    const again = await agentWith([], 1_000, limited);
    expect([again.calls, again.asked]).toEqual([0, 0]);
    expect(again.agent).toEqual(first.agent);

    const before = new SimWorkflow('before', new VirtualClock());
    expect((await agentWith(results, 0, before)).outputs).toEqual(results);
    expect(names(before)).toEqual(recorded);
    const after = await agentWith([], 1_000, before);
    expect([after.calls, after.asked]).toEqual([0, 0]);
    expect(after.outputs).toEqual(first.outputs);
    expect(names(before)).toEqual(recorded);
    expect(before.stats).toEqual({ loud: 0, silent: [], reruns: [] });
  });
});

describe('orchestr:agent — its live events', () => {
  it('carry the head of a large input and output, which its steps keep whole, and every text whole', async () => {
    // The second only looks like the head of a large value.
    const results = [
      { rows: 'x'.repeat(20_000) },
      { truncated: true, size_chars: 1, max_chars: 1, preview: 'p' },
    ];
    const inputs = [{ query: 'y'.repeat(20_000) }, { query: 'short' }];
    const answer = 'z'.repeat(20_000);
    const left = [...results];
    const live: AgentStep[] = [];
    const interpreter = new DagInterpreter(
      recordingProvider([], (id) => (id === 'slack.send_message' ? left.shift() : 'ok')),
      undefined,
      undefined,
      undefined,
      new ScriptedAgentModel([
        ...inputs.map((input, i) =>
          modelTurn({ toolCalls: [{ id: `c${i}`, name: 'slack_send_message', input }] }),
        ),
        modelTurn({ text: answer }),
      ]),
      undefined,
      { publish: (_channel, step) => live.push(step) },
    );
    const run = await interpreter.run(compileWorkflowIrDag(chatAgentIr()), {
      externalUserId: 'u',
      initialScope: { trigger: { chatInput: 'go' } },
      chatChannelKey: 'wf:production:s1',
    });

    const { steps } = run.outputs.agent as AgentResult;
    expect(steps.filter((s) => s.kind === 'tool').map((s) => [s.input, s.output])).toEqual([
      [inputs[0], results[0]],
      [inputs[1], results[1]],
    ]);
    const head = (value: unknown): string => JSON.stringify(value).slice(0, 2_000);
    const shown = steps.map((s) =>
      s.step_index === 1 ? { ...s, input: head(s.input), output: head(s.output) } : s,
    );
    expect(live).toEqual(shown);
    expect(live.at(-1)).toEqual({ step_index: 5, kind: 'final', text: answer });
  });
});

describe('orchestr:agent — provider-legal tool names (fix: sanitize + dedupe)', () => {
  const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
  const runWith = (doc: WorkflowIR, turns: ModelTurn[], provider: ManagedIntegrationProvider) => {
    const model = new ScriptedAgentModel(turns);
    const interpreter = new DagInterpreter(provider, undefined, undefined, undefined, model);
    return { model, interpreter, plan: compileWorkflowIrDag(doc) };
  };

  it('sanitizes a dotted PUBLIC action name (gmail.send_email) to a legal identifier', () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 5 }),
        node('t', 'gmail.send_email', { to: 'a@b.c' }),
      ],
      [edge('chat', 'agent'), edge('agent', 't', 'tool')],
    );
    const agent = compileWorkflowIrDag(doc).nodes.find((n) => n.id === 'agent') as DagAgentNode;
    const tool = agent.tools[0] as { name: string; actionId: string };
    expect(tool.name).toBe('gmail_send_email');
    expect(tool.name).toMatch(NAME_RE);
    expect(tool.actionId).toBe('gmail.send_email'); // execution is keyed by the real id, not the name
  });

  it('sanitizes an INTERNAL @pkg/x:y action name to a legal identifier', () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 5 }),
        node('t', '@pkg/x:y'),
      ],
      [edge('chat', 'agent'), edge('agent', 't', 'tool')],
    );
    const agent = compileWorkflowIrDag(doc).nodes.find((n) => n.id === 'agent') as DagAgentNode;
    const tool = agent.tools[0] as { name: string; actionId: string };
    expect(tool.name).toMatch(NAME_RE);
    expect(tool.name).toBe('_pkg_x_y');
    expect(tool.actionId).toBe('@pkg/x:y');
  });

  it('a user-set tool_name alias is honored but still sanitized to a legal identifier', () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 5 }),
        node('t', 'gmail.send_email', { tool_name: 'send.the::email!' }),
      ],
      [edge('chat', 'agent'), edge('agent', 't', 'tool')],
    );
    const agent = compileWorkflowIrDag(doc).nodes.find((n) => n.id === 'agent') as DagAgentNode;
    expect(agent.tools[0]!.name).toBe('send_the_email_');
    expect(agent.tools[0]!.name).toMatch(NAME_RE);
  });

  it('dedupes two tools that sanitize to the SAME name (append _2), keeping distinct actionIds', () => {
    // `slack.send_message` and `slack.send.message` both sanitize to `slack_send_message`.
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 5 }),
        node('a', 'slack.send_message', { channel: '#a' }),
        node('b', 'slack.send.message', { channel: '#b' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'a', 'tool'), edge('agent', 'b', 'tool')],
    );
    const agent = compileWorkflowIrDag(doc).nodes.find((n) => n.id === 'agent') as DagAgentNode;
    const names = agent.tools.map((t) => t.name);
    expect(names).toEqual(['slack_send_message', 'slack_send_message_2']);
    expect(new Set(names).size).toBe(2); // the uniqueness guard: no collision survives
    names.forEach((n) => expect(n).toMatch(NAME_RE));
  });

  it('the loop resolves the model call back to the RIGHT actionId after sanitize + dedupe', async () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 5 }),
        node('a', 'slack.send_message', { channel: '#a' }),
        node('b', 'slack.send.message', { channel: '#b' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'a', 'tool'), edge('agent', 'b', 'tool')],
    );
    const calls: ActionCall[] = [];
    const provider = recordingProvider(calls, () => ({ ok: true }));
    const { interpreter, plan } = runWith(
      doc,
      [
        // The model calls the DEDUPED name → must resolve to node `b`'s action, base props merged.
        modelTurn({ toolCalls: [{ id: 'c1', name: 'slack_send_message_2', input: { text: 'hi' } }] }),
        modelTurn({ text: 'done' }),
      ],
      provider,
    );
    await interpreter.run(plan, { externalUserId: 'u', initialScope: { trigger: { chatInput: 'x' } } });
    expect(calls).toEqual([{ actionId: 'slack.send.message', props: { channel: '#b', text: 'hi' } }]);
  });
});

describe('orchestr:agent — non-empty tool descriptions (fix)', () => {
  const runWith = (doc: WorkflowIR, turns: ModelTurn[], provider: ManagedIntegrationProvider) => {
    const model = new ScriptedAgentModel(turns);
    const interpreter = new DagInterpreter(provider, undefined, undefined, undefined, model);
    return { model, interpreter, plan: compileWorkflowIrDag(doc) };
  };

  it('a sub-workflow tool with no tool_description gets a synthesized fallback (never "")', async () => {
    const doc = ir(
      [
        node('chat', 'orchestr:chat'),
        node('agent', 'orchestr:agent', { max_steps: 5 }),
        node('sub', 'orchestr:call_workflow', { workflow_id: 'wf-1', tool_name: 'run_report' }),
      ],
      [edge('chat', 'agent'), edge('agent', 'sub', 'tool')],
    );
    const { model, interpreter, plan } = runWith(doc, [modelTurn({ text: 'ok' })], recordingProvider([]));
    await interpreter.run(plan, { externalUserId: 'u', initialScope: { trigger: { chatInput: 'x' } } });
    const desc = model.requests[0]!.tools[0]!.description;
    expect(desc).not.toBe('');
    expect(desc).toBe('Runs the run_report workflow');
  });

  it('an uncatalogued action tool with no tool_description falls back to its action id (never "")', async () => {
    // No AgentToolCatalog is bound in unit tests → the described?.description path is empty too.
    const { model, interpreter, plan } = runWith(
      chatAgentIr(),
      [modelTurn({ text: 'ok' })],
      recordingProvider([]),
    );
    await interpreter.run(plan, { externalUserId: 'u', initialScope: { trigger: { chatInput: 'x' } } });
    const desc = model.requests[0]!.tools[0]!.description;
    expect(desc).not.toBe('');
    expect(desc).toBe('slack.send_message');
  });
});

/**
 * A full-string `{{ref}}` that resolves to nothing is recorded as a non-fatal warning on the step
 * that read it. Only the action path did this before, so a typo in an agent's task or in the props
 * its tool runs with produced a green run and an empty value.
 */
describe('references that resolve to nothing are recorded, not swallowed', () => {
  const runWith = (doc: WorkflowIR, turns: ModelTurn[], provider: ManagedIntegrationProvider) => {
    const model = new ScriptedAgentModel(turns);
    const interpreter = new DagInterpreter(provider, undefined, undefined, undefined, model);
    return { model, interpreter, plan: compileWorkflowIrDag(doc) };
  };

  const warningsOn = (
    result: { trace: Array<{ nodeId: string; warnings?: string[] }> },
    node: string,
  ): string[] => result.trace.find((entry) => entry.nodeId === node)?.warnings ?? [];

  it("names the ref missing from the agent's task", async () => {
    const doc = chatAgentIr({ input: '{{trigger.nothingHere}}' });
    const { interpreter, plan } = runWith(doc, [modelTurn({ text: 'done' })], recordingProvider([]));

    const result = await interpreter.run(plan, {
      externalUserId: 'u',
      initialScope: { trigger: { chatInput: 'go' } },
    });

    expect(warningsOn(result, 'agent')).toEqual(['Reference {{trigger.nothingHere}} resolved to nothing.']);
  });

  it('names the ref missing from the props an agent tool runs with, and still runs the tool', async () => {
    const calls: ActionCall[] = [];
    // A tool call is not a trace leaf, so read what would be PERSISTED against its step.
    const persisted: Array<{ stepKey: string; warnings: string[] }> = [];
    const recorder = {
      runStarted: () => Promise.resolve(),
      runFinished: () => Promise.resolve(),
      runUnwoundByCancel: () => Promise.resolve(),
      isStopped: () => Promise.resolve(false),
      stepStarted: () => Promise.resolve(),
      stepFinished: () => Promise.resolve(),
      stepAttempts: () => Promise.resolve(),
      stepRefusal: () => Promise.resolve(null),
      stepMovedOn: () => Promise.resolve(),
      stepContinued: () => Promise.resolve(),
      stepWarnings: (_runId: string, stepKey: string, warnings: string[]) => {
        persisted.push({ stepKey, warnings });
        return Promise.resolve();
      },
    } as unknown as Parameters<typeof interpreter.run>[1]['recorder'];

    const doc = chatAgentIr();
    doc.nodes.find((n) => n.id === 'search')!.parameters = {
      channel: '#ops',
      text: '{{trigger.missingField}}',
    };
    const { interpreter, plan } = runWith(
      doc,
      [
        modelTurn({ toolCalls: [{ id: 't1', name: 'slack_send_message', input: { thread: 'a' } }] }),
        modelTurn({ text: 'all done' }),
      ],
      recordingProvider(calls, () => ({ ok: true })),
    );

    await interpreter.run(plan, {
      externalUserId: 'u',
      initialScope: { trigger: { chatInput: 'go' } },
      runId: 'run-1',
      recorder,
    });

    expect(persisted.map((p) => p.warnings).flat()).toContain(
      'Reference {{trigger.missingField}} resolved to nothing.',
    );
    // The warning never blocks the call — the tool ran, with the unresolved prop simply absent.
    expect(calls[0]).toEqual({
      actionId: 'slack.send_message',
      props: { channel: '#ops', text: undefined, thread: 'a' },
    });
  });

  describe('what the model writes for a tool', () => {
    const said = async (...inputs: unknown[]) => {
      const calls: ActionCall[] = [];
      const doc = chatAgentIr();
      const rounds = inputs.map((input, i) =>
        modelTurn({ toolCalls: [{ id: `t${i}`, name: 'slack_send_message', input }] }),
      );
      const { interpreter, plan } = runWith(
        doc,
        [...rounds, modelTurn({ text: 'done' })],
        recordingProvider(calls, () => ({ ok: true })),
      );
      const result = await interpreter.run(plan, {
        externalUserId: 'u',
        initialScope: { trigger: { chatInput: 'go' } },
      });
      return {
        warnings: warningsOn(result, 'agent'),
        sent: calls.slice(0, inputs.length).map((call) => call.props),
      };
    };

    it('is sent as written, and a reference in it is named once a step', async () => {
      const { warnings, sent } = await said(
        { text: 'Re {{ trigger.chatInput }}', to: ['{{trigger.a}}'] },
        { text: '{{trigger.b}}' },
      );
      expect(sent).toEqual([
        { channel: '#ops', text: 'Re {{ trigger.chatInput }}', to: ['{{trigger.a}}'] },
        { channel: '#ops', text: '{{trigger.b}}' },
      ]);
      expect(warnings).toEqual([
        'The AI wrote {{trigger.chatInput}} for a tool, and it was sent as text. If you meant it to be filled in, put it in "Task / user message".',
      ]);
    });

    it("takes the place of the tool's own field, which is then not filled at all", async () => {
      const calls: RunActionInput[] = [];
      const doc = chatAgentIr();
      doc.nodes.find((n) => n.id === 'search')!.parameters = {
        channel: '{{trigger.missing}}',
        text: '{{$account.email}}',
      };
      const provider = recordingProvider([], () => ({ ok: true }));
      const { interpreter, plan } = runWith(
        doc,
        [
          modelTurn({
            toolCalls: [{ id: 't', name: 'slack_send_message', input: { channel: '#a', text: 'b' } }],
          }),
          modelTurn({ text: 'done' }),
        ],
        {
          ...provider,
          runAction: (input) => {
            calls.push(input);
            return provider.runAction(input);
          },
        },
      );
      const result = await interpreter.run(plan, {
        externalUserId: 'u',
        initialScope: { trigger: { chatInput: 'go' } },
      });
      expect(calls[0]).toMatchObject({ props: { channel: '#a', text: 'b' } });
      expect(calls[0]?.accountRefs).toBeUndefined();
      expect(warningsOn(result, 'agent')).toEqual([]);
    });

    it('may hold any other braces without a word', async () => {
      const { warnings } = await said({ text: '{{first_name}} {{$account.email}} {{toString}} {{}}' });
      expect(warnings).toEqual([]);
    });

    it('is named short enough to leave room for where it belongs', async () => {
      const { warnings } = await said({ text: `{{trigger.${'x'.repeat(500)}}}` });
      expect(warnings).toEqual([expect.stringMatching(/^The AI wrote .*… *}} .*"Task \/ user message"\.$/)]);
    });
  });

  describe('a reference to the account in what the author wrote for the model', () => {
    const NOTE =
      '{{$account.email}} is not filled in for the AI. Write the value itself, or use the reference in a separate app step.';
    const warned = async (
      agent: Record<string, unknown>,
      tool: Record<string, unknown> = {},
      chatInput = 'go',
    ): Promise<{ warnings: unknown; read: string }> => {
      const doc = chatAgentIr(agent);
      Object.assign(doc.nodes.find((n) => n.id === 'search')!.parameters, tool);
      const { interpreter, plan, model } = runWith(doc, [modelTurn({ text: 'done' })], recordingProvider([]));
      const result = await interpreter.run(plan, {
        externalUserId: 'u',
        initialScope: { trigger: { chatInput } },
      });
      return { warnings: warningsOn(result, 'agent'), read: JSON.stringify(model.requests[0]) };
    };

    it.each([
      ['its task', { input: 'Mail {{trigger.chatInput}} to {{ $account.email }}' }, {}],
      ['its system prompt', { system_prompt: 'Sign as {{$account.email}}, not {{$account.name}}' }, {}],
      ["a tool's description", {}, { tool_description: 'Sends mail to {{$account.email}}' }],
    ])('is named once when it stands in %s, which the model reads as written', async (_, agent, tool) => {
      const { warnings, read } = await warned(agent, tool);
      expect(warnings).toEqual([NOTE]);
      expect(read).toContain('$account.email');
    });

    it("is not looked for in the run's data, nor in a tool's own fields, which are filled", async () => {
      const { warnings } = await warned({}, { text: '{{$account.email}}' }, 'I am {{$account.email}}');
      expect(warnings).toEqual([]);
    });

    it('is named short enough to leave room for what to do', async () => {
      const { warnings } = await warned({ input: `{{$account.${'x'.repeat(500)}}}` });
      expect(warnings).toEqual([expect.stringMatching(/^{{\$account\.x+… is not .* separate app step\.$/)]);
    });
  });

  it('stays silent when every reference resolves', async () => {
    const doc = chatAgentIr({ input: '{{trigger.chatInput}}' });
    const { interpreter, plan } = runWith(doc, [modelTurn({ text: 'done' })], recordingProvider([]));

    const result = await interpreter.run(plan, {
      externalUserId: 'u',
      initialScope: { trigger: { chatInput: 'go' } },
    });

    expect(warningsOn(result, 'agent')).toEqual([]);
  });
});
