import { emptySettings, type IREdge, type IRNode, type WorkflowIR } from '../ir/models';
import type { ManagedIntegrationProvider } from '../providers/managed-integration-provider';
import { substrate } from '../providers/durable-step.testkit';
import type { AgentModelPort } from './agent';
import type { CodeRunner } from './code-runner';
import { DagInterpreter } from './dag-interpreter';
import type { RunRecorder } from './run-recorder.service';
import { compileWorkflowIrDag, type ErrorOutputs } from '../compiler/compile-ir-dag';
import { loopAround, type Drawing, type StepKind, type World } from './failure-output.oracle.testkit';

/** Runs a drawing on the real compiler and engine, in memory, and tells what ran in the oracle's own terms. */

/** A world an engine can be put in: a router takes one output always, or its output number `round` in each round. */
export interface Setting extends World {
  picks(router: string): number | 'by round';
  /** How many rounds a loop has each time it runs; a While has at least one. */
  size(loop: string): number;
  /** A text an app step sends, an agent is asked or a While compares its round with, for what it reads of other steps. */
  reads?(step: string): string | undefined;
}

export interface Seen {
  ended: 'completed' | 'failed';
  /** Every step that began, in order, routers left out; a step that began twice is in it twice. */
  ran: string[];
  /** The tools each agent called. */
  tools: Map<string, string[]>;
  error: string | null;
  /** What each step failed with, and what an agent was told each tool did. */
  errors: string[];
}

/** What may fail in a run: nothing, only steps whose failure is handled (an agent's tool among them), or any step. */
export type Failing = 'nothing' | 'handled' | 'anything';

/** The same number in [0, 1) for the same words, unlike for others. */
function chance(...words: (string | number)[]): number {
  let h = 2166136261;
  for (const c of words.join('|')) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  h = Math.imul(h ^ (h >>> 13), 0x5bd1e995);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

/** One world for a drawing: which steps fail where, what routers choose and how often loops go round, all decided by the seed. */
export function settingFor(seed: number, drawing: Drawing, failing: Failing): Setting {
  const kinds = new Map(drawing.steps.map((s) => [s.id, s.kind]));
  const handled = new Set(
    drawing.wires.filter((w) => w.output !== 'normal').map((w) => (w.output === 'tool' ? w.to : w.from)),
  );
  const outputs = (router: string): number => (kinds.get(router) === 'switch' ? 3 : 2);
  // An agent's Continue is a rule of its own below, until the compiler reads it.
  const continues = (step: string): boolean =>
    kinds.get(step) !== 'agent' && chance(seed, step, 'continue') < 0.2;
  const picks = (router: string): number | 'by round' =>
    loopAround(drawing, router) !== null && chance(seed, router, 'by round') < 0.6
      ? 'by round'
      : Math.floor(chance(seed, router, 'output') * outputs(router));
  const size = (loop: string): number =>
    kinds.get(loop) === 'while'
      ? 1 + Math.floor(chance(seed, loop, 'rounds') * 2)
      : Math.floor(chance(seed, loop, 'rounds') * 4);
  return {
    fails: (step, place) =>
      failing !== 'nothing' &&
      (failing === 'anything' || handled.has(step) || continues(step)) &&
      chance(seed, step, place, 'fails') < 0.4,
    continues,
    picks,
    size,
    rounds: size,
    port: (router, place) => {
      const picked = picks(router);
      const round = Number(/#(\d+)\/$/.exec(place)?.[1]);
      return picked === 'by round' ? Math.min(round, outputs(router) - 1) : picked;
    },
  };
}

export const TYPES: Record<StepKind, string> = {
  trigger: 'orchestr:webhook',
  action: 'text.concat',
  code: 'orchestr:code',
  agent: 'orchestr:agent',
  call: 'orchestr:call_workflow',
  if: 'orchestr:if',
  switch: 'orchestr:switch',
  each: 'orchestr:loop',
  while: 'orchestr:loop',
  event: 'orchestr:wait_for_event',
  delay: 'orchestr:wait_for_duration',
};

function parametersOf(
  drawing: Drawing,
  id: string,
  kind: StepKind,
  setting: Setting,
): Record<string, unknown> {
  const onError = setting.continues(id) ? { onError: 'continue' } : {};
  const text = setting.reads?.(id);
  const kindOf = (step: string | null) => drawing.steps.find((s) => s.id === step)?.kind;
  const taken = (port: number): Record<string, unknown> => {
    const picks = kind === 'if' || kind === 'switch' ? setting.picks(id) : 0;
    if (picks !== 'by round') return { left: '{{trigger.yes}}', op: picks === port ? 'truthy' : 'falsy' };
    const round = kindOf(loopAround(drawing, id)) === 'while' ? '{{loopRound}}' : '{{itemIndex}}';
    return { left: round, op: 'eq', right: port };
  };
  switch (kind) {
    case 'action':
      return { tool_name: id, ...(text && { text }), ...onError };
    case 'code':
      return { code: `return "${id}"`, ...onError };
    case 'agent':
      return { max_steps: 5, ...(text && { input: text }), ...onError };
    case 'call':
      return { workflow_id: 'wf-child', tool_name: id, ...onError };
    case 'if':
      return taken(0);
    case 'switch':
      return { cases: [taken(0), taken(1)] };
    case 'each':
      return { items: `{{trigger.lists.${id}}}` };
    case 'while':
      return {
        mode: 'while',
        condition: text
          ? { left: text, op: 'ne', right: 'never' }
          : { left: '{{loopRound}}', op: 'lt', right: setting.size(id) - 1 },
        max_iterations: 9,
      };
    case 'event':
      return { topic: `approve-${id}` };
    case 'delay':
      return { amount: 1, unit: 'minutes' };
    case 'trigger':
      return {};
  }
}

export function documentOf(drawing: Drawing, setting: Setting): WorkflowIR {
  const nodes = drawing.steps.map(({ id, kind }): IRNode => ({
    id,
    name: id,
    node_type: TYPES[kind],
    type_version: 1,
    parameters: parametersOf(drawing, id, kind, setting),
    position: { x: 0, y: 0 },
    metadata: {},
  }));
  const edges = drawing.wires.map((w, i) => {
    const ends = { id: `e${i}`, source_node_id: w.from, target_node_id: w.to };
    // As by hand: where from and where to, and nothing more.
    if (Number.isNaN(w.port)) return ends as IREdge;
    const type = w.output === 'normal' ? 'main' : w.output;
    return { ...ends, source_port: w.port, target_port: 0, port_type: type };
  });
  return {
    version: '1',
    name: 'drawing',
    description: '',
    nodes,
    edges,
    settings: emptySettings(),
    metadata: {},
  };
}

// A run in progress may still keep a handler's steps under the step that failed; where a step ran is the same place.
const placeOf = (key: string): string => key.replace(/[^/]+#error\//g, '');

const OPERATION = /^(?<at>(?:[^/]*\/)*)(?<step>[^/#:]+)(?:#(?:\d+|final):(?:model|tool:(?<tool>.+)))?$/;

export async function seenIn(
  drawing: Drawing,
  setting: Setting,
  errorOutputs: ErrorOutputs = 'lanes',
): Promise<Seen> {
  const plan = compileWorkflowIrDag(documentOf(drawing, setting), undefined, undefined, errorOutputs);
  const seen: Seen = { ended: 'completed', ran: [], tools: new Map(), error: null, errors: [] };
  const durable = substrate({
    run: (name, fn) => {
      const key = placeOf(name.slice(plan.id.length + 1));
      const { at, step, tool: offered } = OPERATION.exec(key)?.groups ?? {};
      // A tool wired twice to one agent is offered under two names.
      const tool = offered?.replace(/_\d+$/, '');
      if (tool) seen.tools.set(`${at}${step}`, [...(seen.tools.get(`${at}${step}`) ?? []), tool]);
      if (step && setting.fails(tool ?? step, at!))
        return Promise.reject(new Error(`${tool ?? step} failed`));
      return fn();
    },
    sleep: () => Promise.resolve(),
    receive: () => Promise.resolve({ approved: true }),
  });
  const model: AgentModelPort = {
    askAgainIn: () => null,
    call: ({ messages, tools }) => {
      const results = messages.filter(({ role }) => role === 'tool');
      seen.errors.push(...results.map((result) => JSON.stringify(result)));
      return Promise.resolve({
        text: 'done',
        toolCalls: results.length > 0 ? [] : tools.map(({ name }) => ({ id: name, name, input: {} })),
      });
    },
  };
  const provider = {
    key: 'memory',
    runAction: () => Promise.resolve({ output: { ok: true } }),
  } as unknown as ManagedIntegrationProvider;
  const code = { run: () => Promise.resolve({ ok: true }) } as unknown as CodeRunner;
  const interpreter = new DagInterpreter(provider, undefined, undefined, code, model);
  interpreter.setSubWorkflowRunner({ run: () => Promise.resolve({ ok: true }) });
  const recorder = new Proxy({} as RunRecorder, {
    get: (_, method) => (_run: string, key: string, _output: unknown, error: unknown) => {
      if (method === 'stepStarted') seen.ran.push(placeOf(key));
      if (method === 'stepFinished' && typeof error === 'string') seen.errors.push(error);
      return Promise.resolve(null);
    },
  });
  const lists = Object.fromEntries(
    drawing.steps.map(({ id, kind }) => [id, kind === 'each' ? Array(setting.size(id)).fill('item') : []]),
  );
  try {
    await interpreter.run(plan, {
      externalUserId: 'u',
      runId: 'run',
      recorder,
      durable,
      initialScope: { trigger: { yes: true, lists } },
    });
  } catch (err) {
    seen.ended = 'failed';
    seen.error = err instanceof Error ? err.message : String(err);
  }
  return seen;
}
