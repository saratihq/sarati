import { StepWarnings } from './step-warnings';

describe('StepWarnings', () => {
  it('keeps the first 20 of a step, over several calls, and says how many more there were', () => {
    const warnings = new StepWarnings();
    const notes = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => `note ${from + i}`);
    expect(warnings.add('step', notes(1, 15))).toEqual(notes(1, 15));
    expect(warnings.of('step')).toEqual(notes(1, 15));
    expect(warnings.add('step', notes(16, 1_500))).toEqual(notes(16, 5));
    expect(warnings.of('step')).toEqual([...notes(1, 20), 'and 1,495 more']);
    expect(warnings.add('step', ['late'])).toEqual([]);
    expect(warnings.of('step').at(-1)).toBe('and 1,496 more');
    expect(warnings.of('other')).toEqual([]);
  });

  it('cuts one longer than 200 characters, never through a character', () => {
    const warnings = new StepWarnings();
    const [exact, long, emoji] = warnings.add('step', [
      'x'.repeat(200),
      'x'.repeat(201),
      `${'x'.repeat(198)}😀😀`,
    ]);
    expect(exact).toBe('x'.repeat(200));
    expect(long).toBe(`${'x'.repeat(199)}…`);
    expect(emoji).toBe(`${'x'.repeat(198)}…`);
  });
});
