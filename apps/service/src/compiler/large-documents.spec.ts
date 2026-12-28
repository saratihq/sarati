import { validateForSave } from '../compose/author-validation';
import type { IREdge, IRNode, WorkflowIR } from '../ir/models';
import { failureChanges, TooManyWays } from './failure-changes';
import { failureLines } from './failure-words';
import { RunOrder } from './run-order';

class Doc {
  private readonly nodes: IRNode[] = [];
  private readonly edges: IREdge[] = [];

  constructor() {
    this.step('t', {}, 'orchestr:webhook').metadata = { trigger: true };
  }

  step(id: string, parameters: Record<string, unknown> = {}, node_type = 'text.concat', name = id): IRNode {
    const position = { x: 0, y: 0 };
    const node = { id, name, node_type, type_version: 1, parameters, position, metadata: {} } as IRNode;
    this.nodes.push(node);
    return node;
  }

  wire(from: string, to: string, port_type = 'main', source_port = 0): void {
    const ends = { source_node_id: from, source_port, target_node_id: to, target_port: 0 };
    this.edges.push({ id: `e${this.edges.length}`, ...ends, port_type });
  }

  /** A step at `after` whose failure a step of its own handles, or `handler`. */
  failing(id: string, after: string, parameters: Record<string, unknown> = {}, handler = `h${id}`): void {
    this.step(id, parameters);
    this.wire(after, id);
    if (handler === `h${id}`) this.step(handler);
    this.wire(id, handler, 'error');
  }

  get ir(): WorkflowIR {
    const settings = { execution_order: 'v1', extra: {} };
    const words = { version: '1', name: 'large', description: '' };
    return {
      ...words,
      nodes: this.nodes,
      edges: this.edges,
      settings,
      metadata: {},
    };
  }
}

const ids = (count: number, letter = 's'): string[] =>
  Array.from({ length: count }, (_, i) => `${letter}${i}`);

const built = (build: (doc: Doc) => void): WorkflowIR => {
  const doc = new Doc();
  build(doc);
  return doc.ir;
};

const allReadAll = (count: number): WorkflowIR =>
  built((doc) => {
    const all = ids(count);
    for (const id of all) {
      const others = all.filter((other) => other !== id);
      doc.failing(id, 't', { text: others.map((other) => `{{${other}.ok}}`).join(' ') });
    }
  });

const onePathNamesAll = (count: number): WorkflowIR =>
  built((doc) => {
    const text = `{{${ids(count).join('.')}}}`;
    for (const id of ids(count)) doc.failing(id, 't', { text });
  });

const eachAfterAllWaits = (count: number): WorkflowIR =>
  built((doc) => {
    doc.step('h');
    doc.step('all');
    for (const wait of ids(count, 'w')) {
      doc.step(wait, { amount: 1, unit: 'days' }, 'orchestr:wait_for_duration');
      doc.wire('t', wait);
      doc.wire(wait, 'all');
    }
    for (const id of ids(count)) doc.failing(id, 'all', {}, 'h');
  });

const eachWiredToAllBefore = (count: number): WorkflowIR =>
  built((doc) => {
    for (const [i, id] of ids(count).entries()) {
      doc.failing(id, 't');
      for (const before of ids(i)) doc.wire(before, id);
    }
  });

/** Steps side by side, and beside them a loop in which each handler is wired on to `on` steps of the normal path. */
const wiredOnInALoop = (steps: number, on: number): WorkflowIR =>
  built((doc) => {
    for (const id of ids(steps)) {
      doc.step(id);
      doc.wire('t', id);
    }
    doc.step('l', { items: '{{trigger.list}}' }, 'orchestr:loop');
    doc.wire('t', 'l');
    doc.step('a');
    doc.wire('l', 'a');
    for (const id of ids(on, 'm')) {
      doc.step(id);
      doc.wire('a', id);
    }
    for (const id of ids(10, 'f')) {
      doc.failing(id, 'l');
      for (const to of ids(on, 'm')) doc.wire(`h${id}`, to);
    }
  });

const waysPastALoopThatReads = (ifs: number, reading: number): WorkflowIR =>
  built((doc) => {
    doc.failing('f', 't');
    let at = 't';
    for (const id of ids(ifs, 'i')) {
      doc.step(id, { left: '{{trigger.yes}}', op: 'truthy' }, 'orchestr:if');
      doc.wire(at, id);
      at = `after-${id}`;
      doc.step(at);
      for (const output of [0, 1]) doc.wire(id, at, 'main', output);
    }
    doc.step('l', { items: '{{trigger.list}}' }, 'orchestr:loop');
    doc.wire('t', 'l');
    for (const id of ids(reading)) {
      doc.step(id, { text: '{{f.ok}}' });
      doc.wire('l', id);
    }
  });

const failingBeside = (count: number): WorkflowIR =>
  built((doc) => {
    doc.failing('f', 't');
    for (const id of ids(count)) {
      doc.step(id);
      doc.wire('t', id);
    }
  });

const agentWithTools = (failing: number, tools: number): WorkflowIR =>
  built((doc) => {
    doc.step('a', { max_steps: 5, input: '' }, 'orchestr:agent');
    doc.wire('t', 'a');
    for (const id of ids(failing)) doc.failing(id, 't');
    for (const [i, tool] of ids(tools, 'tool').entries()) {
      doc.step(tool, {
        text:
          i === 0
            ? ids(failing)
                .map((id) => `{{${id}.ok}}`)
                .join(' ')
            : '',
      });
      doc.wire('a', tool, 'tool');
    }
  });

const deepInLoops = (loops: number, names: number): WorkflowIR =>
  built((doc) => {
    doc.failing('f', 't');
    let at = 't';
    for (const id of ids(loops, 'l')) {
      doc.step(id, { items: '{{trigger.list}}' }, 'orchestr:loop');
      doc.wire(at, id);
      at = id;
    }
    doc.step('r', {
      text: ids(names)
        .map((id) => `{{${id}.ok}}`)
        .join(''),
    });
    doc.wire(at, 'r');
  });

const inARow = (count: number): WorkflowIR =>
  built((doc) =>
    ids(count).forEach((id, i, all) => {
      if (i === 0) doc.failing(id, 't');
      else {
        doc.step(id);
        doc.wire(all[i - 1]!, id);
      }
    }),
  );

describe('the effort of the report', () => {
  it.each<[string, WorkflowIR, number]>([
    ['each step and each step beside it', inARow(100), 100 * 100],
    ['each wire, for each failing step', eachWiredToAllBefore(40), 40 * 40 * 20],
    ['each name of a path, for each failing step and each that reads it', onePathNamesAll(40), 40 * 40 * 40],
    ['each wait before each other failing step, for each failing step', eachAfterAllWaits(40), 40 * 40 * 40],
    ['each wire followed only then, for each step', wiredOnInALoop(300, 60), 300 * 10 * 60],
    ['each step a loop fails for, on each way past it', waysPastALoopThatReads(10, 300), 1024 * 300],
    ["each of an agent's tools, for each failing step", agentWithTools(20, 500), 20 * 500],
    ['each name read, for each loop around it', deepInLoops(30, 500), 30 * 500],
  ])('counts %s', (_, ir, looks) => {
    expect(() => failureChanges(ir, looks)).toThrow(TooManyWays);
  });
});

describe('what is said of a large document', () => {
  const facts = {
    controlTypes: new Set(['orchestr:agent', 'orchestr:if', 'orchestr:loop', 'orchestr:switch']),
    authOf: () => 'none',
    isTriggerType: () => false,
    offersTrigger: () => true as const,
    variables: new Set<string>(),
    oneClick: false,
  };
  const oneStep = (text: string, name = 'Reads'): WorkflowIR =>
    built((doc) => {
      doc.step('r', { text }, 'text.concat', name);
      doc.wire('t', 'r');
    });
  const saved = (ir: WorkflowIR) => validateForSave(ir as unknown as Record<string, unknown>, facts);
  const lengthOf = (said: unknown): number => JSON.stringify(said).length;
  const unknown = (count: number): string[] => ids(count, 'u').map((id) => `${id}.ok`);

  it.each<[string, (size: number) => WorkflowIR]>([
    ['one reference with many alternatives', (size) => oneStep(`{{${unknown(size).join(' ?? ')}}}`)],
    [
      'a long name on a step with many references',
      (size) =>
        oneStep(
          unknown(size)
            .map((ref) => `{{${ref}}}`)
            .join(''),
          'N'.repeat(size),
        ),
    ],
    [
      'a long name on a step with many variables',
      (size) =>
        oneStep(
          ids(size)
            .map((id) => `{{$vars.${id}}}`)
            .join(''),
          'N'.repeat(size),
        ),
    ],
  ])('grows no faster than %s', (_, shape) => {
    const [once, twice] = [1_000, 2_000].map((size) => lengthOf(saved(shape(size))));
    expect(twice! / once!).toBeLessThan(2.2);
  });

  it.each<[string, WorkflowIR]>([
    ['steps that fail now too', allReadAll(4)],
    ['wires followed only now', wiredOnInALoop(2, 3)],
    ['steps that wait now too', eachAfterAllWaits(3)],
    ['steps that run now too', failingBeside(8)],
    ['loops that go on now', waysPastALoopThatReads(1, 3)],
    ["an agent's tools", agentWithTools(3, 3)],
  ])('holds only the start of each long name in the report on %s', (_, ir) => {
    for (const node of ir.nodes) node.name = `${node.id} ${'N'.repeat(9_000)}`;
    const lines = failureLines('Large', ir as unknown as Record<string, unknown>).flat();
    expect(lines.length).toBeGreaterThan(0);
    for (const said of lines) {
      expect(said).toMatch(/N{70,79}…/);
      expect(said.length).toBeLessThan(1_500);
    }
  });

  it('looks for the wire to draw only for the warnings that are told, however many steps read too soon', () => {
    const count = 500;
    const looked = jest.spyOn(RunOrder.prototype, 'whereToWire');
    const { warnings } = saved(
      built((doc) => {
        for (const id of ids(count)) {
          const others = ids(count).filter((other) => other !== id);
          doc.step(id, { texts: others.map((other) => `{{${other}.text}}`) });
          doc.wire('t', id);
        }
      }),
    );
    const told = warnings.map(({ message }) => message);
    expect(told[0]).toBe(
      `"s0" can fail: it uses "s1" but doesn't wait for it. Draw a wire from "s1" to "s0".`,
    );
    expect(told).toHaveLength(101);
    expect(told.at(-1)).toBe('And 249,400 more.');
    expect(looked.mock.calls.length).toBeLessThan(1_000);
    looked.mockRestore();
  });

  it('is found in no time that grows with the square of the spaces in a reference', () => {
    const text = `{{trigger.a??trigger.b${' '.repeat(200_000)}c ?? trigger.d}}`;
    const started = performance.now();
    const { ref_warnings } = saved(oneStep(text));
    // A few milliseconds, where a pattern that begins with the spaces took over 40 seconds.
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(ref_warnings.map((warning) => warning.includes('Put a space on each side of ??'))).toEqual([true]);
  });

  /** Loops inside one another, and in the innermost what `build` draws. */
  const inLoops = (count: number, build: (doc: Doc, last: string) => void): WorkflowIR =>
    built((doc) => {
      const around = ['t', ...ids(count, 'l')];
      around.slice(1).forEach((id, i) => loopAt(doc, id, around[i]!));
      build(doc, around.at(-1)!);
    });
  const loopAt = (doc: Doc, id: string, after: string, port = 0): void => {
    doc.step(id, { items: '{{trigger.rows}}' }, 'orchestr:loop');
    doc.wire(after, id, 'main', port);
  };
  /** Steps in a row, each one's error output wired to the step before it. */
  const rowWithWaysBack = (doc: Doc, after: string, count: number): void =>
    ids(count).forEach((id, i, all) => {
      doc.step(id);
      doc.wire(all[i - 1] ?? after, id);
      if (i > 0) doc.wire(id, all[i - 1]!, 'error');
    });
  const loopsIntoEach = (doc: Doc, after: string, steps: string[]): void =>
    steps.forEach((id, i) => {
      loopAt(doc, `m${i}`, after);
      doc.wire(`m${i}`, id);
    });
  /** Steps in a row, each also wired to as many further along as make `wires` in all. */
  const denseRow = (doc: Doc, after: string, count: number, wires: number): void => {
    const row = ids(count, 'd');
    row.forEach((id, i) => {
      doc.step(id);
      doc.wire(row[i - 1] ?? after, id);
    });
    for (let far = 2; far < count; far++)
      for (let i = far; i < count && doc.ir.edges.length < wires; i++) doc.wire(row[i - far]!, row[i]!);
  };

  it.each<[string, string, WorkflowIR]>([
    [
      'a row of steps with ways back',
      'leads back to it',
      inLoops(60, (doc, last) => {
        rowWithWaysBack(doc, last, 930);
        loopAt(doc, 'm', last);
        doc.wire('m', 's929');
      }),
    ],
    [
      'such a row with a loop into each step',
      'Loop bodies overlap',
      inLoops(60, (doc, last) => {
        rowWithWaysBack(doc, last, 465);
        loopsIntoEach(doc, last, ids(465));
      }),
    ],
    [
      'such a row that goes on into steps wired to one another',
      'Loop bodies overlap',
      inLoops(60, (doc, last) => {
        rowWithWaysBack(doc, last, 400);
        loopsIntoEach(doc, last, ids(400));
        denseRow(doc, 's0', 95, 5_000);
      }),
    ],
    [
      'loops in a row whose steps lead to those beside them',
      'Loop bodies overlap',
      inLoops(64, (doc, last) => {
        const row = ids(467, 'm');
        row.forEach((id, i) => {
          loopAt(doc, id, row[i - 1] ?? last, i === 0 ? 0 : 1);
          doc.step(`s${i}`);
          doc.wire(id, `s${i}`);
        });
        for (const i of row.keys()) {
          if (i > 0) doc.wire(`s${i}`, `s${i - 1}`, 'error');
          if (i < row.length - 1) doc.wire(`s${i}`, `s${i + 1}`, 'error');
        }
      }),
    ],
  ])(
    'is found in a short time in loops inside one another: %s',
    (_, said, ir) => {
      const started = performance.now();
      const { errors } = saved(ir);
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(errors.map(({ message }) => message)).toEqual([expect.stringContaining(said)]);
    },
    60_000,
  );
});
