import { errorMessage } from '../common/error-message';
import { edgePortType, type WorkflowIR } from '../ir/models';
import {
  type DagAgentNode,
  type DagDelayNode,
  type DagIfNode,
  type DagNode,
  type DagPlan,
  type DagSwitchNode,
  errorPortOf,
  failureOf,
  type Guard,
  hasOutput,
  isScopeStart,
} from '../runtime/dag-plan';
import { childPlans } from '../runtime/event-wait';
import { type FailedReading, failureReader } from '../runtime/failed-reads';
import {
  calledPlanRefusal,
  OF_A_CALLED_RUN,
  planRefusal,
  PlanRoom,
  PlanTooLarge,
} from '../runtime/plan-size';
import { asWritten, type PathPart, readingInPlan } from '../runtime/reference-grammar';
import { ScopeRoutes } from '../runtime/scope-routes';
import { contractOfDocument } from '../runtime/workflow-tool-contract';
import { AGENT_TOOL_PORT_TYPE, compileWorkflowIrDag, type ErrorOutputs } from './compile-ir-dag';
import { ignoredErrorWires } from './ignored-wires';
import { writtenIn } from './ref-lint';

/** What a run does differently from before error outputs were paths of the flow, after one step has failed and its error output has handled it; steps by id. */
export interface FailureChange {
  failing: string;
  /** Steps that fail now themselves, or have a tool that does, as they read what the failed one never gave. */
  fail: Array<{ step: string; why: FailedReading }>;
  /** Steps that run now and never did before, or could be cut off: beside the failed one, led to by its handler, or round a loop it is in. */
  run: Array<{ step: string; by: 'beside' | 'handler' | 'loop' }>;
  /** Where what still runs without `wires` begins: with a wire from the failed step to each, none of that runs after the failure. */
  starts: string[];
  /** Loops around it that go on with their next round. */
  loops: string[];
  /** Wires a run follows now and left out before. */
  wires: Wire[];
  /** Handlers that wait for `other` too, which stands behind the long wait `behind`. */
  waits: Array<{ handler: string; other: string; behind: string }>;
  /** Steps that handled it before and no longer run. */
  lost: string[];
  /** Those of them its error output leads to: the wire is no longer followed, as they stand elsewhere. */
  cutOff: string[];
  /** Whether the failure now ends the run, as no wire of its error output is followed. */
  ends: boolean;
}

interface Wire {
  from: string;
  to: string;
}

/** A wire of an error output, or on from its handler, that no run follows, and why. */
export interface LeftOutWire extends Wire {
  why: 'no error output' | 'agent tool' | 'out of a loop' | 'into a loop';
  /** The loop only one of its ends is in. */
  loop?: string;
  /** Which of its ends are an agent's tools. */
  tools?: string[];
  /** Whether its source has another error output wire, which is followed. */
  handled?: boolean;
}

/** A step that starts later in every run, also in one where nothing fails: it waits for `other`, which runs after a failure alone and stands behind the long wait `behind`. */
export interface LateStep {
  step: string;
  other: string;
  behind: string;
}

export interface FailureChanges {
  /** Why the drawing can't be run that way, so that it goes on as before; nothing else is told of it. */
  refused: string | null;
  /** Why no run of it could start before, though one can now; nothing else is told of it. */
  startsNow: Kept | null;
  changes: FailureChange[];
  late: LateStep[];
  leftOut: LeftOutWire[];
}

/** What kept every run of a version from starting: its size, or where its wires led. */
export type Kept = 'size' | 'wires';

/** A nested plan of the flow, and the loop whose body it is. */
interface Scope {
  plan: DagPlan;
  /** Where each of its nodes stands. */
  places: ReadonlyMap<string, number>;
  /** Those of them some run comes to. */
  reached: Reached;
  /** How many nodes it has, and wires between them. */
  size: number;
  /** The loops it stands in, outermost first. */
  loops: readonly string[];
  within: { scope: Scope; loop: DagNode } | null;
}

/** How a step may name the failed one: straight, as the round before, or through the list of a loop it was in. */
type Naming = 'straight' | 'round before' | 'through a loop';

interface Walk {
  /** Every node, and those of them a run shows. */
  came: Set<string>;
  ran: Set<string>;
  fail: Refusals;
  /** Whether the run is still going past them on some route. */
  goesOn: boolean;
}

/** Why steps fail, each with the step it is shown at: an agent for a tool of its, which doesn't end the agent. */
type Refusals = Map<string, { step: string; stops: boolean; why: FailedReading }>;

/** What one node of a scope comes to: why it or a step inside it fails, and whether it always does. */
interface Reading {
  fail: Refusals;
  stops: boolean;
}

const ERROR_WIRE = 'error';
const CAN_FAIL: ReadonlySet<DagNode['kind']> = new Set(['action', 'code', 'agent', 'callWorkflow']);
const READS_ON: Reading = { fail: new Map(), stops: false };
/** Stands where a wire was taken out: no step has this name. */
const NEVER = { source: '', port: 0 };
const LONG_WAIT_MS = 60_000;
const FAILED = { error: { message: '' }, __errored: true };

/** That a workflow has too many ways to run to say what each failure leads to. */
export class TooManyWays extends Error {
  constructor() {
    super('it has too many ways to run to say what changes');
  }
}

class Effort {
  constructor(private left: number) {}

  spend(looks: number): void {
    this.left -= looks;
    if (this.left < 0) throw new TooManyWays();
  }
}

/**
 * What changed for `ir` as its error outputs became paths; null for one no run can be made of, as before.
 * @throws {TooManyWays} when it takes looking at more than `most` steps, wires and names read, each counted for each failure and each way of a run it is looked at in.
 */
export function failureChanges(ir: WorkflowIR, most: number): FailureChanges | null {
  const nothing: FailureChanges = { refused: null, startsNow: null, changes: [], late: [], leftOut: [] };
  if (!ir.edges.some((edge) => edgePortType(edge) === ERROR_WIRE)) return nothing;
  const [before, now] = [planOf(ir, 'lanes'), planOf(ir, 'paths')];
  if ('refused' in before) return 'refused' in now ? null : { ...nothing, startsNow: before.kept };
  if ('refused' in now) return { ...nothing, refused: now.refused };
  const effort = new Effort(most);
  const flow = new Flow(now, effort);
  const followed = flow.wires();
  const handledBefore = handlersIn(before);
  const ignored = ignoredErrorWires(ir, before);
  const newWires = ignored.filter(({ from, to, failing }) =>
    isFollowed(followed, { from, to }, from === failing),
  );
  const onError = new Set(
    ir.edges
      .filter((edge) => edgePortType(edge) === ERROR_WIRE)
      .map((edge) => `${edge.source_node_id}>${edge.target_node_id}`),
  );
  const changes = flow.steps().flatMap((id) => {
    effort.spend(newWires.length);
    const handled = handledBefore.get(id) ?? new Set<string>();
    const wires = newWires
      .filter(({ from, failing }) => (from === failing ? from === id : handled.has(from)))
      .map(({ from, to }) => ({ from, to }));
    const already = new Set([...handled].filter((step) => !flow.isRouter(step)));
    const change = flow.after(id, already, wires);
    return change ? { ...change, cutOff: change.lost.filter((to) => onError.has(`${id}>${to}`)) } : [];
  });
  return {
    refused: null,
    startsNow: null,
    changes: changes.filter(
      (change) => change.ends || Object.values(change).some((v) => Array.isArray(v) && v.length > 0),
    ),
    late: flow.late(),
    leftOut: leftOutOf(ir, flow, followed, ignored),
  };
}

/** The plan a run of `ir` could start on, or be called with where others may call it, or why there is none. */
function planOf(ir: WorkflowIR, errorOutputs: ErrorOutputs): DagPlan | { refused: string; kept: Kept } {
  const isCalled = contractOfDocument(ir, ir.name) !== null;
  try {
    const room = isCalled ? new PlanRoom(OF_A_CALLED_RUN) : new PlanRoom();
    const plan = compileWorkflowIrDag(ir, undefined, room, errorOutputs);
    const refusal = isCalled ? calledPlanRefusal(plan) : planRefusal(plan);
    return refusal ? { refused: refusal.message, kept: 'size' } : plan;
  } catch (err) {
    return { refused: errorMessage(err), kept: err instanceof PlanTooLarge ? 'size' : 'wires' };
  }
}

const isFollowed = (followed: ReadonlySet<string>, { from, to }: Wire, onError: boolean): boolean =>
  followed.has(`${onError ? errorPortOf(from) : from}>${to}`);

/** The nodes of a plan that some run of it comes to, by id. */
type Reached = ReadonlyMap<string, DagNode>;

// Whether a run ever goes on by a guard: it comes to its source, and that has the output.
function leads(reached: Reached, { source, port }: Guard): boolean {
  const node = reached.get(failureOf(source) ?? source);
  return node !== undefined && hasOutput(node, port);
}

function reachedIn({ nodes }: DagPlan, whereNothingFails = false): Reached {
  const reached = new Map<string, DagNode>();
  const isTaken = (guard: Guard): boolean =>
    !(whereNothingFails && failureOf(guard.source) !== null) && leads(reached, guard);
  for (const node of nodes)
    if (node.guards.length === 0 || node.guards.some(isTaken)) reached.set(node.id, node);
  return reached;
}

// The steps that handled each step's failure before, wherever they were copied to.
function handlersIn(today: DagPlan): Map<string, Set<string>> {
  const handlers = new Map<string, Set<string>>();
  const note = (plan: DagPlan, failing: string | null): void => {
    for (const node of reachedIn(plan).values()) {
      if (failing !== null && !isScopeStart(node.id)) {
        const known = handlers.get(failing);
        if (known) known.add(node.id);
        else handlers.set(failing, new Set([node.id]));
      }
      const lane = 'onErrorBranch' in node ? node.onErrorBranch : undefined;
      for (const child of childPlans(node)) note(child, child === lane ? node.id : failing);
    }
  };
  note(today, null);
  return handlers;
}

/** A step that fails as well once the failure of `failing` has been handled, reading what that never gave. */
export interface ReadOfFailed {
  failing: string;
  step: string;
  why: FailedReading;
}

/**
 * The steps of `plan` that fail so, its error outputs being paths.
 * @throws {TooManyWays} as {@link failureChanges} does.
 */
export function readsOfFailed(plan: DagPlan, most: number): ReadOfFailed[] {
  const flow = new Flow(plan, new Effort(most));
  return flow.steps().flatMap((failing) => {
    const { fail } = flow.after(failing, new Set(), []) ?? { fail: [] };
    return fail.map((read) => ({ failing, ...read }));
  });
}

/**
 * The steps of `plan` an error output makes wait in every run, its error outputs being paths.
 * @throws {TooManyWays} as {@link failureChanges} does.
 */
export function stepsMadeLate(plan: DagPlan, most: number): LateStep[] {
  return new Flow(plan, new Effort(most)).late();
}

/** The wires of an error output that no run of `plan` follows, its error outputs being paths. */
export function wiresLeftOut(ir: WorkflowIR, plan: DagPlan): LeftOutWire[] {
  if (!ir.edges.some((edge) => edgePortType(edge) === ERROR_WIRE)) return [];
  const flow = new Flow(plan, new Effort(Infinity));
  return leftOutOf(ir, flow, flow.wires(), []);
}

function leftOutOf(
  ir: WorkflowIR,
  flow: Flow,
  followed: ReadonlySet<string>,
  ignored: ReturnType<typeof ignoredErrorWires>,
): LeftOutWire[] {
  const tools = new Set(
    ir.edges.filter((e) => edgePortType(e) === AGENT_TOOL_PORT_TYPE).map((e) => e.target_node_id),
  );
  const drawn = ir.edges
    .filter((e) => edgePortType(e) === ERROR_WIRE)
    .map((e) => ({ from: e.source_node_id, to: e.target_node_id, onError: true }));
  const onward = ignored
    .filter(({ from, failing }) => from !== failing)
    .map(({ from, to }) => ({ from, to, onError: false }));
  const handled = new Set(drawn.flatMap((wire) => (isFollowed(followed, wire, true) ? [wire.from] : [])));
  const leftOut = new Map<string, LeftOutWire>();
  for (const { onError, ...wire } of [...drawn, ...onward]) {
    if (isFollowed(followed, wire, onError)) continue;
    const ends = [wire.from, wire.to].filter((end) => tools.has(end));
    const reason = ends.length > 0 ? { why: 'agent tool' as const, tools: ends } : flow.apart(wire, onError);
    if (reason)
      leftOut.set(`${wire.from}>${wire.to}`, { ...wire, ...reason, handled: handled.has(wire.from) });
  }
  return [...leftOut.values()];
}

class Flow {
  private readonly scopes: Scope[] = [];
  private readonly scopeOf = new Map<string, Scope>();
  private readonly read = new Map<string, ReadsByName>();
  private readonly named = new Map<string, ReadonlySet<string>>();
  private readonly longWaits = new Map<Scope, readonly number[]>();
  private readonly longBefore = new Map<string, readonly number[]>();

  constructor(
    private readonly plan: DagPlan,
    private readonly effort: Effort,
  ) {
    this.note(plan, null);
  }

  private note(plan: DagPlan, within: Scope['within']): void {
    const reached =
      !within || within.scope.reached.has(within.loop.id) ? reachedIn(plan) : new Map<string, DagNode>();
    const scope: Scope = {
      plan,
      places: new Map(plan.nodes.map(({ id }, at) => [id, at])),
      reached,
      size: sizeOf(plan),
      loops: within ? [...within.scope.loops, within.loop.id] : [],
      within,
    };
    this.scopes.push(scope);
    for (const node of plan.nodes) {
      if (!isScopeStart(node.id)) this.scopeOf.set(node.id, scope);
      for (const child of childPlans(node)) this.note(child, { scope, loop: node });
    }
  }

  /** Every wire a run follows, as `<source of its guard>><step>`. */
  wires(): Set<string> {
    return new Set(
      this.scopes.flatMap((scope) =>
        scope.plan.nodes.flatMap((node) =>
          node.guards
            .filter((guard) => leads(scope.reached, guard))
            .map(({ source }) => `${source}>${node.id}`),
        ),
      ),
    );
  }

  /** The steps some run comes to. */
  steps(): string[] {
    return [...this.scopeOf].filter(([id, { reached }]) => reached.has(id)).map(([id]) => id);
  }

  /** The steps that wait for one a failure alone leads to, though they run where nothing fails too: each with a long wait of such a run it had no other reason to wait for. */
  late(): LateStep[] {
    return this.scopes.flatMap((scope) => (scope.reached.size > 0 ? this.lateIn(scope) : []));
  }

  private lateIn(scope: Scope): LateStep[] {
    const { plan } = scope;
    const usual = reachedIn(plan, true);
    const long = new Set([...usual.values()].filter((node) => waitsLong(node, true)).map(({ id }) => id));
    if (long.size === 0) return [];
    // The long waits each node ends after, its own among them.
    const behind = new Map<string, ReadonlySet<string>>();
    return plan.nodes.flatMap(({ id, guards }) => {
      const sources = guards.map(({ source }) => ({
        id: failureOf(source) ?? source,
        afterFailure: failureOf(source) !== null || !usual.has(source),
      }));
      const waitsIn = (some: typeof sources): Set<string> => {
        const all = new Set(some.flatMap((source) => [...(behind.get(source.id) ?? [])]));
        this.effort.spend(1 + some.length + all.size);
        return all;
      };
      const all = waitsIn(sources);
      if (long.has(id)) all.add(id);
      behind.set(id, all);
      if (!usual.has(id)) return [];
      const known = waitsIn(sources.filter(({ afterFailure }) => !afterFailure));
      return sources
        .filter(({ afterFailure }) => afterFailure)
        .flatMap(({ id: other }) => {
          const added = [...(behind.get(other) ?? [])].filter((wait) => !known.has(wait));
          added.forEach((wait) => known.add(wait));
          const wait = added.find((one) => this.runTogether(scope, id, one));
          return wait === undefined ? [] : [{ step: id, other, behind: wait }];
        });
    });
  }

  // Whether some run in which nothing fails comes to both.
  private runTogether(scope: Scope, one: string, other: string): boolean {
    const before = this.leadingTo(
      scope,
      [one, other].map((id) => scope.places.get(id)!),
    );
    const nodes = scope.plan.nodes.filter((_, i) => before.has(i));
    if (!nodes.some(isRouter)) return true;
    const reads = nodes.map(() => READS_ON);
    for (const { ran } of runsThrough({ ...scope.plan, nodes }, new Set(), reads, this.effort)) {
      const came = new Set(ran.map((i) => nodes[i]!.id));
      if (came.has(one) && came.has(other)) return true;
    }
    return false;
  }

  private nodeOf(id: string): DagNode | undefined {
    const scope = this.scopeOf.get(id);
    return scope && scope.plan.nodes[scope.places.get(id)!];
  }

  isRouter(id: string): boolean {
    const node = this.nodeOf(id);
    return node !== undefined && isRouter(node);
  }

  /** Why no run can follow a wire: one end alone is in a loop, or it is an error output of a step that has none; undefined for one that leads to where no run comes. */
  apart({ from, to }: Wire, onError: boolean): Omit<LeftOutWire, keyof Wire> | undefined {
    const node = this.nodeOf(from);
    if (onError && !(node && CAN_FAIL.has(node.kind))) return { why: 'no error output' };
    const [around, into] = [from, to].map((id) => this.scopeOf.get(id)?.loops);
    if (!around || !into) return undefined;
    const left = around.find((loop, depth) => loop !== into[depth]);
    if (left) return { why: 'out of a loop', loop: left };
    const entered = into[around.length];
    return entered === undefined ? undefined : { why: 'into a loop', loop: entered };
  }

  /** What follows the failure of `failing`, which the steps in `already` handled before and `wires` leads on now; null where nothing did or does. */
  after(failing: string, already: ReadonlySet<string>, wires: Wire[]): FailureChange | null {
    const scope = this.scopeOf.get(failing)!;
    this.effort.spend(scope.size);
    const handled = scope.plan.nodes.some(({ guards }) =>
      guards.some(({ source }) => failureOf(source) === failing),
    );
    if (!handled) {
      if (already.size === 0) return null;
      return {
        failing,
        fail: [],
        run: [],
        starts: [],
        loops: [],
        wires,
        waits: [],
        lost: [...already],
        cutOff: [],
        ends: true,
      };
    }
    const here = this.walk(scope, failing, failing, 'straight');
    const fail: Refusals = new Map(here.fail);
    const led = this.ledToBy(scope, failing);
    const run = new Map([...here.ran].map((id) => [id, led.has(id) ? 'handler' : 'beside'] as const));
    const byLoop = new Set<string>();
    const loops: string[] = [];
    let goesOn = here.goesOn && this.asksAgain(scope, failing, fail);
    for (let inner = scope; inner.within && goesOn; inner = inner.within.scope) {
      const { scope: outer, loop } = inner.within;
      loops.push(loop.id);
      const around = this.walk(outer, loop.id, failing, 'through a loop');
      around.ran.forEach((id) => byLoop.add(id));
      around.fail.forEach((shown, why) => fail.set(why, shown));
      goesOn = around.goesOn;
    }
    const stopped = new Set([...fail.values()].flatMap(({ step, stops }) => (stops ? [step] : [])));
    const all = [...run, ...[...byLoop].map((id) => [id, 'loop'] as const)];
    const starts = this.startsBeside(scope, failing, wires, here);
    return {
      failing,
      fail: [...fail.values()].map(({ step, why }) => ({ step, why })),
      run: all.filter(([id]) => !already.has(id) && !stopped.has(id)).map(([step, by]) => ({ step, by })),
      starts,
      loops,
      wires,
      waits: this.waitsOf(scope, failing, here.ran),
      lost: [...already].filter((id) => !this.stillHandles(id, scope, already, here.ran)),
      cutOff: [],
      ends: false,
    };
  }

  // The node of `scope` that `id` is, or is inside of.
  private standsFor(id: string, scope: Scope): string | undefined {
    const [around, outside] = [this.scopeOf.get(id)?.loops ?? [], scope.loops.length];
    return outside === around.length ? id : around[outside];
  }

  // Where what runs after the failure of `failing` begins, were `wires` not there; `here` is what runs with them.
  private startsBeside(scope: Scope, failing: string, wires: readonly Wire[], here: Walk): string[] {
    const without = wires.length === 0 ? scope : withoutWires(scope, failing, wires);
    const led = this.ledToBy(without, failing);
    const { came } = without === scope ? here : this.walk(without, failing, failing, 'straight');
    const beside = new Set([...came].filter((id) => !led.has(id)));
    return without.plan.nodes
      .filter(
        ({ id, guards }) =>
          beside.has(id) && !guards.some(({ source }) => beside.has(failureOf(source) ?? source)),
      )
      .map(({ id }) => id);
  }

  // The steps of `scope` a way over the error output of `failing` leads to.
  private ledToBy({ plan, reached }: Scope, failing: string): Set<string> {
    const led = new Set<string>();
    const isLed = ({ source }: Guard): boolean =>
      failureOf(source) === failing || led.has(failureOf(source) ?? source);
    for (const { id, guards } of plan.nodes)
      if (guards.some((guard) => isLed(guard) && leads(reached, guard))) led.add(id);
    return led;
  }

  // Whether `id`, a handler before, still is one: it, or the loop of the handler's it is in, runs where the failed step did.
  private stillHandles(
    id: string,
    scope: Scope,
    already: ReadonlySet<string>,
    ran: ReadonlySet<string>,
  ): boolean {
    const top = this.standsFor(id, scope);
    return top !== undefined && already.has(top) && ran.has(top);
  }

  // The steps of `scope` that can run after or beside `step`, which failed itself or is a loop `failing` was handled in, on some route that runs it.
  private walk(scope: Scope, step: string, failing: string, naming: Naming): Walk {
    const { nodes } = scope.plan;
    const at = scope.places.get(step)!;
    const before = this.leadingTo(scope, [at]);
    const failed = new Set(step === failing ? [step] : []);
    const refused = nodes.map((node, i) =>
      before.has(i) ? READS_ON : this.refusedIn(node, failing, naming),
    );
    const all: Walk = { came: new Set(), ran: new Set(), fail: new Map(), goesOn: false };
    for (const { ran, ends } of runsThrough(scope.plan, failed, refused, this.effort)) {
      if (!ran.includes(at)) continue;
      all.goesOn ||= !ends;
      for (const i of ran) {
        if (before.has(i) || isScopeStart(nodes[i]!.id)) continue;
        all.came.add(nodes[i]!.id);
        if (!isRouter(nodes[i]!)) all.ran.add(nodes[i]!.id);
        refused[i]!.fail.forEach((shown, why) => all.fail.set(why, shown));
      }
    }
    return all;
  }

  // The places in `at`, and that of each node before one of them.
  private leadingTo({ plan, places }: Scope, at: readonly number[]): Set<number> {
    const before = new Set(at);
    // A set goes on over what is added to it on the way.
    for (const i of before)
      for (const { source } of plan.nodes[i]!.guards) {
        const from = places.get(failureOf(source) ?? source);
        if (from !== undefined) before.add(from);
      }
    return before;
  }

  // Whether the loop around `scope` can ask what it asks after a round; if so, what its steps read of that round is noted too.
  private asksAgain({ plan, within }: Scope, failing: string, fail: Refusals): boolean {
    if (within?.loop.kind !== 'while') return true;
    const { loop } = within;
    const asked = this.refusal(loop, [loop.condition], failing, 'straight');
    if (asked) {
      fail.set(asked.message, { step: loop.id, stops: true, why: asked });
      return false;
    }
    const refused = plan.nodes.map((node) => this.refusedIn(node, failing, 'round before'));
    // In the next round it may fail again, or not.
    for (const failed of [new Set<string>(), new Set([failing])])
      for (const { ran } of runsThrough(plan, failed, refused, this.effort))
        for (const i of ran) refused[i]!.fail.forEach((shown, why) => fail.set(why, shown));
    return true;
  }

  // Why `node`, a step inside it or a tool of it fails once `failing` has; none of a step that is not come to.
  private refusedIn(node: DagNode, failing: string, naming: Naming): Reading {
    // A loop inside has a round before of its own.
    if (node.kind === 'while' && naming === 'round before') return READS_ON;
    if (!this.namesIn(node).has(failing)) return READS_ON;
    const own = this.refusal(node, valuesOf(node), failing, naming);
    const stops = own !== null && !('onError' in node && node.onError === 'continue');
    const found: Refusals = new Map(own ? [[own.message, { step: node.id, stops, why: own }]] : []);
    if (own && node.kind !== 'while') return { fail: found, stops };
    if (node.kind === 'agent') return { fail: this.refusedTools(node, failing, naming), stops: false };
    const inside: Refusals = new Map();
    let goesOn = false;
    for (const plan of childPlans(node)) {
      const refused = plan.nodes.map((step) => this.refusedIn(step, failing, naming));
      for (const { ran, ends } of runsThrough(plan, new Set(), refused, this.effort)) {
        goesOn ||= !ends;
        for (const i of ran) refused[i]!.fail.forEach((shown, why) => inside.set(why, shown));
      }
    }
    if (node.kind !== 'while') return { fail: inside, stops: false };
    return { fail: new Map([...inside, ...(goesOn ? found : [])]), stops: stops || !goesOn };
  }

  private refusedTools({ id, tools }: DagAgentNode, failing: string, naming: Naming): Refusals {
    const found: Refusals = new Map();
    this.effort.spend(tools.length);
    for (const tool of tools) {
      if (tool.kind !== 'action') continue;
      const why = this.refusal({ id: tool.name, name: tool.stepName }, [tool.props], failing, naming, id);
      if (why) found.set(why.message, { step: id, stops: false, why });
    }
    return found;
  }

  private refusal(
    reading: { id: string; name?: string },
    values: unknown[],
    failing: string,
    naming: Naming,
    within = reading.id,
  ): FailedReading | null {
    const reader = failureReader(this.plan, reading, within);
    if (!reader) return null;
    for (const { content, paths } of this.readBy(within, reading.id, values).get(failing) ?? []) {
      const failed = paths.flatMap((path) => {
        this.effort.spend(path.length);
        return reader.failedOn(path, whereFailed(path, failing, naming), paths.length === 1) ?? [];
      });
      if (failed.length === paths.length) return reader.refusal(failed, asWritten(content).trim());
    }
    return null;
  }

  // What the step `id`, or a tool of the agent `within`, reads in `values`.
  private readBy(within: string, id: string, values: unknown[]): ReadsByName {
    const key = `${within}|${id}`;
    let read = this.read.get(key);
    if (!read) this.read.set(key, (read = readsByName(values)));
    return read;
  }

  // Every name whose step `node`, a step inside it or a tool of it may fail for.
  private namesIn(node: DagNode): ReadonlySet<string> {
    let names = this.named.get(node.id);
    if (!names) {
      const tools = node.kind === 'agent' ? node.tools.filter((tool) => tool.kind === 'action') : [];
      const all = new Set(this.readBy(node.id, node.id, valuesOf(node)).keys());
      const more = [
        ...tools.map((tool) => this.readBy(node.id, tool.name, [tool.props])),
        ...childPlans(node).flatMap(({ nodes }) => nodes.map((inner) => this.namesIn(inner))),
      ];
      for (const inner of more) {
        this.effort.spend(inner.size);
        for (const name of inner.keys()) all.add(name);
      }
      this.named.set(node.id, (names = all));
    }
    return names;
  }

  // Where in `scope` its long waits stand.
  private longWaitsOf(scope: Scope): readonly number[] {
    let long = this.longWaits.get(scope);
    if (!long)
      this.longWaits.set(scope, (long = scope.plan.nodes.flatMap((node, i) => (waitsLong(node) ? [i] : []))));
    return long;
  }

  // Those of them that stand before `id`.
  private longWaitsBefore(id: string, scope: Scope): readonly number[] {
    let found = this.longBefore.get(id);
    if (!found) {
      const at = scope.places.get(id)!;
      const before = this.leadingTo(scope, [at]);
      found = this.longWaitsOf(scope).filter((i) => i !== at && before.has(i));
      this.longBefore.set(id, found);
    }
    this.effort.spend(1 + found.length);
    return found;
  }

  private waitsOf(scope: Scope, failing: string, ran: ReadonlySet<string>): FailureChange['waits'] {
    if (this.longWaitsOf(scope).length === 0) return [];
    const { nodes } = scope.plan;
    const mine = new Set(this.longWaitsBefore(failing, scope));
    return nodes.flatMap(({ id: handler, guards }) => {
      const sources = guards.flatMap(({ source }) => failureOf(source) ?? []);
      if (!sources.includes(failing)) return [];
      return sources
        .filter((other) => ran.has(other))
        .flatMap((other) => {
          const behind = this.longWaitsBefore(other, scope).find((i) => !mine.has(i));
          return behind === undefined ? [] : [{ handler, other, behind: nodes[behind]!.id }];
        });
    });
  }
}

const isRouter = (node: DagNode): node is DagIfNode | DagSwitchNode =>
  node.kind === 'if' || node.kind === 'switch';

// `scope` as it were without `wires`, those from `failing` itself being of its error output.
function withoutWires(scope: Scope, failing: string, wires: readonly Wire[]): Scope {
  const gone = new Set(wires.map(({ from, to }) => `${from === failing ? errorPortOf(from) : from}>${to}`));
  const nodes = scope.plan.nodes.map((node) => ({
    ...node,
    guards: node.guards.map((guard) => (gone.has(`${guard.source}>${node.id}`) ? NEVER : guard)),
  }));
  return { ...scope, plan: { ...scope.plan, nodes } };
}

/** One reference: the paths it stands for, the first with a value being read. */
interface Read {
  content: string;
  paths: ReadonlyArray<readonly PathPart[]>;
}

/** What a step reads, by each name it may fail for: one that every path of a reference names. */
type ReadsByName = ReadonlyMap<string, readonly Read[]>;

function readsByName(values: unknown[]): ReadsByName {
  const reads = new Map<string, Read[]>();
  for (const { content, alternatives } of writtenIn(values, readingInPlan)) {
    const paths = alternatives.flatMap((one) => ('fixed' in one ? [] : [one.path]));
    if (paths.length < alternatives.length) continue;
    const named = paths
      .map((path) => new Set(path.map(({ name }) => name)))
      .reduce((all, names) => new Set([...all].filter((name) => names.has(name))));
    for (const name of named) {
      const known = reads.get(name);
      if (known) known.push({ content, paths });
      else reads.set(name, [{ content, paths }]);
    }
  }
  return reads;
}

const sizeOf = ({ nodes }: DagPlan): number => nodes.reduce((sum, { guards }) => sum + 1 + guards.length, 0);

/** An output a router is left by on a way, after those `before`. */
interface Choice {
  router: string;
  port: number;
  before: Choice | null;
}

function portsOf(way: Choice | null): Map<string, number> {
  const ports = new Map<string, number>();
  for (let choice = way; choice; choice = choice.before) ports.set(choice.router, choice.port);
  return ports;
}

/** The places of the nodes that run on each way through a scope, and whether the run ends there, where the steps in `failed` fail and so does each that `refused` stops. */
function* runsThrough(
  plan: DagPlan,
  failed: ReadonlySet<string>,
  refused: readonly Reading[],
  effort: Effort,
): Generator<{ ran: number[]; ends: boolean }> {
  const { nodes } = plan;
  const handled = new Set(nodes.flatMap(({ guards }) => guards.map(({ source }) => failureOf(source))));
  const looks = refused.reduce((sum, { fail }) => sum + fail.size, sizeOf(plan));
  const open: Array<Choice | null> = [null];
  for (let way = open.pop(); way !== undefined; way = open.pop()) {
    effort.spend(looks);
    const ports = portsOf(way);
    let taking = way;
    const routes = new ScopeRoutes();
    // The steps that ended the run, and those behind them.
    const ended = new Set<string>();
    const ran: number[] = [];
    // The first way takes the first output of each router it comes to, and leaves the others to ways of their own.
    const takenBy = (router: DagIfNode | DagSwitchNode): number => {
      const taken = ports.get(router.id);
      if (taken !== undefined) return taken;
      for (let port = outputsOf(router) - 1; port > 0; port--)
        open.push({ router: router.id, port, before: taking });
      taking = { router: router.id, port: 0, before: taking };
      return 0;
    };
    for (const [i, node] of nodes.entries()) {
      if (node.guards.some(({ source }) => ended.has(failureOf(source) ?? source))) ended.add(node.id);
      else if (routes.takes(node)) {
        ran.push(i);
        if (failed.has(node.id) || (refused[i]!.stops && handled.has(node.id))) routes.ran(node.id, 'error');
        else if (refused[i]!.stops) ended.add(node.id);
        else {
          routes.ran(node.id, isRouter(node) ? takenBy(node) : 'any');
        }
      }
    }
    yield { ran, ends: ended.size > 0 };
  }
}

const outputsOf = (router: DagIfNode | DagSwitchNode): number =>
  router.kind === 'if' ? 2 : router.cases.length + 1;

// The outputs a reader is told of: `failing` failed, where `path` names it in the one way it can be named from there.
function whereFailed(path: readonly PathPart[], failing: string, naming: Naming): Record<string, unknown> {
  const at = path.findIndex(({ name }) => name === failing);
  const named: Naming =
    at === 0 ? 'straight' : path[0]?.name === 'loopPrev' ? 'round before' : 'through a loop';
  if (at === -1 || named !== naming) return {};
  return path
    .slice(0, at + 1)
    .reduceRight<unknown>((inner, { name }) => ({ [name]: inner }), FAILED) as Record<string, unknown>;
}

// What a run fills in of the step's own, a While's test after a round included.
function valuesOf(node: DagNode): unknown[] {
  switch (node.kind) {
    case 'action':
      return [node.props];
    case 'callWorkflow':
    case 'agent':
      return [node.input];
    case 'if':
    case 'while':
      return [node.condition];
    case 'switch':
      return node.cases;
    case 'forEach':
      return [node.items];
    case 'reply':
      return [node.answer];
    default:
      return [];
  }
}

// Whether `node` waits long, or a step inside it that runs also `whereNothingFails`.
const waitsLong = (node: DagNode, whereNothingFails = false): boolean =>
  node.kind === 'waitForEvent' ||
  (node.kind === 'delay' && (node as DagDelayNode).ms > LONG_WAIT_MS) ||
  childPlans(node).some((plan) =>
    (whereNothingFails ? [...reachedIn(plan, true).values()] : plan.nodes).some((step) =>
      waitsLong(step, whereNothingFails),
    ),
  );
