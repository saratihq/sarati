import { loopNames, wordFor } from './loop-rounds';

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

  it('are none for a run recorded before runs kept the names', () => {
    expect(loopNames(['each#0/send'], undefined)).toEqual({});
  });
});
