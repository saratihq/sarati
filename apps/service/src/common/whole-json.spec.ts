import { cutText, whole, wholeJson } from './whole-json';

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

describe('whole', () => {
  it('mends what is broken and hands back the very value where nothing is', () => {
    const fine = { name: '😀', list: [1, null] };
    expect(whole(fine)).toBe(fine);
    expect(whole({ name: `cut ${HALF}`, list: ['\0'] })).toEqual({ name: 'cut �', list: ['�'] });
    expect(whole('a\0b')).toBe('a�b');
  });

  it.each([null, undefined])('leaves %s', (nothing) => expect(whole(nothing)).toBe(nothing));
});

describe('cutText', () => {
  it.each([
    ['a text that fits', 'ab😀', 4, 'ab😀'],
    ['a cut between two characters', 'abcd', 2, 'ab'],
    ['a cut inside an emoji', 'ab😀', 3, 'ab'],
    ['a cut just after one', 'a😀b', 3, 'a😀'],
    ['a text already cut inside one', `ab${HALF}`, 3, 'ab�'],
  ])('%s', (_what, text, max, kept) => expect(cutText(text, max)).toBe(kept));
});
