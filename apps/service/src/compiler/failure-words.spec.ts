import type { WorkflowIR } from '../ir/models';
import { drawn, sketch, soundDrawingFor } from '../runtime/failure-output.drawings.testkit';
import { documentOf, settingFor, type Setting } from '../runtime/failure-output.engine.testkit';
import type { Drawing } from '../runtime/failure-output.oracle.testkit';
import { failureChanges, type FailureChange, TooManyWays } from './failure-changes';
import { failureLines, failureNotes, failureReport } from './failure-words';

const ENOUGH = 1_000_000;

const NAMES: Readonly<Record<string, string>> = {
  A: 'Get price',
  B: 'Get stock',
  C: 'Update sheet',
  D: 'Log',
  E: 'Send mail',
  H: 'Alert',
  L: 'Each order',
  P: 'Approve',
};

type Reads = Readonly<Record<string, string>>;

function documentIn(drawing: Drawing, reads: Reads = {}): WorkflowIR {
  const setting: Setting = {
    ...settingFor(0, drawing, 'nothing'),
    continues: () => false,
    reads: (step) => reads[step],
  };
  const ir = documentOf(drawing, setting);
  return { ...ir, nodes: ir.nodes.map((node) => ({ ...node, name: NAMES[node.id] ?? node.id })) };
}

const notes = (shape: string, reads?: Reads): string[] =>
  failureNotes(documentIn(drawn(shape), reads)).map(({ step, message }) => `${step}: ${message}`);

describe('the note of an error output on publishing', () => {
  it.each([
    ['a workflow without one', 'T>A; A>C', {}],
    ['one after which nothing else runs', 'T>A; A>C; A!H', {}],
    ['one that leads two steps on', 'T>A; A>C; A!H; H>D', { H: '{{A.error.message}}' }],
    ['a wire no run follows, today or then', 'T>A; A>L:L; L*C; A!C; A!H', {}],
    ['a workflow no run can be made of', 'T>A; A>A; T>C; A!H', {}],
    ['a wire that doesn’t say by which output it leaves an If', 'T>A; A>D; A!i:I; i>?>D', {}],
    ['a step no run comes to', 'T>i:I; i>?>A; A>C; A!H', {}],
    ['a handler no run comes to', 'T>A; A>C; A!i:I; i>?>H', {}],
  ])('says nothing of %s', (_what, shape, reads) => {
    expect(notes(shape, reads)).toEqual([]);
  });

  it('names what runs beside the step, and where to lead a wire to keep it from running', () => {
    expect(notes('T>A; T>C; A!H')).toEqual([
      'A: In a coming version "Update sheet" also runs when "Get price" fails. To prevent that, lead a wire from "Get price" to "Update sheet".',
    ]);
    expect(notes('T>A; T>C; C>D; T>E; A!H')).toEqual([
      'A: In a coming version "Update sheet", "Log" and "Send mail" also run when "Get price" fails. To prevent that, lead a wire from "Get price" to "Update sheet" and "Send mail".',
    ]);
  });

  it('names the steps a wire that is ignored today leads to', () => {
    expect(notes('T>A; A>D; D>E; A!H; H>D')).toEqual([
      'A: In a coming version "Log" and "Send mail" also run when "Get price" fails. To prevent that, remove the wire from "Alert" to "Log".',
    ]);
  });

  it('names only what can run beside the step, past however many IFs, and says nothing where that takes too long', () => {
    const ifs = (count: number): string[] =>
      Array.from({ length: count }, (_, i) => `T>I${i}:I; I${i}>c${i}`);
    const shape = (count: number): string => ['T>S:I; S>0>A; S>1>C; T>D; A!H', ...ifs(count)].join('; ');
    const [note] = notes(shape(8));
    expect(note).toContain('"Log", "c0" and 7 more also run when "Get price" fails.');
    expect(note).not.toContain('Update sheet');
    expect(notes(shape(18))).toEqual([]);
    expect(() => failureChanges(documentIn(drawn(shape(18))), ENOUGH)).toThrow(TooManyWays);
  });

  it('says only the worst, what to do about that, and how much more there is', () => {
    expect(notes('T>A; T>C; A>D; A!H; H>D', { D: '{{A.email}}' })).toEqual([
      'A: In a coming version the run goes on after "Get price" fails, and "Log" would then fail too: it reads "email" from "Get price". Give it a fallback, {{A.email ?? "none"}}, or remove the wire from "Alert" to "Log". 1 more thing changes after "Get price".',
    ]);
    expect(notes('T>A; T>C; C>E; A!H', { E: '{{A.email}}' })).toEqual([
      'A: In a coming version the run goes on after "Get price" fails, and "Send mail" would then fail too: it reads "email" from "Get price". Give it a fallback, {{A.email ?? "none"}}, or lead a wire from "Get price" to "Update sheet". 1 more thing changes after "Get price".',
    ]);
  });

  it.each([
    ['{{A.email}}', '{{A.email ?? "none"}}'],
    ['{{ A }}', '{{A ?? "none"}}'],
    ['{{A.email ?? A.phone}}', '{{A.email ?? A.phone ?? "none"}}'],
  ])('offers a fallback for %s that repairs it', (text, repaired) => {
    const shape = 'T>A; A>D; A!H; H>D';
    expect(notes(shape, { D: text })[0]).toContain(`Give it a fallback, ${repaired}, or`);
    expect(notes(shape, { D: repaired })[0]).toContain('"Log" also runs when "Get price" fails.');
  });

  it.each([
    ['two wires lead on from the handler', 'T>A; A>D; A>E; A!H; H>D; H>E'],
    ['a step beside the failed one shares the handler', 'T>A; A>D; A!H; T>C; C!H; H>D'],
  ])('names only the wire that leads to the step where %s', (_where, shape) => {
    expect(notes(shape, { D: '{{A.email}}' })[0]).toContain(
      '{{A.email ?? "none"}}, or remove the wire from "Alert" to "Log". 1 more thing changes',
    );
  });

  it('says of no step that it fails for a value a variable stands in for', () => {
    expect(notes('T>A; A>D; A!H; H>D', { D: '{{A.email ?? $vars.city}}' }).join()).not.toContain('fail too');
    expect(notes('T>A; A>D; A!H; H>D', { D: '{{A.email ?? vars$.city}}' })[0]).toContain(
      '{{A.email ?? vars$.city ?? "none"}}',
    );
  });

  it('tells of the step that fails before a handler that is lost', () => {
    expect(notes('T>A; A>C; A!B; B>C; C!H; C>E', { E: '{{A.email}}' })).toEqual([
      expect.stringMatching(
        /"Send mail" would then fail too: .*\. 2 more things change after "Get price"\.$/,
      ),
    ]);
  });

  it('gives only the fallback where one change of the drawing is not enough', () => {
    expect(notes('T>B; B>A; B>D; A!H; H>D', { D: '{{A.email}}' })[0]).toBe(
      'A: In a coming version the run goes on after "Get price" fails, and "Log" would then fail too: it reads "email" from "Get price". Give it a fallback, {{A.email ?? "none"}}.',
    );
  });

  it('names the tool that fails, not its agent', () => {
    expect(notes('T>A; T>M:G; M~D; A!H', { D: '{{A.email}}' })[0]).toContain('and "Log" would then fail too');
  });

  it('begins with the error output after which a step fails, as a screen may show only the first', () => {
    const said = notes('T>A; T>B; A!H; B!P; B>D; P>D', { D: '{{B.email}}' });
    expect(said.map((note) => [note[0], note.includes('would then fail too')])).toEqual([
      ['B', true],
      ['A', false],
    ]);
  });

  it('says of a loop that it goes on, with what comes after it', () => {
    expect(notes('T>L:L; L*A; L>1>C; A!H')).toEqual([
      'A: In a coming version loop "Each order" goes on with the next round after "Get price" fails, where today the run ends. There is nothing to repair.',
    ]);
  });

  it('gives each of two error outputs its own', () => {
    expect(notes('T>A; T>P:E; P>B; A!H; B!H')).toEqual([
      'A: In a coming version "Approve" and "Get stock" also run when "Get price" fails. To prevent that, lead a wire from "Get price" to "Approve". 1 more thing changes after "Get price".',
      'B: In a coming version "Get price" also runs when "Get stock" fails. To prevent that, lead a wire from "Get stock" to "Get price".',
    ]);
  });

  it('asks for both where a step runs after the handler and beside the failed one', () => {
    expect(notes('T>B; B>A; B>D; A!H; H>D')[0]).toContain(
      'To prevent that, lead a wire from "Get price" to "Log" and remove the wire from "Alert" to "Log".',
    );
  });

  it('says when a failure is no longer handled, and how it stays so', () => {
    expect(notes('T>A; A>C; A!B; B>C; C!H')).toEqual([
      'A: In a coming version "Alert" no longer runs when "Get price" fails. To keep it, lead a wire from the error output of "Get price" to "Alert". 1 more thing changes after "Get price".',
    ]);
    expect(notes('T>B; B>A; C!L:L; L*G:G; G~A; G~H; A!H')[0]).toBe(
      'A: In a coming version "Alert" no longer runs when "Get price" fails, and the run ends as failed. To keep it, give the agent its own copy of "Get price" and "Alert".',
    );
  });
});

describe('the advice of a note', () => {
  type Change = Pick<FailureChange, 'starts' | 'wires'>;

  /** `drawing` once a person has done what its note says. */
  function changed(drawing: Drawing, failing: string, { starts, wires }: Change): Drawing {
    const removed = new Set(wires.map(({ from, to }) => `${from}>${to}`));
    const kept = drawing.wires.filter(
      ({ from, to, output }) =>
        output === 'tool' || (from === failing && output === 'normal') || !removed.has(`${from}>${to}`),
    );
    const led = starts.map((to) => ({ from: failing, to, output: 'normal' as const, port: 0 }));
    return { ...drawing, wires: [...kept, ...led] };
  }

  function after(drawing: Drawing, failing: string): FailureChange | string | undefined {
    const report = failureChanges(documentIn(drawing), ENOUGH);
    if (!report || report.refused !== null) return `refused: ${report?.refused}`;
    return report.changes.find((one) => one.failing === failing);
  }

  const beforeLoops = ({ run }: FailureChange): string[] =>
    run.flatMap(({ step, by }) => (by === 'loop' ? [] : [step]));

  it('leaves nothing that runs then and not today, save past the loop the step is in; for one step, not that one', () => {
    const wrong: string[] = [];
    const taken = { starts: 0, wires: 0, one: 0 };
    const tell = (seed: number, change: FailureChange, steps: string[], what: Change, drawing: Drawing) => {
      const then = after(changed(drawing, change.failing, what), change.failing);
      const still = typeof then === 'object' ? beforeLoops(then).filter((id) => steps.includes(id)) : then;
      if (still && still.length > 0)
        wrong.push(
          `seed ${seed}, ${change.failing} (${steps.join(' ')}): ${String(still)}: ${sketch(drawing)}`,
        );
    };
    for (let seed = 0; seed < 6_000; seed++) {
      const drawing = soundDrawingFor(seed);
      for (const change of failureChanges(documentIn(drawing), ENOUGH)?.changes ?? []) {
        const steps = beforeLoops(change);
        if (change.starts.length + change.wires.length > 0) tell(seed, change, steps, change, drawing);
        if (change.starts.length > 0) taken.starts += 1;
        if (change.wires.length > 0) taken.wires += 1;
        const one = steps[seed % steps.length];
        const forOne = one && change.keepOut([one]);
        if (!forOne) continue;
        tell(seed, change, [one], forOne, drawing);
        if (forOne.starts.length + forOne.wires.length < change.starts.length + change.wires.length)
          taken.one += 1;
      }
    }
    expect(wrong.sort((a, b) => a.length - b.length).slice(0, 5)).toEqual([]);
    expect(Math.min(...Object.values(taken))).toBeGreaterThan(100);
  }, 180_000);

  it.each([
    [
      'a step after its handler had handled it',
      'T>A; A>C; A!B; B>C; C!H',
      'lead a wire from the error output of "Get price" to "Alert"',
      'T>A; A>C; A!B; B>C; C!H; A!H',
    ],
    [
      'it is in a loop the step is not in',
      'T>A; A!L:L; L*H; A>B; B!H',
      'give "Get stock" its own copy of "Alert"',
      'T>A; A!L:L; L*H; A>B; B!h',
    ],
    [
      'the step is in a loop it is not in',
      'T>C; C!D; D>H; T>B; B>L:L; L*A; B!H; A!H',
      'give "Get price" its own copy of "Alert"',
      'T>C; C!D; D>H; T>B; B>L:L; L*A; B!H; A!h',
    ],
    [
      'the step is a tool as well',
      'T>B; B>A; C!L:L; L*G:G; G~A; A!H',
      'give the agent its own copy of "Get price"',
      'T>B; B>A; C!L:L; L*G:G; G~a; A!H',
    ],
  ])('keeps a handler that would be lost where %s', (_where, shape, advice, done) => {
    expect(notes(shape).filter((note) => note.includes('no longer runs'))).toEqual([
      expect.stringContaining(` To keep it, ${advice}.`),
    ]);
    expect(notes(done).join()).not.toContain('no longer');
  });

  it('is three sentences at most, short enough to follow', () => {
    const long: string[] = [];
    let most = 0;
    for (let seed = 0; seed < 6_000; seed++)
      for (const { message } of failureNotes(documentIn(soundDrawingFor(seed)))) {
        const words = message.split(' ').length;
        most = Math.max(most, words);
        if (message.split(/\. (?=[A-Z0-9])/).length > 3 || words > 55) long.push(`${words}: ${message}`);
      }
    expect(long.slice(0, 5)).toEqual([]);
    expect(most).toBeGreaterThan(30);
  }, 120_000);
});

describe('the report over live versions', () => {
  const report = (...shapes: Array<[shape: string, reads?: Reads]>): string[] =>
    failureReport(
      shapes.map(([shape, reads], i) =>
        failureLines(`Workflow ${i + 1}`, { ...documentIn(drawn(shape), reads) }),
      ),
    );

  it('says plainly that nothing changes', () => {
    expect(report()).toEqual(['Nothing changes for your workflows.']);
    expect(report(['T>A; A>C'], ['T>A; A>C; A!H'])).toEqual(['Nothing changes for your workflows.']);
  });

  it('says what is the same for all once, with the workflows below it, those that fail first', () => {
    expect(
      report(
        ['T>A; T>C; C>D; A!H'],
        ['T>A; A>C; A!H'],
        ['T>B; T>C; B!H'],
        ['T>A; A>D; A!H; H>D', { D: '{{A.email}}' }],
        ['T>L:L; L*A; L>1>C; A!H'],
        ['T>A; T>P:E; P>B; A!H; B!H'],
        ['T>A; A>L:L; L*C; A!C'],
        ['T>A; A>L:L; L*G:G; G~C; A!C'],
        ['T>B; B>A; C!L:L; L*G:G; G~A; G~H; A!H'],
        ['C>H; L:L*H; A>C; A!L'],
        ['T>A; A>A; A!H'],
        ['T>A; A>G:G; G~A; G~D; G!H'],
      ),
    ).toEqual([
      'In a coming version, a run goes on after the error output of a step has handled its failure. Today the run stops there.',
      'So a run that ends as completed today can then end as failed. Nothing changes until that version, and nothing for a workflow that is not listed here.',
      '',
      'Change these first. A step reads what the failed step never gave, so it fails too:',
      '  Workflow 4: "Log" reads "email" from "Get price", which failed. Write {{A.email ?? ...}} to say what to use then.',
      '',
      'These steps then run as well, where today the failure can cut them off. To keep them from running, lead a wire from the failed step to each one in brackets:',
      '  Workflow 1: after "Get price" fails, "Update sheet" and "Log" ("Update sheet")',
      '  Workflow 3: after "Get stock" fails, "Update sheet" ("Update sheet")',
      '  Workflow 6: after "Get price" fails, "Approve" and "Get stock" ("Approve")',
      '  Workflow 6: after "Get stock" fails, "Get price" ("Get price")',
      '  Workflow 9: after "Update sheet" fails, "Get stock" and "Get price" ("Get stock")',
      '',
      'These wires are ignored today and are followed then, on to the steps after them. Remove one you do not want:',
      '  Workflow 4: "Alert" to "Log"',
      '',
      'These loops then go on with their next round, and the steps named with them run too:',
      '  Workflow 5: after "Get price" fails, "Each order", then "Update sheet"',
      '',
      'These steps then also wait for a step that comes after a long wait:',
      '  Workflow 6: "Alert" waits for "Get stock", which comes after "Approve"',
      '',
      'These steps handle a failure today and then no longer do:',
      '  Workflow 9: "Alert" no longer runs when "Get price" fails, and the run ends as failed. The wire from "Get price" to "Alert" has an agent\'s tool at one end, and a tool is no step of the flow. Remove the wire.',
      '',
      'These wires are ignored today and then as well:',
      '  Workflow 7: "Update sheet" is inside loop "Each order", so only steps in that loop can lead to it.',
      '  Workflow 8: The wire from "Get price" to "Update sheet" has an agent\'s tool at one end, and a tool is no step of the flow. Remove the wire.',
      '',
      'These go on running as they do today, because of how they are drawn:',
      '  Workflow 10: Loop body must lead to dedicated steps, not one already in the main flow ("Alert")',
      '  Workflow 12: Agent tool "Get price" must be a dedicated node, not one already in the main flow or another branch',
      '',
      'These could not be judged:',
      '  Workflow 11: no run of it can start today, as it does not compile',
    ]);
  });

  it('says of a document that is no drawing that it could not be judged', () => {
    expect(failureReport([failureLines('Old one', { steps: [] })]).slice(-2)).toEqual([
      'These could not be judged:',
      '  Old one: no run of it can start today, as it does not compile',
    ]);
  });
});
