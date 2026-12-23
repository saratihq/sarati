import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { lintDataRefs } from '../compiler/ref-lint';
import { resolveReference } from './reference-resolver';

interface Case {
  says: string;
  text: string;
  by?: 'handler';
  new?: true;
  names: string[];
  becomes: string;
  value?: unknown;
  missing?: true;
  refused?: string;
  warns?: string;
}

interface Cases {
  scope: Record<string, unknown>;
  skipped: string[];
  replace: Record<string, string>;
  cases: Case[];
}

const { scope, skipped, cases } = JSON.parse(
  readFileSync(join(__dirname, 'reference-cases.json'), 'utf8'),
) as Cases;

const outputs = { ...scope, ...Object.fromEntries(skipped.map((id) => [id, undefined])) };

describe('the shared list of references: what a step reads', () => {
  for (const { says, text, new: isNew, value, missing, refused } of cases) {
    (isNew ? it.failing : it)(`${says}: ${text}`, () => {
      const missed: string[] = [];
      const read = (): unknown => resolveReference(text, outputs, (ref) => missed.push(ref));
      if (refused !== undefined) {
        expect(read).toThrow(refused);
        return;
      }
      expect(read()).toEqual(missing ? undefined : value === undefined ? text : value);
      expect(missed).toHaveLength(missing ? 1 : 0);
    });
  }
});

describe('the shared list of references: what saving warns about', () => {
  const step = (id: string, parameters: Record<string, unknown>) => ({
    id,
    name: id,
    node_type: 'text.concat',
    parameters,
  });
  for (const { says, text, warns } of cases.filter((row) => row.warns !== undefined)) {
    it.failing(`${says}: ${text}`, () => {
      expect(lintDataRefs({ nodes: [step('A', {}), step('F', {}), step('C', { text })] })).toEqual([warns]);
    });
  }
});
