import { compileWorkflowIrDag } from '../compiler/compile-ir-dag';
import { dataFile } from '../generation/data-dir';
import type { WorkflowIR } from '../ir/models';
import type { ComposioProvider } from '../connections/composio.provider';
import { ComposioExecutionProvider } from '../connections/composio-execution.provider';
import { alignComposioOutput } from '../providers/composio-output-shape';
import { withheldManagedStep } from '../providers/dry-run-marker';
import type {
  ManagedIntegrationProvider,
  RunActionInput,
  RunActionResult,
} from '../providers/managed-integration-provider';
import { SdkActionsProvider } from '../providers/sdk-actions.provider';
import { composioToolFor } from '../providers/sdk-actions.registry';
import { DagInterpreter } from '../runtime/dag-interpreter';
import { defaultCodeRunner } from '../runtime/code-runner';
import { readTemplates } from './template-files';

const HEADINGS = ['Company', 'Website', 'Notes', 'Fit', 'Why'];
const CUSTOMER = 'Bakeries with more than one shop.';
const WHY = 'They re-key orders by hand.';
const answer = (text: string) => ({ status: 200, body: { content: [{ type: 'text', text }] } });
const GOOD = answer(JSON.stringify({ fit: 'high', why: WHY }));
// Claude answers so when it declines.
const DECLINED = { status: 200, body: { content: [], stop_reason: 'refusal' } };
const refused = (status: number, message?: string) => ({
  status,
  body: { type: 'error', error: { type: 'some_error', message } },
});
// How it goes on once no lead is open.
const LATER = 'New leads later? Save this, and press Run when you have some.';
const NO_CREDIT = 'Your credit balance is too low to access the Anthropic API.';

const template = readTemplates(dataFile(__dirname, 'templates')).templates.find(
  ({ slug }) => slug === 'lead-list',
)!;

interface Asked {
  system: string;
  messages: [{ content: string }];
}
interface Run {
  /** What Claude answers its so-manieth question. */
  claude?: (asked: number) => { status: number; body: unknown };
  customer?: string;
  /** Changes the sheet once Claude was asked so many times. */
  meanwhile?: { after: number; change: (cells: string[][]) => void };
  /** Why Google refuses its so-manieth writing, null when no answer comes back; undefined lets it through. */
  google?: (written: number) => string | null | undefined;
  /** The last column of the tab. */
  lastColumn?: string;
  dryRun?: boolean;
  /** Reading the list doesn't say which sheet it is. */
  nameless?: boolean;
}
/** How the person connected Google, which decides who runs the two Sheets steps. */
type Account = 'own sign-in' | 'one-click';

const SHEET = 'sheet-1';
const VALUES = `https://sheets.googleapis.com/v4/spreadsheets/${SHEET}/values/`;
const RUN = 'press Run in the editor.';
const REPEATS = " On the run's page, “Run again” only repeats this stop.";
/** Where a column stands: A is 0, Z is 25, AA is 26. */
const indexOf = (letters: string): number =>
  [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1;
const lettersOf = (index: number): string =>
  (index > 25 ? lettersOf(Math.floor(index / 26) - 1) : '') + String.fromCharCode(65 + (index % 26));

/** One run on a Google Sheet of one tab, with the real steps of either route in front of APIs that answer as `run` says. */
async function runWith(account: Account, sheet: string[][], run: Run = {}) {
  const { claude = () => GOOD, customer = CUSTOMER, meanwhile, google, lastColumn = 'Z' } = run;
  const cells = sheet.map((row) => [...row]);
  const asked: Asked[] = [];
  const written: string[] = [];
  let reads = 0;
  const read = (range: string) => {
    expect(['A:ZZ', `'New leads'!A1:${lastColumn}1000`]).toContain(range);
    reads += 1;
    const values = cells.map((row) => row.slice(0, row.findLastIndex((cell) => cell) + 1));
    const body = { range: `'New leads'!A1:${lastColumn}1000`, majorDimension: 'ROWS' };
    return values.some((row) => row.length > 0) ? { ...body, values } : body;
  };
  /** Why it was refused, null when no answer comes back, or nothing once it is in the sheet. */
  const write = (range: string, values: string[][], option: unknown): string | null | undefined => {
    expect(option).toBe('USER_ENTERED');
    written.push(range);
    const refusal = google?.(written.length);
    if (refusal !== undefined) return refusal;
    const [, column, first, last] = /^'New leads'!([A-Z]+)(\d+):[A-Z]+(\d+)$/.exec(range)!;
    expect(values).toHaveLength(Number(last) - Number(first) + 1);
    values.forEach((row, i) => {
      const line = (cells[Number(first) - 1 + i] ??= []);
      row.forEach((value, j) => (line[indexOf(column!) + j] = asGoogleReads(value)));
    });
  };
  const atGoogle = (url: URL, init: RequestInit): { status: number; body: unknown } => {
    const range = decodeURIComponent(url.pathname.split('/').pop()!);
    if (init.method === 'GET') return { status: 200, body: read(range) };
    const { values } = JSON.parse(init.body as string) as { values: string[][] };
    const refusal = write(range, values, url.searchParams.get('valueInputOption'));
    if (refusal === null) return { status: 503, body: { error: { message: 'Try again later.' } } };
    if (refusal) return { status: 403, body: { error: { message: refusal } } };
    return { status: 200, body: { spreadsheetId: SHEET, updatedRange: range } };
  };
  const atComposio = (tool: string, args: Record<string, unknown>) => {
    expect(args.spreadsheet_id).toBe(SHEET);
    if (tool === 'GOOGLESHEETS_BATCH_GET') {
      const [range] = args.ranges as [string];
      return { successful: true, data: { spreadsheetId: SHEET, valueRanges: [read(range)] } };
    }
    expect(tool).toBe('GOOGLESHEETS_BATCH_UPDATE');
    const [, column, first] = /^([A-Z]+)(\d+)$/.exec(args.first_cell_location as string)!;
    const values = args.values as string[][];
    const end = `${lettersOf(indexOf(column!) + 1)}${Number(first) + values.length - 1}`;
    const range = `'${args.sheet_name as string}'!${column}${first}:${end}`;
    const error = write(range, values, args.valueInputOption);
    if (error === null) throw new Error('Composio returned 504');
    return { successful: !error, data: {}, ...(error ? { error } : {}) };
  };
  const steps = new SdkActionsProvider(undefined, (input, init) => {
    const url = new URL(input);
    const { status, body } = url.href.startsWith(VALUES)
      ? atGoogle(url, init!)
      : (asked.push(JSON.parse(init!.body as string) as Asked), claude(asked.length));
    if (meanwhile && asked.length === meanwhile.after && !url.href.startsWith(VALUES))
      meanwhile.change(cells);
    return Promise.resolve(Response.json(body, { status }));
  });
  const composio = new ComposioExecutionProvider({
    executeTool: async (_scope: unknown, tool: string, params: { arguments: Record<string, unknown> }) =>
      Promise.resolve().then(() => atComposio(tool, params.arguments)),
  } as unknown as ComposioProvider);
  // As the router does for a one-click account.
  const oneClick = async ({ actionId, props }: RunActionInput): Promise<RunActionResult> => {
    if (run.dryRun) return { output: withheldManagedStep() };
    const { output } = await composio.execute({
      scope: { kind: 'user', userId: 'u' },
      appSlug: 'sheets',
      actionName: actionId.slice('sheets.'.length),
      props,
      connectedAccountId: 'ca_1',
      userId: 'u',
      tool: composioToolFor(actionId),
    });
    return { output: alignComposioOutput(actionId, output, props) };
  };
  const provider: ManagedIntegrationProvider = {
    key: 'stand-in',
    runAction: async (input: RunActionInput): Promise<RunActionResult> => {
      if (run.nameless && input.actionId === 'sheets.read_range') return { output: read('A:ZZ') };
      if (account === 'one-click' && input.actionId.startsWith('sheets.')) return oneClick(input);
      return steps.runAction({
        ...input,
        auth: 'made-up',
        ...(run.dryRun ? { dryRun: { readsAccounts: true } } : {}),
      });
    },
    enableTrigger: () => Promise.resolve(),
    pollTrigger: () => Promise.resolve({ events: [], more: false }),
    disableTrigger: () => Promise.resolve(),
  };
  const workflow = structuredClone(template.workflow) as unknown as WorkflowIR;
  for (const node of workflow.nodes) {
    if (node.id === 'customer' && customer) node.parameters.text = customer;
    if (node.id === 'read_list') node.parameters.spreadsheetId = SHEET;
    // Trying again is the engine's; here nobody waits for a second one.
    delete node.parameters.retry;
  }
  const { outputs, failure } = await new DagInterpreter(provider)
    .run(compileWorkflowIrDag(workflow), { externalUserId: 'u' })
    .then(
      (result) => ({ outputs: result.outputs, failure: null }),
      (error: Error) => ({ outputs: null, failure: error.message }),
    );
  const tally = outputs?.tally as { result: string } | undefined;
  return { cells, asked, written, reads, failure, tally, said: tally?.result };
}

const askedAbout = ({ messages }: Asked): string => /Company: (.+)/.exec(messages[0].content)![1]!;

// What typing `value` into a cell leaves there: a leading ' keeps it as text and isn't shown.
function asGoogleReads(value: string): string {
  if (value.startsWith("'")) return value.slice(1);
  return /^[=+@-]/.test(value) ? `computed ${value}` : value;
}

describe.each(['own sign-in', 'one-click'] as const)('the template "See which leads fit", %s', (account) => {
  const runOn = (sheet: string[][], run?: Run) => runWith(account, sheet, run);

  beforeAll(
    () => defaultCodeRunner().run({ code: 'return 1;', input: { steps: {}, trigger: undefined } }),
    60_000,
  );

  it('answers only leads without an answer, tells Claude the customer and everything the row says, and leaves every other cell alone', async () => {
    const sheet = [
      HEADINGS,
      ['Northwind', 'northwind.example', 're-keys orders'],
      [],
      ['Fern', '', '40 staff', 'high', 'Asked them'],
      ['Kettle', 'kettle.example'],
      ['Oak', '', '', '', 'Judged by hand'],
      ['Pine'],
      ['Birch'],
    ];
    const { cells, asked, written, failure, tally, said } = await runOn(sheet);
    expect(failure).toBeNull();
    expect(written).toEqual(["'New leads'!D2:E2", "'New leads'!D5:E5", "'New leads'!D7:E8"]);
    expect(cells).toEqual([
      HEADINGS,
      ['Northwind', 'northwind.example', 're-keys orders', 'high', WHY],
      [],
      sheet[3],
      ['Kettle', 'kettle.example', undefined, 'high', WHY],
      sheet[5],
      ['Pine', undefined, undefined, 'high', WHY],
      ['Birch', undefined, undefined, 'high', WHY],
    ]);
    expect(asked).toHaveLength(4);
    expect(asked[0]!.system).toContain(CUSTOMER);
    expect(asked[0]!.messages[0].content).toContain(
      'Company: Northwind\nWebsite: northwind.example\nNotes: re-keys orders\n',
    );
    expect(tally).toMatchObject({ written: 4, left: 0 });
    expect(said).toBe(`4 leads judged. The answers are in your sheet. ${LATER}`);
  });

  it.each([
    ['every lead has its answer', [HEADINGS, ['Fern', '', '', 'high', 'Asked them']], 'No new leads.'],
    ['there are no leads', [['Company', 'Website']], 'There are no leads in your list yet.'],
    ['the tab is empty', [], 'There are no leads in your list yet.'],
  ])('asks nothing and writes nothing when %s, and says so', async (_what, sheet, words) => {
    const { asked, written, reads, failure, said } = await runOn(sheet);
    expect({ asked, written, reads, failure }).toEqual({ asked: [], written: [], reads: 1, failure: null });
    expect(said).toContain(words);
  });

  it("asks nothing when it couldn't write the answers, for want of the sheet they belong in", async () => {
    const { asked, written, failure } = await runOn([HEADINGS, ['Northwind']], { nameless: true });
    expect(failure).toContain("It isn't clear which sheet the answers belong in, so Claude wasn't asked.");
    expect({ asked, written }).toEqual({ asked: [], written: [] });
  });

  it('takes fifty leads a run, says how many are left, and takes those the next time', async () => {
    const first = await runOn([HEADINGS, ...Array.from({ length: 60 }, (_, i) => [`Lead ${i + 1}`])]);
    expect(first.asked).toHaveLength(50);
    expect(first.written).toEqual(["'New leads'!D2:E51"]);
    expect(first.reads).toBe(2);
    expect(first.said).toBe(
      '50 leads judged. The answers are in your sheet. 10 are still open. Press Run once more.',
    );
    const second = await runOn(first.cells);
    expect(second.written).toEqual(["'New leads'!D52:E61"]);
    expect(second.tally).toMatchObject({ written: 10, left: 0 });
  });

  it('says how many are left of a long list, and that the next run takes fifty of them', async () => {
    const { said } = await runOn([HEADINGS, ...Array.from({ length: 2000 }, (_, i) => [`Lead ${i + 1}`])]);
    expect(said).toBe(
      '50 leads judged. The answers are in your sheet. 1,950 are still open. Press Run for the next fifty.',
    );
  });

  describe('Fit and Why', () => {
    it('are added beside the list where neither is there, and the next run finds them', async () => {
      const sheet = [['Company', 'Website'], ['Northwind', '', 'by hand'], ['Kettle']];
      const first = await runOn(sheet, { claude: (asked) => (asked === 2 ? refused(400) : GOOD) });
      expect(first.failure).toBeNull();
      expect(first.asked[0]!.messages[0].content).toContain('Company: Northwind\nColumn C: by hand\n');
      expect(first.written).toEqual(["'New leads'!D1:E2"]);
      expect(first.cells).toEqual([
        ['Company', 'Website', undefined, 'Fit', 'Why'],
        ['Northwind', '', 'by hand', 'high', WHY],
        ['Kettle'],
      ]);
      const second = await runOn(first.cells);
      expect(second.asked.map(askedAbout)).toEqual(['Kettle']);
      expect(second.written).toEqual(["'New leads'!D3:E3"]);
    });

    it('stay out of the sheet when no answer goes in', async () => {
      const { cells, written } = await runOn([['Company'], ['A']], { claude: () => refused(400) });
      expect({ cells, written }).toEqual({ cells: [['Company'], ['A']], written: [] });
    });

    it.each([
      ['only one of them is there', [['Company', 'Fit'], ['Northwind']], 'Z', 'have to stand side by side'],
      ['they stand apart', [['Company', 'Fit', 'Notes', 'Why'], ['Northwind']], 'Z', 'side by side'],
      ['the tab has no free column', [['Company', 'Website'], ['Northwind']], 'B', 'no room for Fit and Why'],
      ['it has only one', [['Company', 'Website'], ['Northwind']], 'C', 'no room for Fit and Why'],
      [
        'it is wider than what is read',
        [Array.from({ length: 701 }, (_, i) => `Heading ${i}`), ['Northwind']],
        'ZZ',
        'If “Read the list” reads only up to ZZ, have it read two more.',
      ],
    ])('are asked for before Claude is when %s', async (_what, sheet, lastColumn, words) => {
      const { asked, written, failure } = await runOn(sheet, { lastColumn });
      expect(failure).toContain(words);
      expect(failure).toContain(REPEATS);
      expect({ asked, written }).toEqual({ asked: [], written: [] });
    });

    it('are added to a list of forty columns, of which Claude is sent the first 26', async () => {
      const wide = [
        Array.from({ length: 40 }, (_, i) => `Heading ${i + 1}`),
        Array.from({ length: 40 }, (_, i) => `cell ${i + 1}`),
      ];
      const { asked, cells, written, failure } = await runOn(wide, { lastColumn: 'AR' });
      expect(failure).toBeNull();
      expect(asked[0]!.messages[0].content).toContain('Heading 26: cell 26\n');
      expect(asked[0]!.messages[0].content).not.toContain('cell 27');
      expect(written).toEqual(["'New leads'!AO1:AP2"]);
      expect(cells[1]!.slice(39)).toEqual(['cell 40', 'high', WHY]);
    });
  });

  describe('a list with answers here and there', () => {
    // Every second lead has its answer, so each open one is a write of its own.
    const gaps = [
      HEADINGS,
      ...Array.from({ length: 16 }, (_, i) => [`Lead ${i + 1}`, '', '', i % 2 ? 'low' : '']),
    ];

    it('is written to in at most five places a run, and Claude is asked only about those', async () => {
      const first = await runOn(gaps);
      expect(first.asked.map(askedAbout)).toEqual(['Lead 1', 'Lead 3', 'Lead 5', 'Lead 7', 'Lead 9']);
      expect(first.written).toHaveLength(5);
      expect(first.said).toBe(
        '5 leads judged. The answers are in your sheet. 3 are still open. Press Run once more.',
      );
      const second = await runOn(first.cells);
      expect(second.asked.map(askedAbout)).toEqual(['Lead 11', 'Lead 13', 'Lead 15']);
      expect(second.tally).toMatchObject({ written: 3, left: 0 });
    });

    it('promises fifty for the next run only where the next run takes fifty', async () => {
      const list = [
        HEADINGS,
        ...Array.from({ length: 170 }, (_, i) => [`Lead ${i + 1}`, '', '', i > 50 && i % 2 ? 'low' : '']),
      ];
      const { said } = await runOn(list);
      expect(said).toBe(
        '50 leads judged. The answers are in your sheet. 60 are still open. Press Run once more.',
      );
    });

    it('counts the two new headings as one of the five', async () => {
      const list = [['Company'], ...Array.from({ length: 12 }, (_, i) => (i % 2 ? [`Lead ${i}`] : []))];
      const { asked, written, tally } = await runOn(list);
      expect(asked).toHaveLength(4);
      expect(written).toHaveLength(5);
      expect(tally).toMatchObject({ written: 4, left: 2 });
    });

    it('is written to in no more than five places when it was sorted meanwhile, and the rest counts as open', async () => {
      const list = [HEADINGS, ...Array.from({ length: 14 }, (_, i) => [`Lead ${i + 1}`])];
      const { written, tally } = await runOn(list, {
        meanwhile: {
          after: 14,
          change: (cells) => cells.forEach((row, i) => void (i % 2 && (row[3] = 'low'))),
        },
      });
      expect(written).toHaveLength(5);
      expect(tally).toMatchObject({ written: 5, left: 2, changed: 7, unanswered: 0 });
    });
  });

  describe('when the sheet changes while Claude is asked', () => {
    const sheet = [HEADINGS, ['Alder', 'a.example'], ['Birch', 'b.example'], ['Cedar', 'c.example']];
    const byLead = (asked: number) => answer(JSON.stringify({ fit: 'high', why: `Reason ${asked}` }));
    const changed = (change: (cells: string[][]) => void) =>
      runOn(sheet, { claude: byLead, meanwhile: { after: 2, change } });

    it('each answer goes to its lead after somebody sorted the list', async () => {
      const { cells, said } = await changed((cells) => void cells.splice(1, 3, ...cells.slice(1).reverse()));
      expect(cells).toEqual([
        HEADINGS,
        ['Cedar', 'c.example', undefined, 'high', 'Reason 3'],
        ['Birch', 'b.example', undefined, 'high', 'Reason 2'],
        ['Alder', 'a.example', undefined, 'high', 'Reason 1'],
      ]);
      expect(said).toBe(`Three leads judged. The answers are in your sheet. ${LATER}`);
    });

    it('it goes under Fit and Why after a column was added or moved', async () => {
      const added = await changed((cells) =>
        cells.forEach((row, i) => row.splice(0, 0, i === 0 ? 'Owner' : '')),
      );
      expect(added.written).toEqual(["'New leads'!E2:F4"]);
      expect(added.cells[1]).toEqual(['', 'Alder', 'a.example', undefined, 'high', 'Reason 1']);
      const moved = await changed((cells) => cells.forEach((row) => row.splice(0, 2, row[1]!, row[0]!)));
      expect(moved.cells[3]).toEqual(['c.example', 'Cedar', undefined, 'high', 'Reason 3']);
    });

    it('it follows its lead after a row was deleted, and the deleted one is counted', async () => {
      const { cells, tally, said } = await changed((cells) => void cells.splice(1, 1));
      expect(cells).toEqual([
        HEADINGS,
        ['Birch', 'b.example', undefined, 'high', 'Reason 2'],
        ['Cedar', 'c.example', undefined, 'high', 'Reason 3'],
      ]);
      expect(tally).toMatchObject({ written: 2, changed: 1, left: 0 });
      expect(said).toBe(
        `Two leads judged. The answers are in your sheet. One lead changed meanwhile and was left alone. ${LATER}`,
      );
    });

    it('an answer given by hand stays, and a lead whose row says something else now is asked about the next time', async () => {
      const { cells, tally, said } = await changed((cells) => {
        cells[1]![3] = 'low';
        cells[2]![1] = 'birch.example';
      });
      expect(cells[1]).toEqual(['Alder', 'a.example', undefined, 'low']);
      expect(cells[2]).toEqual(['Birch', 'birch.example']);
      expect(cells[3]).toEqual(['Cedar', 'c.example', undefined, 'high', 'Reason 3']);
      expect(tally).toMatchObject({ written: 1, changed: 2, left: 1 });
      expect(said).toContain('One lead judged. The answer is in your sheet. Two leads changed');
      expect(said).toContain('1 is still open. Press Run once more.');
      const next = await runOn(cells);
      expect(next.asked.map(askedAbout)).toEqual(['Birch']);
    });

    it('nothing is written when the two headings were pulled apart', async () => {
      const { written, failure } = await changed((cells) => void (cells[0] = ['Company', 'Fit', 'x', 'Why']));
      expect(failure).toContain('have to stand side by side');
      expect(failure).toContain(RUN);
      expect(written).toEqual([]);
    });
  });

  it('says what helps when every lead changed meanwhile, as a clock in the list does', async () => {
    const { written, said } = await runOn([HEADINGS, ['A', '10:00'], ['B', '10:00']], {
      meanwhile: { after: 2, change: (cells) => cells.slice(1).forEach((row) => (row[1] = '10:01')) },
    });
    expect(written).toEqual([]);
    expect(said).toBe(
      'Two leads changed meanwhile and were left alone. If a column changes by itself, take it out of the list, then press Run once more.',
    );
  });

  it('asks once about leads that say the same, and gives each of them the answer', async () => {
    const { asked, cells, said } = await runOn([HEADINGS, ['Fern'], ['Oak'], ['Fern']]);
    expect(asked.map(askedAbout)).toEqual(['Fern', 'Oak']);
    expect(cells.slice(1).map((row) => row[3])).toEqual(['high', 'high', 'high']);
    expect(said).toContain('Three leads judged.');
  });

  it('takes the example with only a word of it changed as your own customer', async () => {
    const { nodes } = template.workflow as unknown as WorkflowIR;
    const example = nodes.find(({ id }) => id === 'customer')!.parameters.text as string;
    const sheet = [HEADINGS, ['A'], ['B'], ['C'], ['D']];
    const { asked, cells } = await runOn(sheet, { customer: example.replace('20 to 500', '5 to 50') });
    expect(asked).toHaveLength(4);
    expect(cells[1]![4]).toBe(WHY);
    expect((await runOn(sheet, { customer: `${example}\n` })).asked).toHaveLength(3);
  });

  it('tries three leads with the example customer it came with, says so beside each, and asks about them again with your own', async () => {
    const mark = 'With the example customer: ';
    const sheet = [HEADINGS, ['Fern', '', '', 'high', 'Asked them'], ['A'], ['B'], ['C'], ['D'], ['E']];
    const first = await runOn(sheet, { customer: '' });
    expect(first.asked).toHaveLength(3);
    expect(first.asked[0]!.system).toContain('Example: ');
    expect(first.cells[1]).toEqual(sheet[1]);
    expect(first.cells.slice(2).map((row) => row[4])).toEqual([
      mark + WHY,
      mark + WHY,
      mark + WHY,
      undefined,
      undefined,
    ]);
    expect(first.said).toBe(
      'Three leads tried with the example customer. The answers are in your sheet. With your own customer it judges these again, then the rest.',
    );

    const again = await runOn(first.cells, { customer: '' });
    expect(again.written).toEqual(first.written);

    const own = await runOn(first.cells);
    expect(own.asked).toHaveLength(5);
    expect(own.asked[0]!.system).toContain(CUSTOMER);
    expect(own.cells.slice(2).map((row) => row[4])).toEqual([WHY, WHY, WHY, WHY, WHY]);
    expect(own.tally).toMatchObject({ written: 5, left: 0 });
  });

  it('ends a dry run without an error, and says what it left out', async () => {
    const { asked, written, failure, said } = await runOn([HEADINGS, ['Northwind']], { dryRun: true });
    expect({ asked, written, failure }).toEqual({ asked: [], written: [], failure: null });
    const oneClick = account === 'one-click';
    expect(said).toContain(oneClick ? "doesn't read your sheet" : "doesn't ask Claude and writes nothing");
    expect(said).toContain('Press Run to try it.');
  });

  it('keeps the answers it has when Claude refuses others, leaves those empty, and asks only about them the next time', async () => {
    const first = await runOn([HEADINGS, ['A'], ['B'], ['C'], ['D']], {
      claude: (asked) => (asked === 2 || asked === 4 ? refused(400) : GOOD),
    });
    expect(first.failure).toBeNull();
    expect(first.asked).toHaveLength(4);
    expect(first.written).toEqual(["'New leads'!D2:E2", "'New leads'!D4:E4"]);
    expect(first.said).toBe(
      'Two leads judged. The answers are in your sheet. Two leads got no answer from Claude. 2 are still open. Press Run once more.',
    );
    const second = await runOn(first.cells);
    expect(second.asked.map(askedAbout)).toEqual(['B', 'D']);
    expect(second.tally).toMatchObject({ written: 2, left: 0 });
  });

  it.each([408, 429, 503, 529])(
    'asks once more, after the others, about a lead for which only %s came back',
    async (status) => {
      const once = await runOn([HEADINGS, ['A'], ['B'], ['C']], {
        claude: (asked) => (asked === 1 ? refused(status) : answer(`{"fit":"high","why":"Reason ${asked}"}`)),
      });
      expect(once.asked.map(askedAbout)).toEqual(['A', 'B', 'C', 'A']);
      expect(once.cells.slice(1).map((row) => row[4])).toEqual(['Reason 4', 'Reason 2', 'Reason 3']);
      expect(once.said).toContain('Three leads judged.');

      const never = await runOn([HEADINGS, ['A'], ['B']], {
        claude: (asked) => (asked === 2 ? GOOD : refused(status)),
      });
      expect(never.asked.map(askedAbout)).toEqual(['A', 'B', 'A']);
      expect(never.tally).toMatchObject({ written: 1, unanswered: 1, left: 1 });
    },
  );

  it('takes that Claude declined to judge a lead as its answer, and asks no more about it', async () => {
    const first = await runOn([HEADINGS, ['A'], ['B'], ['C'], ['D']], {
      claude: (asked) => (asked === 4 ? GOOD : DECLINED),
    });
    expect(first.asked.map(askedAbout)).toEqual(['A', 'B', 'C', 'D']);
    expect(first.written).toEqual(["'New leads'!D2:E5"]);
    const declined = ['check', 'Claude declined to judge this one.'];
    expect(first.cells.slice(1).map((row) => row.slice(3))).toEqual([
      declined,
      declined,
      declined,
      ['high', WHY],
    ]);
    expect(first.said).toBe(`4 leads judged. The answers are in your sheet. ${LATER}`);
    expect((await runOn(first.cells)).asked).toEqual([]);
    const { nodes } = template.workflow as unknown as WorkflowIR;
    // The step's own tries would repeat it.
    expect(nodes.find(({ id }) => id === 'ask')!.parameters).not.toHaveProperty('retry');
  });

  const NOTHING = `, then ${RUN}${REPEATS} Nothing was written.`;
  const POOR = `Your Claude account has no credit. Buy some at platform.claude.com/spending/billing${NOTHING}`;
  it.each([
    ['no credit left', 402, 'Payment required.', POOR],
    ['no credit left, as a bad request', 400, NO_CREDIT, POOR],
    [
      'a refused key',
      401,
      'invalid x-api-key',
      `Claude refused your key. Connect another in “Ask Claude”${NOTHING}`,
    ],
  ])('stops at the first lead and says it once, without the words of Claude: %s', async (...given) => {
    const [, status, theirs, words] = given;
    const run = await runOn([HEADINGS, ['A'], ['B']], { claude: () => refused(status, theirs) });
    expect({ failure: run.failure, asked: run.asked.length, written: run.written }).toEqual({
      failure: `The code stopped with an error: ${words}`,
      asked: 1,
      written: [],
    });
  });

  it.each([
    ['a spend limit', 400, 'You have reached your specified API usage limits.', 'a spend limit at Claude.'],
    ['a spend cap', 429, 'You have reached your API usage limits: …', 'a spend limit at Claude.'],
    ['a key without the model', 403, 'Not allowed.', 'Your key may not use the model'],
    ['an unknown model', 404, 'model: claude-x', 'does not know the model'],
  ])(
    'stops at the first lead and shows the reason Claude gives: %s',
    async (_what, status, theirs, words) => {
      const run = await runOn([HEADINGS, ['A'], ['B'], ['C']], { claude: () => refused(status, theirs) });
      expect(run.failure).toContain(words);
      expect(run.failure).toContain(`, then ${RUN}`);
      expect(run.failure).toContain(` Nothing was written. (HTTP ${status}: ${theirs})`);
      expect(run.failure).not.toContain('no credit');
      expect({ asked: run.asked.length, written: run.written }).toEqual({ asked: 1, written: [] });
    },
  );

  it.each([
    [400, 'Look at your credit and spend limit at platform.claude.com, under Billing'],
    [429, 'has reached a limit'],
    [529, 'did not answer'],
  ])('stops after three leads in a row that got only %s, and says why', async (status, why) => {
    const run = await runOn([HEADINGS, ['A'], ['B'], ['C'], ['D']], { claude: () => refused(status) });
    expect(run.failure).toContain(why);
    expect(run.failure).toContain(`, then ${RUN}`);
    expect({ asked: run.asked.length, written: run.written }).toEqual({ asked: 3, written: [] });
  });

  it('leaves out only the word about Run again where a long reason needs the room', async () => {
    const reason = 'x'.repeat(180);
    const { failure } = await runOn([HEADINGS, ['A']], { claude: () => refused(403, reason) });
    expect(failure).toContain(`, then ${RUN} Nothing was written. (HTTP 403: ${reason})`);
    expect(failure).not.toContain('Run again');
  });

  it.each([
    ['the credit is gone', NO_CREDIT],
    ['a spend limit is reached', 'You have reached your specified API usage limits.'],
  ])('asks no further once %s, and writes the answers it has', async (_what, reason) => {
    const list = [HEADINGS, ...Array.from({ length: 20 }, (_, i) => [`Lead ${i + 1}`])];
    const run = await runOn(list, { claude: (asked) => (asked < 5 ? GOOD : refused(400, reason)) });
    expect(run.failure).toBeNull();
    expect(run.asked).toHaveLength(5);
    expect(run.written).toEqual(["'New leads'!D2:E5"]);
    expect(run.said).toBe(
      reason === NO_CREDIT
        ? '4 leads judged. The answers are in your sheet. 16 leads got no answer: your Claude account has no credit left. Buy some at platform.claude.com/spending/billing, then press Run once more.'
        : '4 leads judged. The answers are in your sheet. 16 leads got no answer from Claude. 16 are still open. Press Run once more.',
    );
  });

  it('asks no further after three leads in a row without an answer', async () => {
    const list = [HEADINGS, ...Array.from({ length: 20 }, (_, i) => [`Lead ${i + 1}`])];
    const { asked, tally } = await runOn(list, {
      claude: (asked) => (asked < 5 ? GOOD : refused(529)),
    });
    expect(asked).toHaveLength(7);
    expect(tally).toMatchObject({ written: 4, unanswered: 16, left: 16 });
  });

  it('stays within the 300 characters shown of what a run came to when everything happens at once', async () => {
    const { said } = await runOn([HEADINGS, ['A'], ['B'], ['C']], {
      customer: '',
      claude: (asked) => (asked === 3 ? refused(402) : GOOD),
      meanwhile: { after: 3, change: (cells) => void (cells[2] = ['Somebody else']) },
    });
    expect(said).toBe(
      'One lead tried with the example customer. The answer is in your sheet. One lead changed meanwhile and was left alone. One lead got no answer: your Claude account has no credit left. Buy some at platform.claude.com/spending/billing, then press Run once more.',
    );
    expect(said!.length).toBeLessThanOrEqual(300);
  });

  it('goes on after two leads that Claude declined and one without an answer', async () => {
    const { asked, tally } = await runOn([HEADINGS, ['A'], ['B'], ['C'], ['D']], {
      claude: (nth) => (nth <= 2 ? DECLINED : nth === 3 ? refused(503) : GOOD),
    });
    expect(asked.map(askedAbout)).toEqual(['A', 'B', 'C', 'D', 'C']);
    expect(tally).toMatchObject({ written: 4, unanswered: 0, left: 0 });
  });

  it('asks again, with your own customer, about a lead that Claude declined with the example', async () => {
    const first = await runOn([HEADINGS, ['A']], { customer: '', claude: () => DECLINED });
    expect(first.cells[1]!.slice(3)).toEqual([
      'check',
      'With the example customer: Claude declined to judge this one.',
    ]);
    expect((await runOn(first.cells)).asked.map(askedAbout)).toEqual(['A']);
  });

  it('writes that Claude declined a lead also when the credit is gone after it', async () => {
    const { written, said } = await runOn([HEADINGS, ['A'], ['B'], ['C']], {
      claude: (asked) => (asked === 1 ? DECLINED : refused(402)),
    });
    expect(written).toEqual(["'New leads'!D2:E2"]);
    expect(said).toBe(
      'One lead judged. The answer is in your sheet. Two leads got no answer: your Claude account has no credit left. Buy some at platform.claude.com/spending/billing, then press Run once more.',
    );
  });

  describe('when the answers cannot be written', () => {
    const list = [HEADINGS, ['A'], ['B', '', '', 'low'], ['C'], ['D', '', '', 'low'], ['E']];
    const COST =
      'That asks Claude again about the open leads, and you pay for it again. Or copy the answers from “Line up the answers”.';

    it.each([
      [1, 'Google refused to write into your sheet: No permission.'],
      [2, 'Google refused to write the rest of the answers into your sheet: No permission.'],
    ])('it says so at writing number %s, what trying again costs and where they are', async (nth, words) => {
      const { failure, written } = await runOn(list, {
        google: (number) => (number === nth ? 'No permission.' : undefined),
      });
      expect(failure).toContain(`${words} Put that right, then ${RUN} ${COST}`);
      expect(failure).toContain(REPEATS);
      expect(written).toHaveLength(nth);
    });

    it.each([
      [1, 'the answers'],
      [2, 'the last of the answers'],
    ])('it claims no refusal when no answer came to writing number %s', async (nth, which) => {
      const { failure } = await runOn(list, { google: (number) => (number >= nth ? null : undefined) });
      expect(failure).toContain(
        `It isn't clear whether ${which} reached your sheet. Look there first. If they are missing, ${RUN} ${COST}`,
      );
      expect(failure).toContain(account === 'one-click' ? '(Composio returned 504)' : '(HTTP 503: ');
    });
  });

  it('lets Claude say that a row tells too little, and what is missing', async () => {
    const { asked, cells } = await runOn([HEADINGS, ['A']], {
      claude: () => answer('{"fit":"unclear","why":"What they do is missing."}'),
    });
    expect(asked[0]!.messages[0].content).toContain('"unclear" if its row says too little to tell');
    expect(asked[0]!.system).toContain("you can't open links");
    expect(cells[1]!.slice(3)).toEqual(['unclear', 'What they do is missing.']);
  });

  it("keeps Claude's answer as text, and shows a lead whose answer can't be read as one to check", async () => {
    const said = [
      'Here you go:\n```json\n{"fit":"low","why":"=1+1"}\n```',
      '{"fit":"high","why":"+971 is their code"}',
      '{"fit":"high","why":"-5 people"}',
      '{"fit":"high","why":"@home bakers"}',
      'I cannot say.',
      '{"fit":"medium"}',
      '{"fit":{"level":"high"},"why":"They fit."}',
      '{"fit":"high","why":["They fit."]}',
      '{"fit":"very high","why":"They fit."}',
      '{"fit":" High ","why":"They fit."}',
    ];
    const { cells } = await runOn([HEADINGS, ...said.map((_, i) => [`Lead ${i}`])], {
      claude: (asked) => answer(said[asked - 1]!),
    });
    const unread = ['check', 'Claude gave no answer that could be read.'];
    expect(cells.slice(1).map((row) => row.slice(3))).toEqual([
      ['low', '=1+1'],
      ['high', '+971 is their code'],
      ['high', '-5 people'],
      ['high', '@home bakers'],
      unread,
      unread,
      ['check', 'They fit.'],
      unread,
      ['check', 'They fit.'],
      ['high', 'They fit.'],
    ]);
  });

  it('says what it came to in no more than the 300 characters that are shown', () => {
    const { nodes } = template.workflow as unknown as WorkflowIR;
    const code = nodes.find(({ id }) => id === 'tally')!.parameters.code as string;
    const said = (example: boolean, noCredit: boolean): string =>
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      (new Function('steps', code) as (steps: unknown) => { result: string })({
        find_new: { example, most: 50 },
        line_up: { written: 1000, unanswered: 1000, noCredit, changed: 1000, left: 1000, next: 50 },
      }).result;
    for (const example of [true, false])
      for (const noCredit of [true, false]) expect(said(example, noCredit).length).toBeLessThanOrEqual(300);
  });
});
