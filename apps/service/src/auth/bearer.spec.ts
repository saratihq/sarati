import { bearerToken } from './bearer';

describe('bearerToken', () => {
  it.each([
    ['Bearer ork_abc', 'ork_abc'],
    ['bearer ork_abc', 'ork_abc'],
    ['BeArEr ork_abc', 'ork_abc'],
    ['Bearer   ork_abc', 'ork_abc'],
    ['Bearer \t ork_abc', 'ork_abc'],
    ['Bearer eyJh.eyJz.c2ln', 'eyJh.eyJz.c2ln'],
    ['Bearer a-b_c.d~e+f/g==', 'a-b_c.d~e+f/g=='],
  ])('reads %j as %j', (header, token) => {
    expect(bearerToken(header)).toBe(token);
  });

  it.each([
    undefined,
    '',
    'Bearer',
    'Bearer ',
    'Bearerork_abc',
    'Bearerx ork_abc',
    ' Bearer ork_abc',
    'Bearer ork abc',
    'Bearer ork_abc,realm=x',
    'Bearer =abc',
    'Bearer ab=c',
    'Basic dXNlcjpwYXNz',
  ])('refuses %j', (header) => {
    expect(bearerToken(header)).toBeNull();
  });
});
