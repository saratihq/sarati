import { cutText } from '../../common/whole-json';

/** The statements that may leave with their text; of every other only that there was one. */
const KNOWN =
  /^(?:SELECT|INSERT|UPDATE|DELETE|MERGE|WITH|LOCK|BEGIN|START|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)$/;
/** A longer statement is not read, and of a long one only the start is sent. */
const LONGEST_READ = 20_000;
const LONGEST_SENT = 2_000;

const WORD = '[A-Za-z_][\\w$]*';
const ESCAPED = "'[^'\\\\]*(?:(?:\\\\[\\s\\S]|'')[^'\\\\]*)*'";
/** Without a backslash: with `standard_conforming_strings` off Postgres reads it as one in an escaped text, and it can be what is left of one that was never closed. */
const PLAIN = "'[^'\\\\]*(?:''[^'\\\\]*)*'";
const LINE_COMMENT = '--[^\\n\\r]*';
/** What may stand between two parts of one text: a line break, with spaces and line comments around it. */
const BREAK = `[ \\t]*(?:${LINE_COMMENT})?[\\n\\r](?:[ \\t\\n\\r]|${LINE_COMMENT}[\\n\\r])*`;

/** The next piece of a statement, as Postgres reads it from left to right. Nothing matches what is not listed or not closed, and nothing in two ways: a repeated part that did would try them all. */
const PIECE = new RegExp(
  [
    `(?<comment>${LINE_COMMENT})`,
    // E'…', whose further parts on the next lines escape as it does and have to be closed too; '…'; $$…$$ and $tag$…$tag$; numbers.
    `(?<value>[eE]${ESCAPED}(?:${BREAK}${ESCAPED})*(?!${BREAK}')|${PLAIN}|\\$(?<tag>(?:[A-Za-z_]\\w*)?)\\$[\\s\\S]*?\\$\\k<tag>\\$|\\.?\\d[\\w.]*)`,
    `(?<kept>(?![eE]')${WORD}|"${WORD}"|\\$\\d+|/(?!\\*)|[ \\t\\n\\r(),;.:*+<>=~!@#%^&|?[\\]-])`,
  ].join('|'),
  'y',
);

/** The kind of a statement: its first word, if it is a known one. */
export function kindOf(sql: string): string {
  const first = /^\s*([a-z]+)/i.exec(sql)?.[1]?.toUpperCase() ?? '';
  return KNOWN.test(first) ? first : 'OTHER';
}

/** A statement with `?` for each value in it. Undefined unless it is of a known kind and every piece of it to its end is a known one: what could not be read could hold a value. */
export function withoutValues(sql: string): string | undefined {
  if (kindOf(sql) === 'OTHER' || sql.length > LONGEST_READ) return undefined;
  let text = '';
  for (PIECE.lastIndex = 0; PIECE.lastIndex < sql.length;) {
    const piece = PIECE.exec(sql)?.groups;
    if (!piece) return undefined;
    text += piece.kept ?? (piece.value === undefined ? ' ' : '?');
  }
  return cutText(text.replace(/\s+/g, ' ').trim(), LONGEST_SENT);
}
