import { DomainError } from '../common/domain-error';
import type { VariableUse } from '../runtime/variable-rules';
import { isValueMissing, type PlacedValues, valuesFor } from './run-values';

const PRODUCTION = { orgId: 'org', environment: 'Production', environmentId: 'env' };
const DEFAULT = { orgId: 'org', environment: null, environmentId: null };

const uses = (...names: string[]): VariableUse[] =>
  names.map((name) => ({ name, node_id: `reads_${name}`, node_name: `Reads ${name}` }));

function refusalOf(
  names: string[],
  held: PlacedValues,
  place = PRODUCTION as typeof DEFAULT | typeof PRODUCTION,
) {
  try {
    valuesFor(uses(...names), place, held);
  } catch (err) {
    if (isValueMissing(err)) return { status: err.status, message: err.message, ...err.details };
    throw err;
  }
  throw new Error('nothing was refused');
}

describe('the values a run is given', () => {
  it('are those its steps read and no others, an empty text, a zero and a false among them', () => {
    const held = new Map<string, string | number | boolean | null>([
      ['channel', ''],
      ['limit', 0],
      ['live', false],
      ['unread', 'secret'],
    ]);
    expect(valuesFor(uses('channel', 'limit', 'live'), PRODUCTION, held)).toEqual({
      channel: '',
      limit: 0,
      live: false,
    });
  });

  it('names one that two steps use once', () => {
    expect(refusalOf(['channel', 'channel'], new Map([['channel', null]]))).toMatchObject({
      message: 'Production has no value for the variable "channel", which "Reads channel" uses',
      variables: ['channel'],
    });
  });

  it.each([
    [
      'one',
      ['channel'],
      PRODUCTION,
      'Production has no value for the variable "channel", which "Reads channel" uses',
    ],
    [
      'Default',
      ['channel'],
      DEFAULT,
      'Default has no value for the variable "channel", which "Reads channel" uses',
    ],
    [
      'two',
      ['channel', 'limit'],
      PRODUCTION,
      'Production has no value for the variables "channel", which "Reads channel" uses, and "limit", which "Reads limit" uses',
    ],
    [
      'one the workspace never had',
      ['gone'],
      PRODUCTION,
      'this workspace has no variable "gone", which "Reads gone" uses',
    ],
    [
      'both kinds',
      ['channel', 'gone'],
      PRODUCTION,
      'this workspace has no variable "gone", which "Reads gone" uses; Production has no value for the variable "channel", which "Reads channel" uses',
    ],
  ])('refuse a run by the name and the step, never by another value: %s', (_, names, place, message) => {
    const held = new Map([
      ['channel', null],
      ['limit', null],
      ['set', 'a value of no concern'],
    ]);
    expect(refusalOf(['set', ...names], held, place)).toEqual({
      status: 409,
      message,
      code: 'variables_not_set',
      variables: names,
    });
  });

  it('name three of many and count the rest', () => {
    const names = ['a', 'b', 'c', 'd', 'e'];
    const refusal = refusalOf(names, new Map(names.map((name) => [name, null])));
    expect(refusal).toMatchObject({
      message: expect.stringMatching(/"c", which "Reads c" uses, and 2 more$/) as string,
      variables: names,
    });
  });

  it('are refused for this alone', () => {
    expect(isValueMissing(new DomainError('no', 409, { code: 'run_exists' }))).toBe(false);
    expect(isValueMissing(new Error('no'))).toBe(false);
  });
});
