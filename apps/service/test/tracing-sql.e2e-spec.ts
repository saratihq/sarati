import { Client } from 'pg';

import { seeded } from '../src/runtime/random-dag-plan.testkit';
import { withoutValues } from '../src/tracing/on/sql';
import { ADMIN_URL } from './support/test-db';

/** How many statements to try; a change to the reader wants 50,000. */
const STATEMENTS = Number(process.env.TRACING_SQL_STATEMENTS ?? 3_000);
/** Named by a failure, to repeat it. */
const SEED = Number(process.env.TRACING_SQL_SEED ?? Math.floor(Math.random() * 2 ** 32));
let random: () => number;

const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
const times = <T>(least: number, most: number, one: () => T): T[] =>
  Array.from({ length: least + Math.floor(random() * (most - least + 1)) }, one);

const SIGNS = [
  ...["'", '\\', '"', '$$', '$', '$x$', '--', '/*', '*/', ' ', '\n', '1', 'E', 'é', ',', ';', '$1', 'a'],
  'SECRET',
];
/** A value with SECRET in it, beside signs that mean something to whoever reads it wrong. */
const value = (): string =>
  [...times(0, 3, () => pick(SIGNS)), 'SECRET', ...times(0, 2, () => pick(SIGNS))].join('');

const doubled = (text: string): string => text.replaceAll("'", "''");
const slashed = (text: string): string =>
  text.replaceAll('\\', '\\\\').replaceAll("'", () => pick(["\\'", "''"]));
const NEXT_LINE = ['\n', ' \n  ', '\n\n', " -- it's SECRET \\ $$\n", '\r', "\n -- it's\n\t"];

/** A value as it is written into a statement, in one of the ways there are, and as Postgres reads it; `off` with `standard_conforming_strings` off. */
function written(off: boolean): [string, string] {
  const [v, w] = [value(), value()];
  const plain = off ? slashed : doubled;
  const mark = `$${pick(['', 'q', 'tag_1', 'é'])}$`;
  const inDollars = `${v}${mark}`.indexOf(mark) < v.length ? 'SECRET' : v;
  return pick<[string, string]>([
    [`'${plain(v)}'`, v],
    [`'${plain(v)}'${pick(['\n', '  \n '])}'${plain(w)}'`, v + w],
    [`E'${slashed(v)}'`, v],
    [`e'${slashed(v)}'${pick(NEXT_LINE)}'${slashed(w)}'`, v + w],
    [`${mark}${inDollars}${mark}`, inDollars],
  ]);
}

const BETWEEN = [
  ...[', ', ',', ' ,\n', ", /* it's SECRET */ ", ', -- SECRET \' $$ "\n', ', -- SECRET /* \r'],
  ", /* a /* SECRET */ ' */ ",
];

describe('a random statement as Postgres reads it and as tracing does (e2e, real Postgres)', () => {
  it.each([
    ['on', false],
    ['off', true],
  ])(
    'leaves without any value in it, with standard_conforming_strings %s',
    async (setting, off) => {
      const db = new Client({ connectionString: ADMIN_URL });
      await db.connect();
      await db.query(`SET standard_conforming_strings = ${setting}; SET escape_string_warning = off`);
      random = seeded(SEED);
      let read = 0;
      let sql = '';
      try {
        for (let i = 0; i < STATEMENTS; i += 1) {
          const values = times(1, 4, () => written(off));
          const listed = values
            .map(([text]) => text + pick(['', ' AS a1', '::text']))
            .reduce((all, one) => all + pick(BETWEEN) + one);
          sql = `SELECT ${listed}`;
          const { rows } = await db.query<string[]>({ text: sql, rowMode: 'array' });
          // The test has to know the values, or it could not say that none left.
          expect(rows).toEqual([values.map(([, said]) => said)]);

          // Whole, and broken off anywhere, as one that fails can be.
          const parts = times(6, 6, () => sql.slice(0, random() * sql.length));
          const [sent, ...sentOfParts] = [sql, ...parts].map((part) => withoutValues(part));
          for (const [n, left] of [sent, ...sentOfParts].entries()) {
            expect({ of: [sql, ...parts][n], left }).not.toMatchObject({
              left: expect.stringContaining('SEC') as string,
            });
          }
          if (sent === undefined) continue;
          read += 1;
          expect({ sql, marks: sent.split('?').length > values.length }).toEqual({ sql, marks: true });
        }
      } catch (cause) {
        throw new Error(`TRACING_SQL_SEED=${SEED} repeats this, with ${JSON.stringify(sql)}`, { cause });
      } finally {
        await db.end();
      }
      expect(read).toBeGreaterThan(STATEMENTS / 10);
    },
    600_000,
  );
});
