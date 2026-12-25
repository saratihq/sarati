import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lintDataRefs } from '../compiler/ref-lint';
import { readFromRun } from '../compiler/vars-ref';
import type { DagNode, DagPlan } from './dag-plan';
import { failureReader } from './failed-reads';
import { stepsNamedIn } from './reference-grammar';
import { resolveReference } from './reference-resolver';
import { findReferences } from './reference-scan';
import { itemRound, withVariables } from './run-names';
import { VARS_ROOT } from './variable-rules';

interface Case {
  says: string;
  text: string;
  by?: 'handler';
  new?: true;
  names: string[];
  value?: unknown;
  missing?: true;
  refused?: string;
  warns?: string;
}

interface Cases {
  scope: Record<string, unknown>;
  skipped: string[];
  loops: string[];
  items: string[];
  cases: Case[];
}

const { scope, skipped, loops, items, cases } = JSON.parse(
  readFileSync(join(__dirname, 'reference-cases.json'), 'utf8'),
) as Cases;

const { [VARS_ROOT]: variables, ...steps } = scope;
const outputs = withVariables(
  { ...steps, ...Object.fromEntries(skipped.map((id) => [id, undefined])) },
  variables as Record<string, unknown>,
);

describe('the shared list of references: the steps each names', () => {
  const names = {
    loops: new Set(loops),
    items: new Set(items.flatMap((item) => Object.keys(itemRound(item)))),
  };
  it.each(cases.map((row) => [row.says, row.text, row] as const))('%s: %s', (_says, text, row) => {
    const named = [...findReferences(text)].flatMap(({ content }) => stepsNamedIn(content, names));
    expect(named.map(({ name }) => name)).toEqual(row.names);
  });
});

/** The run the list is about: every failed step but K has a path of its own, M is in L's body, C runs whatever happens and H only after a failure. */
const plan = {
  id: 'p',
  nodes: [
    ...['A', 'F', 'X', 'G', 'K', 'S'].map((id) => ({ kind: 'action', id, guards: [] })),
    {
      kind: 'forEach',
      id: 'L',
      itemVar: items[0],
      guards: [],
      body: { id: 'l', nodes: [{ kind: 'while', id: 'M', guards: [], body: { id: 'm', nodes: [] } }] },
    },
    { kind: 'action', id: 'C', guards: [] },
    { kind: 'action', id: 'H', guards: ['A', 'X', 'G'].map((id) => ({ source: `${id}#error`, port: 0 })) },
  ] as unknown as DagNode[],
} satisfies DagPlan;

describe('the shared list of references: what a step reads', () => {
  it.each(cases.map((row) => [row.says, row.text, row] as const))('%s: %s', (_says, text, row) => {
    const missed: string[] = [];
    const planned = readFromRun(text, { id: 'C', name: 'C' });
    const reader = failureReader(plan, { id: 'C' }, row.by === 'handler' ? 'H' : 'C');
    const read = (): unknown =>
      resolveReference(planned, outputs, (ref) => missed.push(ref), undefined, undefined, reader);
    if (row.refused !== undefined) {
      expect(read).toThrow(new Error(row.refused));
      return;
    }
    expect(read()).toEqual(row.missing ? undefined : row.value === undefined ? text : row.value);
    expect(missed).toHaveLength(row.missing ? 1 : 0);
  });
});

describe('the shared list of references: what saving warns about', () => {
  const step = (id: string, parameters: Record<string, unknown>) => ({
    id,
    name: id,
    node_type: 'text.concat',
    parameters,
  });
  for (const { says, text, warns } of cases.filter((row) => row.warns !== undefined)) {
    it(`${says}: ${text}`, () => {
      expect(lintDataRefs({ nodes: [step('A', {}), step('F', {}), step('C', { text })] })).toEqual([
        { node_id: 'C', message: warns },
      ]);
    });
  }
});
