import { bearerToken, readBearer } from './bearer';

describe('readBearer', () => {
  it.each([
    ['Bearer ork_abc', 'ork_abc'],
    ['bearer ork_abc', 'ork_abc'],
    ['BeArEr ork_abc', 'ork_abc'],
    ['Bearer   ork_abc', 'ork_abc'],
    ['Bearer \t ork_abc', 'ork_abc'],
    ['Bearer eyJh.eyJz.c2ln', 'eyJh.eyJz.c2ln'],
    ['Bearer a-b_c.d~e+f/g==', 'a-b_c.d~e+f/g=='],
  ])('reads %j as the token %j', (header, token) => {
    expect(readBearer(header)).toEqual({ kind: 'token', token });
  });

  it.each([
    undefined,
    '',
    'Bearer',
    'Bearer ',
    'Bearer \t ',
    'Bearerork_abc',
    'Bearerx ork_abc',
    ' Bearer ork_abc',
    'Basic dXNlcjpwYXNz',
  ])('reads %j as no Bearer credential', (header) => {
    expect(readBearer(header)).toEqual({ kind: 'absent' });
  });

  it.each([
    'Bearer ork abc',
    'bearer ork abc',
    'Bearer ork_abc ',
    'Bearer ork_abc,realm=x',
    'Bearer =abc',
    'Bearer ab=c',
    'Bearer abc%20def',
  ])('reads %j as a Bearer credential that is not token68', (header) => {
    expect(readBearer(header)).toEqual({ kind: 'malformed' });
  });
});

describe('bearerToken', () => {
  it('is the token of a well-formed Bearer credential, and null for a malformed or absent one', () => {
    expect([bearerToken('bearer ork_abc'), bearerToken('Bearer ork abc'), bearerToken('Basic x')]).toEqual([
      'ork_abc',
      null,
      null,
    ]);
  });
});
