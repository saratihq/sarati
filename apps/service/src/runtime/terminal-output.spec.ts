import { isContinuedFailure, withoutAgentSteps } from './terminal-output';

const answer = (text: string) => ({
  text,
  usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
  steps: [
    { step_index: 0, kind: 'tool', tool: 'lookup', input: { id: 7 }, output: 'card 4242' },
    { step_index: 1, kind: 'final', text },
  ],
});
const told = (text: string) => ({ text, usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } });

describe('withoutAgentSteps', () => {
  it('drops an AI Agent’s steps, alone and in a loop’s rounds, and keeps the rest of its answer', () => {
    expect(withoutAgentSteps(answer('shipped'))).toEqual(told('shipped'));
    expect(withoutAgentSteps({ ...answer('partly'), truncated: true })).toEqual({
      ...told('partly'),
      truncated: true,
    });
    expect(withoutAgentSteps([answer('a'), 'plain', [answer('b')]])).toEqual([
      told('a'),
      'plain',
      [told('b')],
    ]);
  });

  it.each([
    ['text', 'hello'],
    ['nothing', undefined],
    ['null', null],
    ['a list', [1, 2]],
    ['a date in an object', { at: new Date(0) }],
    ['an author’s own steps', { text: 'Bake a cake', usage: {}, steps: ['Mix', 'Bake'] }],
    ['an object with steps and no usage', { text: 'x', steps: [{ step_index: 0, kind: 'final' }] }],
  ])('leaves %s as it is', (_name, reply) => {
    expect(withoutAgentSteps(reply)).toEqual(reply);
  });
});

describe('isContinuedFailure', () => {
  it('is a failure a step was set to Continue past, an agent’s with its partial answer included, and no other reply', () => {
    const failure = { error: { message: 'no card for Ann' }, __errored: true };
    expect(isContinuedFailure(failure)).toBe(true);
    expect(isContinuedFailure({ ...answer('partly'), ...failure })).toBe(true);
    for (const reply of [{ error: { message: 'an app’s own field' } }, 'text', null, undefined, [failure]]) {
      expect(isContinuedFailure(reply)).toBe(false);
    }
  });
});
