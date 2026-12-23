import { wholeJson } from './whole-json';

const HALF = '\ud83d';
const OTHER_HALF = '\ude00';
const PLAIN = String.raw`\ud83d`;

describe('wholeJson', () => {
  it.each([
    ['half an emoji at the end', `cut ${HALF}`, 'cut �'],
    ['the other half', `${OTHER_HALF} cut`, '� cut'],
    ['the halves the wrong way round', OTHER_HALF + HALF, '��'],
    ['a half before a whole one', `${HALF}😀`, '�😀'],
    ['a NUL', 'a\0\0b', 'a��b'],
    ['half an emoji behind a backslash', `\\${HALF}`, '\\�'],
    ['the six characters of the escape', PLAIN, PLAIN],
    ['those of an escaped NUL behind a backslash', String.raw`\\u0000`, String.raw`\\u0000`],
    ['a whole emoji, a quote, a line break and another control character', '😀"\n\u0001', '😀"\n\u0001'],
  ])('%s', (_what, text, stored) => {
    expect(JSON.parse(wholeJson({ [text]: [{ deep: text }] }))).toEqual({ [stored]: [{ deep: stored }] });
  });

  it('leaves everything else as JSON.stringify writes it', () => {
    const value = { at: new Date(0), n: 1.5, no: null, gone: undefined, list: [true, undefined] };
    expect(wholeJson(value)).toBe(JSON.stringify(value));
  });
});
