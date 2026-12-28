import type { DagNode, DagPlan } from '../runtime/dag-plan';
import { loopNames, loopsEnded, wordFor } from './loop-rounds';

describe('the word a round is called by', () => {
  it.each([
    ['a text', 'ana@example.com', 'ana@example.com'],
    ['a number, zero too', 0, '0'],
    ['a name before anything else', { id: 7, email: 'a@b.c', name: 'Ana' }, 'Ana'],
    ['a title before an email', { email: 'a@b.c', title: 'Tea' }, 'Tea'],
    ['an email before a subject', { subject: 'Hi', email: 'a@b.c' }, 'a@b.c'],
    ['a number before an id', { id: 7, number: 'R-12' }, 'R-12'],
    ['an id when there is nothing better', { id: 7, total: 12 }, '7'],
    ['a column of a sheet, however it is written', { Email: 'a@b.c' }, 'a@b.c'],
    ['the next one where a name is empty or no text', { name: ' ', title: { a: 1 }, id: 3 }, '3'],
    ['one line of a longer text', 'First\n  second', 'First second'],
    ['the start of a long one', 'x'.repeat(100), `${'x'.repeat(79)}…`],
  ])('is %s', (_, item, word) => {
    expect(wordFor(item)).toBe(word);
  });

  it.each([[null], [undefined], [true], [''], [{ total: 12 }], [['a', 'b']]])('is none for %j', (item) => {
    expect(wordFor(item)).toBeNull();
  });
});

describe('the names of the loops a run went through', () => {
  const stepNames = {
    each: 'Each order',
    line: 'Each line',
    send: 'Send',
    lane: 'In a lane',
    'x-y': 'Dashed',
  };

  it('are those its steps ran in, inside another loop and an error lane too, and no others', () => {
    const keys = [
      'get',
      'each#0/send',
      'each#12/line#3/send',
      'send#error/lane#0/send',
      'x-y#1/send',
      'gone#0/send',
    ];
    expect(loopNames(keys, stepNames)).toEqual({
      each: 'Each order',
      line: 'Each line',
      lane: 'In a lane',
      'x-y': 'Dashed',
    });
  });

  it('has the one whose condition alone left a row', () => {
    expect(loopNames(['each#2:condition'], stepNames)).toEqual({ each: 'Each order' });
  });

  it('are none for a run recorded before runs kept the names', () => {
    expect(loopNames(['each#0/send'], undefined)).toEqual({});
  });
});

describe('the loops of a run known to be through', () => {
  const after = (...sources: string[]) => sources.map((source) => ({ source }));
  const step = (id: string, ...sources: string[]): DagNode => ({
    kind: 'code',
    id,

    code: '',
    guards: after(...sources),
  });
  const list = (...nodes: DagNode[]): DagPlan => ({ id: 'p', nodes });
  const each = (id: string, body: DagPlan, ...sources: string[]): DagNode => ({
    kind: 'forEach',
    id,
    items: '{{get}}',
    itemVar: 'item',
    body,
    guards: after(...sources),
  });
  const route = (id: string, source: string): DagNode => ({
    kind: 'if',
    id,
    condition: { left: '1', op: 'eq', right: '2' },
    guards: after(source),
  });
  const send = list(step('send'));
  const during = (plan: DagPlan, ...keys: string[]) => loopsEnded(keys, plan, false).sort();

  it('are all its steps ran in, when it completed', () => {
    const keys = ['each#0/send', 'each#1/line#0/check', 'poll#0:condition'];
    expect(loopsEnded(keys, null, true).sort()).toEqual(['each', 'each#1/line', 'poll']);
  });

  it('are only those shown to be where a lane ran and the plan is not at hand', () => {
    const keys = ['each#0/send', 'each#1/line#0/send', 'each#2/line#0/send', 'each#2/line#0/send#error/tell'];
    expect(loopsEnded(keys, null, true)).toEqual(['each#1/line']);
  });

  it('are only those shown to be where an error lane can have ended the run, which then completed', () => {
    const send = { ...step('send'), onErrorBranch: list(step('tell')) } as DagNode;
    const keys = ['each#0/send', 'each#1/line#0/send', 'each#2/line#0/send', 'each#2/line#0/send#error/tell'];
    const inside = list(each('each', list(each('line', list(send)))), step('sum', 'each'));
    expect(loopsEnded(keys, inside, true)).toEqual(['each#1/line']);
    expect(loopsEnded([...keys, 'sum'], inside, true).sort()).toEqual(['each', 'each#1/line', 'each#2/line']);
    const beside = list(each('each', list(step('look'))), send);
    expect(loopsEnded(['each#0/look', 'send', 'send#error/tell'], beside, true)).toEqual([]);
  });

  it('are none while nothing tells, or where the plan is not at hand', () => {
    const plan = list(step('get'), each('each', send, 'get'), step('beside', 'get'), step('ask', 'each'));
    expect(during(plan, 'get', 'each#0/send', 'each#6/send')).toEqual([]);
    expect(during(plan, 'get', 'each#6/send', 'beside')).toEqual([]);
    expect(loopsEnded(['each#6/send', 'ask'], null, false)).toEqual([]);
  });

  it('has one that a step behind it began after, straight or past an If, an error output or another loop', () => {
    expect(during(list(each('each', send), step('ask', 'each')), 'each#6/send', 'ask')).toEqual(['each']);
    const far = list(
      each('each', send),
      route('if', 'each'),
      step('no', 'if'),
      step('caught', 'no#error'),
      each('then', list(step('tell')), 'caught'),
    );
    expect(during(far, 'each#6/send', 'caught')).toEqual(['each']);
    expect(during(far, 'each#6/send', 'then#0/tell')).toEqual(['each']);
  });

  it('has one inside another once the round around it is past, and only that one', () => {
    const plan = list(
      each('each', list(step('look'), each('line', list(step('check')), 'look'), step('sum', 'line'))),
      step('ask', 'each'),
    );
    const first = ['each#0/look', 'each#0/line#0/check'];
    expect(during(plan, ...first)).toEqual([]);
    expect(during(plan, ...first, 'each#0/sum')).toEqual(['each#0/line']);
    const second = [...first, 'each#1/look', 'each#1/line#0/check'];
    expect(during(plan, ...second)).toEqual(['each#0/line']);
    expect(during(plan, ...second, 'ask')).toEqual(['each', 'each#0/line', 'each#1/line']);
  });

  it("has one in a step's error lane by what comes after it there, however the run wrote the lane", () => {
    const lane = list(each('retry', list(step('again'))), step('note', 'retry'));
    const plan = list({ ...step('send'), onErrorBranch: lane } as DagNode, step('ask', 'send'));
    expect(during(plan, 'send', 'send#error/retry#0/again')).toEqual([]);
    expect(during(plan, 'send', 'send#error/retry#0/again', 'send#error/note')).toEqual(['send#error/retry']);
    expect(during(plan, 'send', 'send#error/retry#0/again', 'ask')).toEqual(['send#error/retry']);
    expect(during(plan, 'send', 'retry#0/again', 'note')).toEqual(['retry']);
  });

  it('is not told by what its condition left', () => {
    const poll = list(each('poll', send), step('ask', 'poll'));
    expect(during(poll, 'poll#0:condition', 'poll#1:condition')).toEqual([]);
    expect(during(poll, 'poll#0:condition', 'ask')).toEqual(['poll']);
  });
});
