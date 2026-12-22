import { lintDataRefs } from '../compiler/ref-lint';
import { accountRefFields } from './account-ref';
import { findReferences, replaceReferences } from './reference-scan';
import { resolveReference } from './reference-resolver';

const found = (text: string) => [...findReferences(text)].map(({ start, end }) => text.slice(start, end));

describe('findReferences', () => {
  it.each([
    ['{{a}}', ['{{a}}']],
    ['x {{ a.b }} y {{c}}z', ['{{ a.b }}', '{{c}}']],
    ['{{ }}', ['{{ }}']],
    ['{{\na\n}}', ['{{\na\n}}']],
    ['{{{a}}', ['{{{a}}']],
    ['{{{a}}}', ['{{{a}}']],
    ['{{a {{b}}', ['{{a {{b}}']],
    ['{{a} {{b}}', ['{{b}}']],
    ['{{a}b}} {{c}}', ['{{c}}']],
    ['{{}}', []],
    ['{{}}}}', []],
    ['{ {a}}', []],
    ['{{a', []],
    ['a}}', []],
    ['', []],
  ])('in %j finds %j', (text, references) => {
    expect(found(text)).toEqual(references);
  });

  it('gives what stands between the braces as written, spaces included', () => {
    expect([...findReferences('{{ a }}')]).toEqual([{ start: 0, end: 7, content: ' a ' }]);
  });

  it('replaces each where it stands, and leaves the rest of the text as it was', () => {
    expect(replaceReferences('$& {{a}}{{b}} {{', findReferences('$& {{a}}{{b}} {{'), () => '$1')).toBe(
      '$& $1$1 {{',
    );
  });
});

describe('an account reference', () => {
  it.each([
    ['{{$account}}', ['']],
    ['{{$account.}}', ['']],
    ['{{ $account . email }}', ['email']],
    ['{{\n$account\n}}', ['']],
    ['{{$accounts.email}}', []],
    ['{{$account email}}', []],
    ['{{a.$account.email}}', []],
    ['{{{$account.email}}', ['email']],
    ['{{a {{$account.email}}', ['email']],
    ['{{$account x {{$account.id}}', ['id']],
    ['{{$account. {{$account.id}}', ['{{$account.id']],
  ])('in %j reads %j', (text, fields) => {
    expect(accountRefFields(text)).toEqual(fields);
  });

  it('starts at the first braces its name follows', () => {
    const text = '{{$x {{$account.email}}!';
    expect(resolveReference(text, {}, undefined, undefined, (field) => `<${field}>`)).toBe('{{$x <email>!');
  });
});

describe('a long field', () => {
  const long = {
    'braces, then spaces': `{{${' '.repeat(3_000)}`,
    'an account field, then spaces': `{{$account.${' '.repeat(3_000)}`,
    'opening braces': '{{'.repeat(40_000),
    'opening braces, closed at the end': `${'{{'.repeat(40_000)} }}`,
  };

  it.each(Object.entries(long))('of %s is read as any other', (_what, text) => {
    const started = Date.now();
    const step = { id: 'step', name: 'Step', node_type: 'gmail:send', parameters: { text } };
    try {
      expect(resolveReference(text, {}, undefined, undefined, () => '')).toBe(text);
    } catch (err) {
      expect((err as Error).message).toContain('points at unknown step');
    }
    expect(accountRefFields(text)).toEqual([]);
    expect(lintDataRefs({ nodes: [step] })).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
