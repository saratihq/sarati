import { ActionError } from '@sarati/actions-sdk';

import { DomainError } from '../common/domain-error';
import {
  credentialRefusal,
  pastedKeyIn,
  REASON_KEY_REFUSED,
  REASON_KEY_UNREADABLE,
  refusedKeyIn,
  refusedKeyMark,
  storedRefusedKey,
} from './refused-key';

const row = { auth_type: 'token', status: 'failed', status_reason: REASON_KEY_REFUSED, key_revision: 3 };

describe('a refused key', () => {
  it('is told from an unreadable one, a working one and a sign-in', () => {
    expect(pastedKeyIn(row)).toEqual({ revision: 3, trouble: 'refused' });
    expect(pastedKeyIn({ ...row, status_reason: REASON_KEY_UNREADABLE })).toMatchObject({
      trouble: 'unreadable',
    });
    expect(pastedKeyIn({ ...row, status: 'active' })).toEqual({ revision: 3, trouble: null });
    for (const auth_type of ['oauth2', 'managed']) expect(pastedKeyIn({ ...row, auth_type })).toBeUndefined();
  });

  it('is an answer 401 of the app alone, however it is wrapped', () => {
    const answered = (status: number) =>
      new ActionError({ message: `HTTP ${status}: Bad credentials.`, code: 'http_error', status });
    const wrapped = new Error('github.list_issues failed', {
      cause: new Error('again', { cause: answered(401) }),
    });
    expect(credentialRefusal(wrapped)).toBe('HTTP 401: Bad credentials');
    expect(credentialRefusal(answered(403))).toBeNull();
    expect(credentialRefusal(new DomainError('Not signed in', 401))).toBeNull();
    expect(credentialRefusal('HTTP 401')).toBeNull();
  });

  it('is read back from what was stored of it, and nothing else is', () => {
    const mark = refusedKeyMark('c1', 3, 'refused', 'HTTP 401');
    expect(storedRefusedKey(JSON.parse(JSON.stringify(mark)))).toEqual(mark);
    expect(refusedKeyIn(new DomainError('refused', 422, { refused_key: mark }))).toEqual(mark);
    for (const other of [null, 'c1', {}, { ...mark, trouble: 'other' }, { ...mark, key_revision: '3' }]) {
      expect(storedRefusedKey(other)).toBeNull();
    }
    expect(refusedKeyIn(new DomainError('refused', 422))).toBeNull();
    expect(refusedKeyIn(undefined)).toBeNull();
  });
});
