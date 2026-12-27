import { heldVariables, withVariables } from './run-names';
import { listScope, LoopsBegun, requestKey, routeHeld, type TakenOver } from './taken-over';

const taken = (rest: Partial<TakenOver> = {}): TakenOver => ({
  ...{ runs: ['u:old'], ops: {}, routes: {}, steps: {}, begun: {} },
  ...rest,
});

describe('what a run takes over from the one it goes on from', () => {
  it('is the key of a request that got no answer, for the same request alone', () => {
    const request = { key: 'u:old:mail', fields: 'as before' };
    const keyOf = (over: TakenOver | undefined, fields: string): string =>
      requestKey(over, 'mail', 'u:new:mail', () => fields);
    const unanswered = taken({ begun: { mail: { kind: 'action', sent: 'unanswered', request } } });
    expect(keyOf(unanswered, 'as before')).toBe('u:old:mail');
    expect(keyOf(unanswered, 'changed')).toBe('u:new:mail');
    for (const sent of ['refused', 'nothing', null] as const) {
      expect(keyOf(taken({ begun: { mail: { kind: 'action', sent, request } } }), 'as before')).toBe(
        'u:new:mail',
      );
    }
    expect(keyOf(undefined, 'as before')).toBe('u:new:mail');
  });

  it('is the variables a loop that had begun made its list with, and no other loop', () => {
    const begun = new LoopsBegun();
    begun.add('each', withVariables({}, { who: 'Ada' }));
    const over = taken({ loops: begun.loops, vars: begun.vars });
    const today = withVariables({ trigger: 1 }, { who: 'Nina' });
    expect(heldVariables(listScope(over, 'each', today))).toEqual({ who: 'Ada' });
    expect(listScope(over, 'each', today)).toMatchObject({ trigger: 1 });
    expect(listScope(over, 'other', today)).toBe(today);
    expect(listScope(undefined, 'each', today)).toBe(today);
  });

  it('is nothing for a step named like what every object has', () => {
    expect(routeHeld(taken({ held: {} }), 'constructor')).toBeUndefined();
  });
});
