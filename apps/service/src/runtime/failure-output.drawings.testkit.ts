import type { Drawing, StepKind, Wire } from './failure-output.oracle.testkit';

/** Drawings for the failure-output rule: known tricky shapes, and generated ones around them. */

const LETTERS: Record<string, StepKind> = {
  T: 'trigger',
  A: 'action',
  K: 'code',
  G: 'agent',
  C: 'call',
  I: 'if',
  S: 'switch',
  L: 'each',
  W: 'while',
  E: 'event',
  D: 'delay',
};
const CLASSES: Record<string, string> = {
  x: 'AAC',
  r: 'IS',
  l: 'LLW',
  n: 'ISLWED',
  d: 'AAAAAAAKCGIE',
  '?': 'AAAAAGGCKISLWED',
};
const FAILABLE: ReadonlySet<StepKind> = new Set(['action', 'code', 'agent', 'call']);
const LOOPS: ReadonlySet<StepKind> = new Set(['each', 'while']);
const PORTS: Partial<Record<StepKind, number>> = { if: 2, switch: 3 };
/** The number of a wire that says none, as one written by hand or by an agent may not: no output of an If or a Switch, and of a loop the one after it. */
const UNSAID = Number.NaN;

function rng(seed: number): () => number {
  let a = seed ^ 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(r: () => number, items: readonly T[]): T {
  return items[Math.floor(r() * items.length)]!;
}

function shuffle<T>(r: () => number, items: T[]): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
}

function kindFrom(r: () => number, code: string): StepKind {
  const letter = CLASSES[code] ? pick(r, [...CLASSES[code]]) : code;
  return LETTERS[letter]!;
}

interface DraftEdge {
  id: string;
  s: string;
  t: string;
  type: 'main' | 'error' | 'tool';
  port: number;
}

class Draft {
  readonly kinds = new Map<string, StepKind>();
  order: string[] = [];
  edges: DraftEdge[] = [];
  private made = 0;

  constructor(readonly r: () => number) {}

  add(kind: StepKind): string {
    const id = `${kind === 'trigger' ? 't' : 'n'}${this.made++}`;
    this.kinds.set(id, kind);
    this.order.push(id);
    return id;
  }

  steps(): string[] {
    return this.order.filter((id) => this.kinds.get(id) !== 'trigger');
  }

  triggers(): string[] {
    return this.order.filter((id) => this.kinds.get(id) === 'trigger');
  }

  wire(s: string, t: string, type: DraftEdge['type'], port = 0): void {
    this.edges.push({ id: `e${this.edges.length}`, s, t, type, port });
  }

  randomWire(s: string): void {
    const others = this.steps().filter((id) => id !== s);
    const t = others.length === 0 || this.r() < 0.04 ? s : pick(this.r, others);
    const kind = this.kinds.get(s)!;
    const roll = this.r();
    if (LOOPS.has(kind))
      return roll < 0.85 ? this.wire(s, t, 'main', roll < 0.5 ? 0 : 1) : this.wire(s, t, 'error');
    if (kind === 'if' || kind === 'switch') {
      return roll < 0.85
        ? this.wire(s, t, 'main', Math.floor(this.r() * PORTS[kind]!))
        : this.wire(s, t, 'error');
    }
    if (kind === 'agent') return this.wire(s, t, roll < 0.45 ? 'main' : roll < 0.7 ? 'error' : 'tool');
    if (FAILABLE.has(kind)) return this.wire(s, t, roll < 0.62 ? 'main' : roll < 0.97 ? 'error' : 'tool');
    this.wire(s, t, roll < 0.85 ? 'main' : 'error');
  }

  dropTriggers(): void {
    const gone = new Set(this.triggers());
    this.order = this.order.filter((id) => !gone.has(id));
    this.edges = this.edges.filter((e) => !gone.has(e.s));
  }

  /** The drawing, `unsaid` choosing the wires that don't say which output they leave by. */
  drawing(unsaid: (wire: DraftEdge) => boolean): Drawing {
    return {
      steps: this.order.map((id) => ({ id, kind: this.kinds.get(id)! })),
      wires: this.edges.map((e): Wire => ({
        from: e.s,
        to: e.t,
        output: e.type === 'main' ? 'normal' : e.type,
        port: e.type === 'main' && unsaid(e) ? UNSAID : e.port,
      })),
    };
  }
}

// Failure shapes from the review history: a>b main, a>1>b port 1, a*b body, a!b error, a~b tool, :K kind.
const MOTIFS = [
  'T>f; f!g:G; g~f',
  'T>p; p>f; f>q; f!g:G; g~f',
  'T>a; a>L:l; L*x; L>1>m; x!m',
  'T>a; a>L:l; L*x; a!x',
  'T>f; f>p; p!f',
  'T>a; a>b; a!h; h>k; k!h',
  'T>L:l; L*x; x>y; y!x',
  'T>a; a>L:l; L*x; a!h; x!h',
  'T>a; a>L:l; L>1>m; L*x; m!h; x!h',
  'T>L:l; L*x; L>1>M:l; M*z; x!h; z!h',
  'T>f; f>g:G; g~f',
  'T>p; p>q; T>a; a>b; q!h; h>a',
  'T>a; a>b; T>p; p!a',
  'T>a; a>L:l; L*x; x>c:r; c>y; c>1>d; L>1>d',
  'T>p; p>q; q!n; q!o; p!n; n!o',
  'f>L:l; L*x; L>1>g:G; g~t; f!h:G; h~f',
  'T>a; a>L:l; L*x; T>x',
  'T>t:x; T>g:G; g~t',
  'T>m:G; m~s:x; m!h:G; h~s',
  'T>f; f>p; p>n; f!L:l; L*n',
  'T>a; a>b; a!L:l; L*x; T>x',
  'T>r; r>f; f>p; p!L:l; L*f',
  'T>f; f>p; p!L:l; L*f',
  'T>a; a>L:l; a>M:l; M*L; L*M; L>1>x',
  'T>f; f>p; p>n; p!g:G; g~n',
  'T>a; a>b; a!h; b!g:G; g~h',
  'T>a; a>L:l; L*g:G; g~r; L>1>r',
  'f>g:G; g>o; g~f',
  'T>L:l; L*w:E; w>s; w!n; L>1>n',
  'T>a; a>L:l; L*x; x>c:r; c>y; c!d; L>1>d',
  'T>A:G; T>B:G; A~B; B~A',
  'r:G~f; f>r; f>o:G; o~r',
  'T>a; a>g:G; a>k:G; g~k; k~g',
  'T>p; p>g:G; g~t; t!h; h>g',
  'T>a; a>L:l; L*g:G; g~t; a!t',
  'T>a; a>g:G; g~t; a!t',
  'f>p; p!f',
  'f!h; h>f',
  'a>b; b>c; c!a',
  'a>L:l; L*x; x!h; h>a',
  'T>a; a>L:l; L*g:G; g~s:x; s>L',
  'T>a; a>L:l; L*g:G; g~s:x; s>a',
  'T>L:l; L*x; x>L',
  'T>L:l; L*x; x!L',
  'L:l*x; x>L',
  'T>c:r; c!h',
  'T>w:n; w!h',
  'T>a:A; a~b',
  'T>g:G; g~t:x; t>m',
  'T>f; f!h; h!k; k!j; k>h',
  'T>a; a>L:l; L*x; x>L; L>1>m',
  'T>p; p>t:x; T>g:G; g~t',
  'T>a; a!g:G; g~t:x; T>t',
  'T>a; a>g:G; g~t:x; t>g',
  'T>a; a>L:l; L*t:x; t>g:G; g~t',
  'T>a; a!L:l; L*x; x!h; h>a',
  'T>a; a>g:G; g~s:x; a!n; n>s; s>l',
  'T>a; a>g:G; g~h:x; a!b; b!h; h>k',
  'T>L:l; L>1>M:l; L*x; x!h:x; h>k; M*g:G; g~h',
  'T>s:x; T>g:G; g>z; g~s; z!h; h>g',
  'T>s:x; T>g:G; g~s; x!g',
  'T>s:x; T>g:G; g~s; g~g',
  'n9:K!n11:C; n2:E>n7:A; n7!n1:C; n9!n1; n5:G!n7; n1>n2; n11>n5; n3:C!n5; n7>n11',
  'n5:G~n2; n2>n1; n11>n5; n12>n2; n1>n11; n7:l*n5; n5!n12',
];

const STATEMENT = /^(\w+)(?::(\w))?(>(?:\d+|\?)>|[>!~*])(\w+)(?::(\w))?$/;

function applyMotif(d: Draft, motif: string, glue: boolean): void {
  const statements = motif.split(';').map((s) => STATEMENT.exec(s.trim())!);
  const want = new Map<string, string>();
  for (const [, s, sk, , t, tk] of statements) {
    if (sk) want.set(s!, sk);
    if (tk) want.set(t!, tk);
  }
  for (const [, s, , op, t] of statements) {
    if (op === '*' && !want.has(s!)) want.set(s!, 'l');
    if (op === '~' && !want.has(s!)) want.set(s!, 'G');
    if (op === '~' && !want.has(t!)) want.set(t!, 'x');
  }
  const roles = [...new Set(statements.flatMap(([, s, , , t]) => [s!, t!]))];
  const ids = new Map<string, string>();
  const glueable = roles.filter(
    (role) => role !== 'T' && !statements.some(([, s, , op]) => s === role && op !== '>'),
  );
  if (glue && glueable.length > 0 && d.steps().length > 0) ids.set(pick(d.r, glueable), pick(d.r, d.steps()));
  for (const role of roles) {
    if (ids.has(role)) continue;
    ids.set(
      role,
      role === 'T' ? (d.triggers()[0] ?? d.add('trigger')) : d.add(kindFrom(d.r, want.get(role) ?? 'd')),
    );
  }
  for (const [, s, , op, t] of statements) {
    const port = op!.length > 1 ? Number(op!.slice(1, -1)) : 0;
    const type = op === '!' ? 'error' : op === '~' ? 'tool' : 'main';
    d.wire(ids.get(s!)!, ids.get(t!)!, type, port);
  }
}

function randomGraph(d: Draft, size: number): void {
  const r = d.r;
  for (let n = size; n > 0; n--) d.add(kindFrom(r, '?'));
  const steps = d.steps();
  for (const s of steps) for (let k = pick(r, [0, 1, 1, 1, 2, 2, 3]); k > 0; k--) d.randomWire(s);
  const loops = steps.filter((s) => LOOPS.has(d.kinds.get(s)!));
  if (loops.length > 0 && r() < 0.35) d.wire(pick(r, steps), pick(r, loops), r() < 0.7 ? 'main' : 'error');
  for (let k = pick(r, [0, 1, 1, 1, 1, 2]); k > 0; k--) {
    const trigger = d.add('trigger');
    d.wire(trigger, pick(r, steps), 'main');
    if (r() < 0.3) d.wire(trigger, pick(r, steps), 'main');
  }
}

// In every second drawing about one wire in five; chosen apart from the drawing, which stays the same for its seed.
function saysNone(seed: number): () => boolean {
  const r = rng(~seed);
  const some = r() < 0.5;
  return () => some && r() < 0.2;
}

/** The drawing a seed stands for: a known shape or a random one, sometimes with more added; `large` glues several together. */
export function drawingFor(seed: number, large = false): Drawing {
  const r = rng(seed);
  const d = new Draft(r);
  if (large) {
    if (r() < 0.75) randomGraph(d, 6 + Math.floor(r() * 14));
    else for (let k = 1 + Math.floor(r() * 3); k > 0; k--) applyMotif(d, pick(r, MOTIFS), r() < 0.6);
  } else if (r() < 0.3) randomGraph(d, 2 + Math.floor(r() * 7));
  else {
    applyMotif(d, pick(r, MOTIFS), false);
    if (r() < 0.3) applyMotif(d, pick(r, MOTIFS), r() < 0.6);
  }
  if (r() < 0.5) {
    for (let k = pick(r, [0, 1, 1, 2]); k > 0; k--) d.add(kindFrom(r, '?'));
    for (let k = pick(r, [0, 1, 1, 2, 3]); k > 0; k--) d.randomWire(pick(r, d.steps()));
  }
  const roll = r();
  if (roll < 0.18) d.dropTriggers();
  else if (roll < 0.3) d.wire(d.add('trigger'), pick(r, d.steps()), 'main');
  if (r() < 0.5) shuffle(r, d.order);
  if (r() < 0.5) shuffle(r, d.edges);
  const unsaid = saysNone(seed);
  return d.drawing(() => unsaid());
}

/** One normal output of a step, or its error output; a loop's is the one after it. */
function anyOutput(d: Draft, step: string): [DraftEdge['type'], number] {
  const kind = d.kinds.get(step)!;
  if (LOOPS.has(kind)) return ['main', 1];
  if (FAILABLE.has(kind) && d.r() < 0.45) return ['error', 0];
  return ['main', Math.floor(d.r() * (PORTS[kind] ?? 1))];
}

// Steps from left to right, each wired only to ones before it at the same place, so nothing leads back or crosses a loop's edge.
function drawPlace(d: Draft, size: number, loop: string | null, depth: number): void {
  const here: string[] = [];
  const tools: string[] = [];
  for (let n = size; n > 0; n--) {
    const id = d.add(kindFrom(d.r, depth < 2 ? '?' : 'd'));
    const isFirst = here.length === 0;
    if (loop !== null && (isFirst || d.r() < 0.2)) d.wire(loop, id, 'main', 0);
    const least = loop !== null && !isFirst ? 1 : 0;
    for (let k = isFirst ? 0 : Math.max(least, pick(d.r, [0, 1, 1, 2, 2, 3])); k > 0; k--) {
      const from = pick(d.r, here);
      d.wire(from, id, ...anyOutput(d, from));
    }
    here.push(id);
    const kind = d.kinds.get(id)!;
    if (LOOPS.has(kind)) drawPlace(d, 1 + Math.floor(d.r() * 4), id, depth + 1);
    if (kind !== 'agent') continue;
    for (let k = pick(d.r, [0, 1, 1, 2]); k > 0; k--) {
      const tool = tools.length > 0 && d.r() < 0.25 ? pick(d.r, tools) : d.add(kindFrom(d.r, 'x'));
      tools.push(tool);
      d.wire(id, tool, 'tool');
    }
  }
}

/** A drawing that may be saved, with loops, handlers that lead back into the flow, and agents with tools. */
export function soundDrawingFor(seed: number): Drawing {
  const d = new Draft(rng(seed));
  drawPlace(d, 2 + Math.floor(d.r() * 6), null, 0);
  const entered = new Set(d.edges.map((e) => e.t));
  const trigger = d.add('trigger');
  for (const id of d.steps()) if (!entered.has(id)) d.wire(trigger, id, 'main');
  for (let k = pick(d.r, [0, 0, 1, 2]); k > 0; k--) d.wire(trigger, pick(d.r, d.steps()), 'main');
  if (d.r() < 0.5) shuffle(d.r, d.order);
  if (d.r() < 0.5) shuffle(d.r, d.edges);
  const unsaid = saysNone(seed);
  // A wire into a loop's body has to say so.
  return d.drawing(({ s, port }) => unsaid() && !(LOOPS.has(d.kinds.get(s)!) && port === 0));
}

/** A drawing on one line: a>b normal, a>1>b its second normal output, a>?>b one it doesn't say, a*b into a loop's body, a!b error, a~b tool. */
export function sketch(drawing: Drawing): string {
  const kinds = new Map(drawing.steps.map((s) => [s.id, s.kind]));
  const op = (w: Wire): string => {
    if (w.output === 'error') return '!';
    if (w.output === 'tool') return '~';
    if (LOOPS.has(kinds.get(w.from)!) && w.port === 0) return '*';
    return w.port === 0 ? '>' : `>${Number.isNaN(w.port) ? '?' : w.port}>`;
  };
  const steps = drawing.steps.map((s) => `${s.id}:${s.kind}`).join(' ');
  return `${steps} | ${drawing.wires.map((w) => `${w.from}${op(w)}${w.to}`).join(' ')}`;
}

/** A drawing written by hand: each step keeps its name and is an app step unless its kind's letter follows it, `T` is the trigger. */
export function drawn(shape: string): Drawing {
  const kinds = new Map<string, StepKind>();
  const wires: Wire[] = [];
  for (const statement of shape.split(';')) {
    const [, from, fromKind, op, to, toKind] = STATEMENT.exec(statement.trim())!;
    for (const [id, letter] of [
      [from!, fromKind],
      [to!, toKind],
    ] as const) {
      if (letter || !kinds.has(id)) kinds.set(id, id === 'T' ? 'trigger' : LETTERS[letter ?? 'A']!);
    }
    const output = op === '!' ? 'error' : op === '~' ? 'tool' : 'normal';
    wires.push({ from: from!, to: to!, output, port: op!.length > 1 ? Number(op!.slice(1, -1)) : 0 });
  }
  return { steps: [...kinds].map(([id, kind]) => ({ id, kind })), wires };
}
