/**
 * What the failure-output rule says about a drawing, worked out from the words of its ADR alone.
 * It reads no code of the compiler or the engine, and neither may read it.
 */

export type StepKind =
  'trigger' | 'action' | 'code' | 'agent' | 'call' | 'if' | 'switch' | 'each' | 'while' | 'event' | 'delay';

export interface Wire {
  from: string;
  to: string;
  /** The output it leaves by: a normal one, the error output, or an agent's tool output. */
  output: 'normal' | 'error' | 'tool';
  /** Which normal output: an If has 0 and 1, a Switch one for each case and a last one, a Loop 0 for its body and 1 for after it. */
  port: number;
}

export interface Drawing {
  steps: ReadonlyArray<{ id: string; kind: StepKind }>;
  wires: readonly Wire[];
}

/** What happens in one run, asked for a step at a place: '' outside loops, `each#1/` in the second round of loop `each`. */
export interface World {
  fails(step: string, place: string): boolean;
  /** Set to Continue: a failure counts as success unless something is wired to the error output. */
  continues(step: string): boolean;
  port(router: string, place: string): number;
  rounds(loop: string, place: string): number;
}

/** One run. A key is a step's place and id, such as `each#1/send`. */
export interface Story {
  /** `failed` when a failure nobody handles ended it. */
  ended: 'completed' | 'failed';
  /** Every step that runs; in a run that failed, every step that may have started before it ended. */
  ran: Set<string>;
  /** Every step that is skipped, with the failed steps it was skipped for; none where an If or Switch went another way. */
  skipped: Map<string, string[]>;
  /** The tools each agent has, by the agent's key: they run only when it calls them. */
  tools: Map<string, string[]>;
}

const CAN_FAIL: ReadonlySet<StepKind> = new Set(['action', 'code', 'agent', 'call']);
const CAN_BE_TOOL: ReadonlySet<StepKind> = new Set(['action', 'call']);
const LOOPS: ReadonlySet<StepKind> = new Set(['each', 'while']);
const ROUTERS: ReadonlySet<StepKind> = new Set(['if', 'switch']);

/** Why a drawing is refused when a version is saved. */
export interface Fault {
  /** `circle`: a way leads back to an earlier step. `loop edge`: a wire crosses the edge of a loop's body. */
  why: 'circle' | 'loop edge' | 'no error output' | 'tool';
  wire: Wire;
  /** The loop whose edge the wire crosses. */
  loop?: string;
}

class Reading {
  readonly kind = new Map<string, StepKind>();
  /** Wires between steps that lead somewhere. */
  readonly ways: Wire[];
  /** A trigger's wires, which say where a run begins. */
  readonly begins: Wire[];
  readonly toolWires: Wire[];
  readonly tools: ReadonlySet<string>;
  /** What each loop's body output leads to. */
  readonly bodies = new Map<string, Set<string>>();

  constructor(readonly drawing: Drawing) {
    for (const step of drawing.steps) this.kind.set(step.id, step.kind);
    const between = drawing.wires.filter((w) => this.kind.get(w.from) !== 'trigger');
    this.begins = drawing.wires.filter((w) => this.kind.get(w.from) === 'trigger');
    this.ways = between.filter((w) => w.output !== 'tool');
    this.toolWires = between.filter((w) => w.output === 'tool' && this.kind.get(w.from) === 'agent');
    this.tools = new Set(this.toolWires.map((w) => w.to));
    for (const [id, kind] of this.kind) if (LOOPS.has(kind)) this.bodies.set(id, this.bodyOf(id));
  }

  startsRound(wire: Wire): boolean {
    return LOOPS.has(this.kind.get(wire.from)!) && wire.output === 'normal' && wire.port === 0;
  }

  private bodyOf(loop: string): Set<string> {
    const body = new Set(this.ways.filter((w) => w.from === loop && this.startsRound(w)).map((w) => w.to));
    for (const id of body) {
      if (id === loop) continue;
      for (const w of [...this.ways, ...this.toolWires]) if (w.from === id) body.add(w.to);
    }
    return body;
  }

  /** The innermost loop a step is in the body of; null outside loops. */
  loopOf(step: string): string | null {
    const around = [...this.bodies].filter(([loop, body]) => loop !== step && body.has(step));
    around.sort(([, a], [, b]) => a.size - b.size);
    return around[0]?.[0] ?? null;
  }

  /** A step's wires from other steps; the wire that starts a round comes from the loop around it. */
  into(step: string): Wire[] {
    return this.ways.filter((w) => w.to === step && !this.startsRound(w));
  }

  /** The first wires into the steps of a loop's body, or outside loops the trigger's: a step only error outputs lead to has none. */
  firstWires(loop: string | null): Wire[] {
    const own = [...this.kind.keys()].filter(
      (id) => this.kind.get(id) !== 'trigger' && this.loopOf(id) === loop,
    );
    const ordinary = new Set(own.filter((id) => this.into(id).length === 0));
    for (const id of ordinary)
      for (const w of this.ways)
        if (w.from === id && w.output === 'normal' && !this.startsRound(w)) ordinary.add(w.to);
    const first =
      loop === null ? this.begins : this.ways.filter((w) => w.from === loop && this.startsRound(w));
    return first.filter((w) => ordinary.has(w.to));
  }

  leadsTo(from: string, to: string): boolean {
    const seen = new Set([from]);
    for (const id of seen) {
      for (const w of this.ways) {
        if (w.from !== id) continue;
        if (w.to === to) return true;
        seen.add(w.to);
      }
    }
    return false;
  }
}

/** Every reason to refuse this drawing when a version of it is saved; none when it may be saved. */
export function faultsOf(drawing: Drawing): Fault[] {
  const read = new Reading(drawing);
  const faults: Fault[] = [];
  for (const wire of drawing.wires) {
    if (wire.output === 'error' && !CAN_FAIL.has(read.kind.get(wire.from)!)) {
      faults.push({ why: 'no error output', wire });
    }
  }
  for (const wire of read.ways)
    if (read.leadsTo(wire.to, wire.from) || wire.to === wire.from) faults.push({ why: 'circle', wire });
  for (const wire of [...read.ways, ...read.toolWires]) {
    for (const [loop, body] of read.bodies) {
      const inside = body.has(wire.from) || (wire.from === loop && read.startsRound(wire));
      if (body.has(wire.to) && !inside) faults.push({ why: 'loop edge', wire, loop });
    }
  }
  for (const wire of read.toolWires) {
    const isLeaf =
      CAN_BE_TOOL.has(read.kind.get(wire.to)!) &&
      !read.ways.some((w) => w.from === wire.to || w.to === wire.to);
    if (!isLeaf) faults.push({ why: 'tool', wire });
  }
  return faults;
}

/** The innermost loop whose body a step is in; null outside loops. */
export function loopAround(drawing: Drawing, step: string): string | null {
  return new Reading(drawing).loopOf(step);
}

/** What runs, in a drawing without faults. */
export function storyOf(drawing: Drawing, world: World): Story {
  const read = new Reading(drawing);
  const story: Story = { ended: 'completed', ran: new Set(), skipped: new Map(), tools: new Map() };
  tellRound(read, world, null, '', story);
  return story;
}

/** The failures a wire carries. A live wire carries those whose handler path led to it, a dead one those that cut it. */
interface Carried {
  live: boolean;
  failures: ReadonlySet<string>;
}
const NOTHING: Carried = { live: false, failures: new Set() };
/** What a first wire carries: it is live in every run, or every round, and no failure led to it. */
const ALWAYS: Carried = { live: true, failures: new Set() };

/** One round of a loop's body, or everything outside loops. A failure is carried no further than this. False when it ended the run. */
function tellRound(read: Reading, world: World, loop: string | null, place: string, story: Story): boolean {
  const here = [...read.kind].filter(
    ([id, kind]) => kind !== 'trigger' && !read.tools.has(id) && read.loopOf(id) === loop,
  );
  const first = read.firstWires(loop);
  const carried = new Map<Wire, Carried>(first.map((w) => [w, ALWAYS]));
  const waiting = new Set(here.map(([id]) => id));
  let ended = false;
  const into = (id: string): Wire[] => [...read.into(id), ...first.filter((w) => w.to === id)];
  for (;;) {
    const id = [...waiting].find((step) => into(step).every((w) => carried.has(w)));
    if (id === undefined) return !ended && waiting.size === 0;
    waiting.delete(id);
    const settled = tellStep(
      read,
      world,
      id,
      place,
      into(id).map((w) => carried.get(w)! && { wire: w, ...carried.get(w)! }),
      story,
    );
    if (settled === null) ended = true;
    else for (const w of read.ways) if (w.from === id) carried.set(w, settled(w));
  }
}

/** Runs or skips one step, and tells what each wire out of it then carries; null when the run ends here. */
function tellStep(
  read: Reading,
  world: World,
  id: string,
  place: string,
  into: ReadonlyArray<Carried & { wire: Wire }>,
  story: Story,
): ((out: Wire) => Carried) | null {
  const key = `${place}${id}`;
  const live = into.filter((w) => w.live);
  const handled = new Set(live.flatMap((w) => [...w.failures]));
  const open = new Set(into.flatMap((w) => (w.live ? [] : [...w.failures])).filter((f) => !handled.has(f)));
  const isHandlerNow = live.some((w) => w.wire.output === 'error');
  if (into.length > 0 && (live.length === 0 || (open.size > 0 && !isHandlerNow))) {
    story.skipped.set(key, [...open].sort());
    return (out) => (out.output === 'error' ? NOTHING : { live: false, failures: open });
  }

  story.ran.add(key);
  const kind = read.kind.get(id)!;
  if (kind === 'agent') {
    story.tools.set(
      key,
      read.toolWires.filter((w) => w.from === id).map((w) => w.to),
    );
  }
  if (LOOPS.has(kind)) {
    for (let round = 0; round < world.rounds(id, place); round++) {
      if (!tellRound(read, world, id, `${place}${id}#${round}/`, story)) return null;
    }
  }
  const hasHandler = read.ways.some((w) => w.from === id && w.output === 'error');
  const failed = CAN_FAIL.has(kind) && world.fails(id, place);
  if (failed && !hasHandler && !world.continues(id)) {
    story.ended = 'failed';
    return null;
  }
  const passes: Carried = { live: true, failures: handled };
  if (failed && hasHandler) {
    return (out) =>
      out.output === 'error'
        ? { live: true, failures: new Set([...handled, id]) }
        : { live: false, failures: new Set([id]) };
  }
  return (out) => {
    if (out.output === 'error') return NOTHING;
    return ROUTERS.has(kind) && world.port(id, place) !== out.port ? NOTHING : passes;
  };
}
