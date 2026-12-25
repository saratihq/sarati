import { MAX_VARIABLE_TEXT, VARIABLE_NAME_SHAPE, valueRefusal } from './variable-rules';

describe('what a variable may be called and hold', () => {
  it.each(['channel', 'a', 'vip_limit_2', `a${'b'.repeat(49)}`, 'constructor'])(
    'takes the name %s',
    (name) => {
      expect(VARIABLE_NAME_SHAPE.test(name)).toBe(true);
    },
  );

  it.each(['', 'Channel', '2nd', '_x', 'a-b', 'a.b', 'a b', 'é', 'a\n', `a${'b'.repeat(50)}`])(
    'refuses the name %j',
    (name) => {
      expect(VARIABLE_NAME_SHAPE.test(name)).toBe(false);
    },
  );

  it.each([
    ['text', ''],
    ['text', '{{trigger.body}}'],
    ['text', 'two\nlines'],
    ['text', '👍'.repeat(MAX_VARIABLE_TEXT)],
    ['number', 0],
    ['number', -1.5],
    ['number', Number.MAX_SAFE_INTEGER],
    ['boolean', false],
  ] as const)('takes a %s of %j', (type, value) => {
    expect(valueRefusal(type, value)).toBeNull();
  });

  it.each([
    ['text', 5, 'must be a text'],
    ['text', ['a'], 'must be a text'],
    ['text', undefined, 'must be a text'],
    ['number', '5', 'must be a number'],
    ['number', NaN, 'must be a number'],
    ['number', Infinity, 'must be a number'],
    ['number', 9_007_199_254_740_992, 'is too long to be kept exactly. Use a text for it'],
    ['number', -1e21, 'is too long to be kept exactly. Use a text for it'],
    ['boolean', 'true', 'must be true or false'],
    ['boolean', 0, 'must be true or false'],
    ['text', 'x'.repeat(1_001), 'can have at most 1000 characters, and this one has 1001'],
  ] as const)('refuses a %s of %j', (type, value, refusal) => {
    expect(valueRefusal(type, value)).toBe(refusal);
  });
});
