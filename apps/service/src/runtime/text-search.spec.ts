import { textIncludes } from './text-search';

// Few units, so texts repeat themselves; the last two are the halves of one character, alone as often as together.
const UNITS = ['a', 'b', 'é', '\ud83d', '\ude00'];

let seed = 20_261_222;
const below = (n: number): number => {
  seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
  return Math.floor((seed / 2 ** 32) * n);
};
const drawn = (length: number, kinds: number): string =>
  Array.from({ length }, () => UNITS[below(kinds)]).join('');

describe('textIncludes', () => {
  it.each([
    ['', ''],
    ['', 'a'],
    ['a', ''],
    ['a'.repeat(300), 'a'.repeat(300)],
    ['a'.repeat(300), 'a'.repeat(301)],
    [`${'a'.repeat(300)}b`, `${'a'.repeat(250)}b`],
    [`b${'a'.repeat(300)}`, `${'a'.repeat(250)}b`],
    [`${'x'.repeat(250)}\ud83d\ude00`, `${'x'.repeat(250)}\ud83d`],
  ])('answers as includes does at the edges (%#)', (text, wanted) => {
    expect(textIncludes(text, wanted)).toBe(text.includes(wanted));
  });

  it('answers as includes does for texts drawn at random, half of them holding what is wanted', () => {
    const answers = { true: 0, false: 0 };
    for (let round = 0; round < 20_000; round++) {
      // One period repeated, so that a wanted text nearly matches at many places.
      const period = drawn(1 + below(12), 1 + below(UNITS.length));
      const wanted = period.repeat(Math.ceil((201 + below(120)) / period.length));
      const near = wanted.slice(below(8), wanted.length - below(3));
      const text = near + drawn(below(4), 2) + (below(2) ? wanted : near) + drawn(below(30), 2);
      const expected = text.includes(wanted);
      if (textIncludes(text, wanted) !== expected)
        throw new Error(JSON.stringify({ text, wanted, expected }));
      answers[`${expected}`]++;
    }
    expect(Math.min(answers.true, answers.false)).toBeGreaterThan(4_000);
  });
});
