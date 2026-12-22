import { accountRefFields, accountRefText } from './account-ref';
import { resolveReferences } from './reference-resolver';

describe('{{$account…}}', () => {
  it('finds every account reference, nested or embedded, and the field each reads', () => {
    expect(
      accountRefFields({
        to: '{{$account.email}}',
        nested: [{ text: 'Hi {{ $account.name }}, from {{step.out}}' }],
        bare: '{{$account}}',
        other: '{{$accounts.email}} {{$auth.token}}',
      }),
    ).toEqual(['email', 'name', '']);
  });

  it('fills each with the account value, leaving everything else as it was', () => {
    const filled = resolveReferences(
      {
        to: '{{$account.email}}',
        note: 'Hi {{ $account.name }}, see {{step.out}}',
        key: '{{$auth.key}}',
        count: 3,
      },
      { step: { out: 'this' } },
      undefined,
      undefined,
      (field) => ({ email: 'me@e2e.local', name: 'Me' })[field] ?? 'unknown',
    );
    expect(filled).toEqual({ to: 'me@e2e.local', note: 'Hi Me, see this', key: '{{$auth.key}}', count: 3 });
  });

  it('fills in one pass: what a step or the account puts in is text, whatever it holds', () => {
    const text = '{{$account.email}} {{step.out}}';
    const filled = resolveReferences(
      {
        whole: '{{step.text}}',
        beside: '{{$account.name}}: {{step.text}}',
        halves: '{{step.open}}account.email}}',
      },
      { step: { out: 'this', text, open: '{{$' } },
      undefined,
      undefined,
      (field) => (field === 'name' ? 'Me {{step.out}}' : 'me@e2e.local'),
    );
    expect(filled).toEqual({
      whole: text,
      beside: `Me {{step.out}}: ${text}`,
      halves: '{{$account.email}}',
    });
  });

  it('stays as it is written until the account is known', () => {
    expect(resolveReferences({ to: '{{$account.email}}', cc: 'x {{$account.email}}' }, {})).toEqual({
      to: '{{$account.email}}',
      cc: 'x {{$account.email}}',
    });
  });

  it('reads back in messages the way it is written', () => {
    expect(accountRefText('email')).toBe('{{$account.email}}');
    expect(accountRefText('')).toBe('{{$account}}');
  });
});
