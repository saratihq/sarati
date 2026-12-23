import { kindOf, withoutValues } from './sql';

describe('a statement without its values', () => {
  it.each([
    ['a text', `SELECT id FROM users WHERE email = 'SECRET'`, 'SELECT id FROM users WHERE email = ?'],
    ['a text with a quote in it', `SELECT 'it''s SECRET', a`, 'SELECT ?, a'],
    ['a text that ends in a backslash', `SELECT 'C:\\', b, 'SECRET'`, 'SELECT ?, b, ?'],
    ['an escaped text', `SELECT E'it\\'s SECRET', a`, 'SELECT ?, a'],
    ['an escaped text, small e', `SELECT e'\\\\', b, 'SECRET'`, 'SELECT ?, b, ?'],
    ['an escaped text over two lines', `SELECT E'a'\n  'it\\'s SECRET', b`, 'SELECT ?, b'],
    [
      'an escaped text, a comment and its next part',
      `SELECT E'a' -- it's\n 'it\\'s SECRET', b`,
      'SELECT ?, b',
    ],
    ['a word that ends in e before a text', `SELECT date'2026\\', b, 'SECRET'`, 'SELECT date?, b, ?'],
    ['dollar quoting', `SELECT $$it's SECRET$$, a`, 'SELECT ?, a'],
    ['dollar quoting with a tag', `SELECT $a$one $$ 'SECRET $b$ $a$, c`, 'SELECT ?, c'],
    ['a text with two dollars in it', `SELECT '$$', a, 'SECRET', '$$'`, 'SELECT ?, a, ?, ?'],
    ['other kinds of text', `SELECT U&'SECRET', B'01', X'5EC', N'SECRET'`, 'SELECT U&?, B?, X?, N?'],
    ['numbers', 'SELECT 4915112345678, -1.5e10, .75, 0xFF LIMIT 10', 'SELECT ?, -?, ?, ? LIMIT ?'],
    ['a line comment', `SELECT a -- it's SECRET\n, 'SECRET'`, 'SELECT a , ?'],
    ['comment marks in a text', `SELECT '--', 'SECRET', '/*', c`, 'SELECT ?, ?, ?, c'],
  ])('%s', (_what, sql, sent) => {
    expect(withoutValues(sql)).toBe(sent);
    expect(sent).not.toContain('SECRET');
  });

  it.each([
    ['a text that is not closed', `SELECT a, 'SECRET`],
    ['an escaped text that is not closed', `SELECT a, E'SECRET\\'`],
    ['a further part of an escaped text that is not closed', `SELECT E'a'\n'\\'SECRET`],
    ['dollar quoting that is not closed', `SELECT a, $x$SECRET $y$`],
    ['double quotes that are not closed', `SELECT a, "SECRET`],
    ['double quotes around what is no name', `SELECT a WHERE b = "SECRET value"`],
    ['a comment that can nest', `SELECT a /* SECRET */, b`],
    ['such a comment with a quote in it', `SELECT a /* it's SECRET */, b`],
    ['a sign Postgres does not know', 'SELECT a, `SECRET`'],
    ['a backslash outside a text', `SELECT a, \\'SECRET'`],
    ['a word in letters it does not know', `SELECT größe, 'SECRET'`],
    ['a statement that sets something', `SET app.key = SECRET`],
    ['a statement about an account', `ALTER USER sarati PASSWORD 'SECRET'`],
    ['words that are no statement', 'SECRET'],
    ['a statement too long to read', `SELECT ${'a, '.repeat(7_000)}'SECRET'`],
    ['nothing', ''],
  ])('does not leave when it holds what cannot be read for certain: %s', (_what, sql) => {
    expect(withoutValues(sql)).toBeUndefined();
  });

  it('keeps names, parameters and what makes it readable', () => {
    const sql = `UPDATE "runtime_runs" AS r2 SET size1 = $1, a$b = $12 / 2\n   WHERE r2."orgId" = ANY($2::uuid[]) AND data->>$3 IS NOT NULL`;
    expect(withoutValues(sql)).toBe(sql.replace(/\s+/g, ' ').replace('/ 2', '/ ?'));
  });

  it('is sent only so far', () => {
    expect(withoutValues(`SELECT ${'a, '.repeat(5_000)}b`)).toHaveLength(2_000);
  });

  it.each([
    [' select 1', 'SELECT'],
    ['WITH a AS (SELECT 1) SELECT', 'WITH'],
    ['SET x = 1', 'OTHER'],
    ['SECRET', 'OTHER'],
    [`'SELECT'`, 'OTHER'],
  ])('knows the kind of %j as %s', (sql, kind) => {
    expect(kindOf(sql)).toBe(kind);
  });
});
