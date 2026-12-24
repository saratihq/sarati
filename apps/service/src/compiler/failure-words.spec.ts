import type { WorkflowIR } from '../ir/models';
import { drawn, sketch, soundDrawingFor } from '../runtime/failure-output.drawings.testkit';
import { documentOf, settingFor, type Setting } from '../runtime/failure-output.engine.testkit';
import type { Drawing } from '../runtime/failure-output.oracle.testkit';
import { failureChanges, type FailureChange } from './failure-changes';
import { type FailureLines, failureLines, failureReport, PATHS_SINCE } from './failure-words';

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

describe('what the report says to change', () => {
  type Change = Pick<FailureChange, 'starts' | 'wires'>;

  /** `drawing` once a person has done what the report says. */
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

  it('leaves nothing that runs now and did not before, save past the loop the step is in', () => {
    const wrong: string[] = [];
    const taken = { starts: 0, wires: 0 };
    const tell = (seed: number, change: FailureChange, steps: string[], drawing: Drawing) => {
      const now = after(changed(drawing, change.failing, change), change.failing);
      const still = typeof now === 'object' ? beforeLoops(now).filter((id) => steps.includes(id)) : now;
      if (still && still.length > 0)
        wrong.push(
          `seed ${seed}, ${change.failing} (${steps.join(' ')}): ${String(still)}: ${sketch(drawing)}`,
        );
    };
    for (let seed = 0; seed < 6_000; seed++) {
      const drawing = soundDrawingFor(seed);
      for (const change of failureChanges(documentIn(drawing), ENOUGH)?.changes ?? []) {
        const steps = beforeLoops(change);
        if (change.starts.length + change.wires.length > 0) tell(seed, change, steps, drawing);
        if (change.starts.length > 0) taken.starts += 1;
        if (change.wires.length > 0) taken.wires += 1;
      }
    }
    expect(wrong.sort((a, b) => a.length - b.length).slice(0, 5)).toEqual([]);
    expect(Math.min(...Object.values(taken))).toBeGreaterThan(100);
  }, 180_000);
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

  it('names no step for a value a variable stands in for, and shows one it can’t read as it was written', () => {
    const reading = (text: string) => report(['T>A; A>D; A!H; H>D', { D: text }]).join('\n');
    expect(reading('{{A.email ?? $vars.city}}')).not.toContain('which failed');
    expect(reading('{{A.email ?? vars$.city}}')).toContain(
      '"Log" reads "email ?? vars$.city" from "Get price", which failed. After ?? comes another reference',
    );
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
      `Since ${PATHS_SINCE}, a run goes on after the error output of a step has handled its failure. Before, the run stopped there.`,
      'So a run that ended as completed before can now end as failed. Nothing changes for a workflow that is not listed here.',
      '',
      'Change these first. A step reads what the failed step never gave, so it fails too:',
      '  Workflow 4: "Log" reads "email" from "Get price", which failed. Write {{A.email ?? ...}} to say what to use then.',
      '',
      'These steps now run as well, where before the failure could cut them off. To keep them from running, lead a wire from the failed step to each one in brackets:',
      '  Workflow 1: after "Get price" fails, "Update sheet" and "Log" ("Update sheet")',
      '  Workflow 3: after "Get stock" fails, "Update sheet" ("Update sheet")',
      '  Workflow 6: after "Get price" fails, "Approve" and "Get stock" ("Approve")',
      '  Workflow 6: after "Get stock" fails, "Get price" ("Get price")',
      '  Workflow 9: after "Update sheet" fails, "Get stock" and "Get price" ("Get stock")',
      '',
      'These wires were ignored before and are followed now, on to the steps after them. Remove one you do not want:',
      '  Workflow 4: "Alert" to "Log"',
      '',
      'These loops now go on with their next round, and the steps named with them run too:',
      '  Workflow 5: after "Get price" fails, "Each order", then "Update sheet"',
      '',
      'These steps now also wait for a step that comes after a long wait. To run one without that wait, lead the wire to a copy of it:',
      '  Workflow 6: "Alert" waits for "Get stock", which comes after "Approve"',
      '',
      'These steps handled a failure before and no longer do:',
      '  Workflow 9: "Alert" no longer runs when "Get price" fails, and the run ends as failed. The wire from "Get price" to "Alert" has an agent\'s tool at one end, and a tool is no step of the flow. Remove the wire.',
      '',
      'These wires were ignored before and still are:',
      '  Workflow 7: "Update sheet" is inside loop "Each order", so only steps in that loop can lead to it. Give the error output of "Get price" a step of its own.',
      '  Workflow 8: The wire from "Get price" to "Update sheet" has an agent\'s tool at one end, and a tool is no step of the flow. Remove the wire.',
      '',
      'These go on running as they did before, because of how they are drawn:',
      '  Workflow 10: Loop body must lead to dedicated steps, not one already in the main flow ("Alert")',
      '  Workflow 12: "Get price" can\'t be an agent\'s tool: it is a step of the flow too. Give the agent its own copy.',
      '',
      'These could not be judged:',
      '  Workflow 11: no run of it can start',
    ]);
  });

  it('says which steps an error output makes wait though nothing fails, and names a wire on from a shared handler once', () => {
    const [waits, wires] = [
      'These steps now also wait for a step that comes after a long wait. To run one without that wait, lead the wire to a copy of it:',
      'These wires were ignored before and are followed now, on to the steps after them. Remove one you do not want:',
    ];
    const under = (heading: string, lines: string[]): string[] => {
      const rest = lines.includes(heading) ? lines.slice(lines.indexOf(heading) + 1) : [];
      return rest.slice(0, [...rest, ''].indexOf(''));
    };
    const late = report(['T>A; A>D; T>P:E; P>C; C!H; H>D']);
    expect(under(waits, late)).toEqual([
      '  Workflow 1: "Log" waits for "Alert", which comes after "Approve", also when nothing fails',
    ]);
    expect(under(wires, late)).toEqual(['  Workflow 1: "Alert" to "Log"']);
    expect(under(waits, report(['T>P:E; P>A; A>D; P>C; C!H; H>D'], ['T>A; A>D; T>C; C!P:E; P>D']))).toEqual(
      [],
    );
    // An If between them: no run comes to both the wait and the step.
    expect(under(waits, report(['T>I:I; I>D; I>1>P:E; P>C; C!H; H>D']))).toEqual([]);
    const shared = report(['T>A; T>B; T>C; C>D; A!H; B!H; H>D']);
    expect(under(wires, shared)).toEqual(['  Workflow 1: "Alert" to "Log"']);
  });

  it('names one whose every run failed at its start before and that runs now, and nothing else of it', () => {
    /** `sharing` steps whose error outputs lead into one row of 40 steps, which came to a copy for each of them. */
    const sharing = (count: number, trigger: Record<string, unknown> = {}): FailureLines => {
      const from = Array.from({ length: count }, (_, i) => `a${i}`);
      const row = Array.from({ length: 40 }, (_, i) => `b${i}`);
      const led = [...from.map((id) => `T>${id}`), ...from.map((id) => `${id}!b0`)];
      const drawing = drawn([...led, ...row.slice(1).map((id, i) => `${row[i]}>${id}`)].join('; '));
      const { nodes, ...ir } = documentIn(drawing, { a1: '{{a0.email}}' });
      return failureLines(`${count} steps`, {
        ...ir,
        nodes: nodes.map((node) => (node.id === 'T' ? { ...node, ...trigger } : node)),
      });
    };
    const called = {
      node_type: 'orchestr:tool_trigger',
      parameters: { tool_name: 'called', description: 'Called by others', inputs: [] },
    };
    const heading =
      'Every run of these failed at its start before, and now they run. To keep one from running, remove its version from the environment:';
    const reads = failureLines('Reads', documentIn(drawn('T>A; A>B; A!B'), { B: '{{A.email}}' }) as never);
    expect(failureReport([sharing(300), reads]).slice(3)).toEqual([
      heading,
      '  300 steps: it was too large to run',
      '  Reads: an error output led to a step it could not lead to',
    ]);
    // Fewer fit, and so do as many where other workflows call it.
    for (const ran of [sharing(200), sharing(300, called)]) {
      expect(failureReport([ran]).join('\n')).not.toContain(heading);
    }
  });

  it('says of a document that is no drawing that it could not be judged', () => {
    expect(failureReport([failureLines('Old one', { steps: [] })]).slice(-2)).toEqual([
      'These could not be judged:',
      '  Old one: no run of it can start',
    ]);
  });
});
