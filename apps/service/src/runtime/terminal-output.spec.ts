import { isContinuedFailure, visitorReply, withoutAgentSteps } from './terminal-output';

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
    expect(withoutAgentSteps([{ agent: answer('a') }, { inner: [{ agent: answer('b') }] }])).toEqual([
      { agent: told('a') },
      { inner: [{ agent: told('b') }] },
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

describe('visitorReply', () => {
  const failure = { error: { message: 'no card for Ann' }, __errored: true };

  it.each([
    ['in a field of its own', { result: failure, kept: 'yes' }, { result: { __errored: true }, kept: 'yes' }],
    ['in a loop’s rounds', [{ say: 'hi' }, { say: failure }], [{ say: 'hi' }, { say: { __errored: true } }]],
    [
      'with an AI Agent’s partial answer',
      { inner: [{ ...answer('partly'), ...failure }] },
      { inner: [{ ...told('partly'), __errored: true }] },
    ],
  ])('leaves out why a step failed %s, for a visitor only', (_where, reply, read) => {
    expect(visitorReply(reply)).toEqual(read);
    expect(JSON.stringify(withoutAgentSteps(reply))).toContain('no card for Ann');
  });

  it('drops an AI Agent’s steps too, and keeps an app’s own error field', () => {
    expect(visitorReply({ agent: answer('a') })).toEqual({ agent: told('a') });
    const own = { error: { message: 'none found' }, items: [] };
    expect(visitorReply(own)).toEqual(own);
  });

  it('is null where the last step gave nothing', () => {
    expect([visitorReply(undefined), visitorReply(null)]).toEqual([null, null]);
  });
});
