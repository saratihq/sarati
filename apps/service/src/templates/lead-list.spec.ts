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
  /** Why Google refuses its so-manieth writing; undefined lets it through. */
  google?: (written: number) => string | undefined;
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
const indexOf = (letter: string): number => letter.charCodeAt(0) - 65;

/** One run on a Google Sheet of one tab, with the real steps of either route in front of APIs that answer as `run` says. */
async function runWith(account: Account, sheet: string[][], run: Run = {}) {
  const { claude = () => GOOD, customer = CUSTOMER, meanwhile, google, lastColumn = 'Z' } = run;
  const cells = sheet.map((row) => [...row]);
  const asked: Asked[] = [];
  const written: string[] = [];
  const read = (range: string) => {
    expect(['A:Z', `'New leads'!A1:${lastColumn}1000`]).toContain(range);
    const values = cells.map((row) => row.slice(0, row.findLastIndex((cell) => cell) + 1));
    const body = { range: `'New leads'!A1:${lastColumn}1000`, majorDimension: 'ROWS' };
    return values.some((row) => row.length > 0) ? { ...body, values } : body;
  };
  /** Why it was refused, or nothing once it is in the sheet. */
  const write = (range: string, values: string[][], option: unknown): string | undefined => {
    expect(option).toBe('USER_ENTERED');
    written.push(range);
    const refusal = google?.(written.length);
    if (refusal) return refusal;
    const [, column, first, , last] = /^'New leads'!([A-Z])(\d+):([A-Z])(\d+)$/.exec(range)!;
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
    const [, column, first] = /^([A-Z])(\d+)$/.exec(args.first_cell_location as string)!;
    const values = args.values as string[][];
    const end = `${String.fromCharCode(column!.charCodeAt(0) + 1)}${Number(first) + values.length - 1}`;
    const range = `'${args.sheet_name as string}'!${column}${first}:${end}`;
    const error = write(range, values, args.valueInputOption);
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
    executeTool: (_scope: unknown, tool: string, params: { arguments: Record<string, unknown> }) =>
      Promise.resolve(atComposio(tool, params.arguments)),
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
      if (run.nameless && input.actionId === 'sheets.read_range') return { output: read('A:Z') };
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
    // The tries themselves are the engine's; here nobody waits for a second one.
    delete node.parameters.retry;
  }
  const { outputs, failure } = await new DagInterpreter(provider)
    .run(compileWorkflowIrDag(workflow), { externalUserId: 'u' })
    .then(
      (result) => ({ outputs: result.outputs, failure: null }),
      (error: Error) => ({ outputs: null, failure: error.message }),
    );
  const tally = outputs?.tally as { result: string } | undefined;
  return { cells, asked, written, failure, tally, said: tally?.result };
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
    expect(said).toBe('4 leads judged. The answers are in your sheet.');
  });

  it.each([
    ['every lead has its answer', [HEADINGS, ['Fern', '', '', 'high', 'Asked them']], 'No new leads.'],
    ['there are no leads', [['Company', 'Website']], 'There are no leads in your list yet.'],
    ['the tab is empty', [], 'There are no leads in your list yet.'],
  ])('asks nothing and writes nothing when %s, and says so', async (_what, sheet, words) => {
    const { asked, written, failure, said } = await runOn(sheet);
    expect({ asked, written, failure }).toEqual({ asked: [], written: [], failure: null });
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
    expect(first.said).toBe(
      '50 leads judged. The answers are in your sheet. 10 are still open: press Run once more.',
    );
    const second = await runOn(first.cells);
    expect(second.written).toEqual(["'New leads'!D52:E61"]);
    expect(second.tally).toMatchObject({ written: 10, left: 0 });
  });

  describe('Fit and Why', () => {
    it('are added beside the list where neither is there, and the next run finds them', async () => {
      const sheet = [['Company', 'Website'], ['Northwind', '', 'by hand'], ['Kettle']];
      const first = await runOn(sheet, { claude: (asked) => (asked === 2 ? refused(529) : GOOD) });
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
      const { cells, written } = await runOn([['Company'], ['A']], { claude: () => DECLINED });
      expect({ cells, written }).toEqual({ cells: [['Company'], ['A']], written: [] });
    });

    it.each([
      ['only one of them is there', [['Company', 'Fit'], ['Northwind']], 'Z', 'have to stand side by side'],
      ['they stand apart', [['Company', 'Fit', 'Notes', 'Why'], ['Northwind']], 'Z', 'side by side'],
      ['the tab has no free column', [['Company', 'Website'], ['Northwind']], 'B', 'no room for Fit and Why'],
      ['it has only one', [['Company', 'Website'], ['Northwind']], 'C', 'no room for Fit and Why'],
    ])('are asked for before Claude is when %s', async (_what, sheet, lastColumn, words) => {
      const { asked, written, failure } = await runOn(sheet, { lastColumn });
      expect(failure).toContain(words);
      expect({ asked, written }).toEqual({ asked: [], written: [] });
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
      expect(said).toBe('Three leads judged. The answers are in your sheet.');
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
        'Two leads judged. The answers are in your sheet. One lead changed meanwhile and was left alone.',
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
      expect(said).toContain('1 is still open: press Run once more.');
      const next = await runOn(cells);
      expect(next.asked.map(askedAbout)).toEqual(['Birch']);
    });

    it('nothing is written when the two headings were pulled apart', async () => {
      const { written, failure } = await changed((cells) => void (cells[0] = ['Company', 'Fit', 'x', 'Why']));
      expect(failure).toContain('have to stand side by side');
      expect(written).toEqual([]);
    });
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

  it('keeps the answers it has when Claude fails for others, leaves those empty, and asks only about them the next time', async () => {
    const first = await runOn([HEADINGS, ['A'], ['B'], ['C'], ['D']], {
      claude: (asked) => (asked === 2 ? refused(529) : asked === 4 ? refused(400) : GOOD),
    });
    expect(first.failure).toBeNull();
    expect(first.written).toEqual(["'New leads'!D2:E2", "'New leads'!D4:E4"]);
    expect(first.said).toBe(
      'Two leads judged. The answers are in your sheet. Two leads got no answer from Claude. 2 are still open: press Run once more.',
    );
    const second = await runOn(first.cells);
    expect(second.asked.map(askedAbout)).toEqual(['B', 'D']);
    expect(second.tally).toMatchObject({ written: 2, left: 0 });
  });

  it.each([
    [
      400,
      'Claude refused the request. Look at your credit and spend limit at platform.claude.com, under Billing',
    ],
    [
      402,
      'Your Claude account has no credit. Buy some at platform.claude.com/spending/billing. Then press Run once',
    ],
    [401, 'Claude refused your key. Connect one that works in the step “Ask Claude”.'],
    [403, 'Your key may not use the model'],
    [404, 'does not know the model'],
    [429, 'has reached a limit'],
    [529, 'did not answer'],
  ])('stops at the first lead when Claude answers it with %s, and says why', async (status, why) => {
    const run = await runOn([HEADINGS, ['A'], ['B'], ['C']], { claude: () => refused(status) });
    expect(run.failure).toContain('Stopped at the first lead, nothing was written.');
    expect(run.failure).toContain(why);
    expect({ asked: run.asked.length, written: run.written }).toEqual({ asked: 1, written: [] });
  });

  it('says that the Claude account has no credit, whichever status comes with it', async () => {
    const run = await runOn([HEADINGS, ['A'], ['B']], { claude: () => refused(400, NO_CREDIT) });
    expect(run.failure).toContain(
      'Your Claude account has no credit. Buy some at platform.claude.com/spending/billing. Then press Run once more.',
    );
    expect({ asked: run.asked.length, written: run.written }).toEqual({ asked: 1, written: [] });
  });

  it('shows the reason Claude gives for another refusal, and claims nothing about credit', async () => {
    const reason = 'You have reached your specified API usage limits.';
    const run = await runOn([HEADINGS, ['A'], ['B']], { claude: () => refused(400, reason) });
    expect(run.failure).toContain(`Then press Run once more. (HTTP 400: ${reason})`);
    expect(run.failure).not.toContain('no credit');
  });

  it('writes the answers it got before the credit ran out, and says that it did', async () => {
    const run = await runOn([HEADINGS, ['A'], ['B'], ['C']], {
      claude: (asked) => (asked === 1 ? GOOD : refused(400, NO_CREDIT)),
    });
    expect(run.failure).toBeNull();
    expect(run.said).toBe(
      'One lead judged. The answer is in your sheet. Two leads got no answer: your Claude account has no credit left. Buy some at platform.claude.com/spending/billing. 2 are still open: press Run once more.',
    );
  });

  it('stays within the 300 characters shown of what a run came to when everything happens at once', async () => {
    const { said } = await runOn([HEADINGS, ['A'], ['B'], ['C']], {
      customer: '',
      claude: (asked) => (asked === 2 ? refused(402) : GOOD),
      meanwhile: { after: 3, change: (cells) => void (cells[3] = ['Somebody else']) },
    });
    expect(said).toBe(
      'One lead tried with the example customer. The answer is in your sheet. One lead got no answer: your Claude account has no credit left. Buy some at platform.claude.com/spending/billing. One lead changed meanwhile and was left alone. With your own customer it judges these again, then the rest.',
    );
    expect(said!.length).toBeLessThanOrEqual(300);
  });

  it('goes on when Claude declines only the first lead', async () => {
    const { written, tally } = await runOn([HEADINGS, ['A'], ['B']], {
      claude: (asked) => (asked === 1 ? DECLINED : GOOD),
    });
    expect(written).toEqual(["'New leads'!D3:E3"]);
    expect(tally).toMatchObject({ written: 1, unanswered: 1, left: 1 });
  });

  it.each([
    [1, "The answers aren't in your sheet: “Write Fit and Why” was refused."],
    [2, 'Only some of the answers are in your sheet: “Write Fit and Why” was refused.'],
  ])('stops when Google refuses writing number %s, and says where the answers are', async (nth, words) => {
    const { failure, written } = await runOn(
      [HEADINGS, ['A'], ['B', '', '', 'low'], ['C'], ['D', '', '', 'low'], ['E']],
      {
        google: (number) => (number === nth ? 'No permission.' : undefined),
      },
    );
    expect(failure).toContain(words);
    expect(failure).toContain('“Line up the answers”');
    expect(failure).not.toContain('sheets.update_row');
    expect(failure).toContain(account === 'one-click' ? 'No permission.' : '403');
    expect(written).toHaveLength(nth);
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
      unread,
      unread,
    ]);
  });

  it('says what it came to in no more than the 300 characters that are shown', () => {
    const { nodes } = template.workflow as unknown as WorkflowIR;
    const code = nodes.find(({ id }) => id === 'tally')!.parameters.code as string;
    const said = (example: boolean): string =>
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      (new Function('steps', code) as (steps: unknown) => { result: string })({
        find_new: { example },
        line_up: { written: 1000, unanswered: 1000, changed: 1000, left: 1000 },
      }).result;
    expect(said(true).length).toBeLessThanOrEqual(300);
    expect(said(false).length).toBeLessThanOrEqual(300);
  });
});
