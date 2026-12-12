import { breachRecheckDue } from './credentials';
import { BREACH_RECHECK_AFTER_MS } from './limits';

const NOW = new Date('2026-12-13T12:00:00Z');
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);

describe('breachRecheckDue', () => {
  it('rechecks a password never checked', () => {
    expect(breachRecheckDue({ passwordCheckedAt: null, updatedAt: ago(1_000) }, NOW)).toBe(true);
  });

  it('rechecks a password once its check is a week old, and not before', () => {
    const at = (checkedAgo: number) =>
      breachRecheckDue(
        { passwordCheckedAt: ago(checkedAgo), updatedAt: ago(BREACH_RECHECK_AFTER_MS * 2) },
        NOW,
      );
    expect(at(BREACH_RECHECK_AFTER_MS - 1)).toBe(false);
    expect(at(BREACH_RECHECK_AFTER_MS)).toBe(true);
  });

  it('rechecks a password the account changed after its last check, as a release without the check would', () => {
    expect(breachRecheckDue({ passwordCheckedAt: ago(60_000), updatedAt: ago(1_000) }, NOW)).toBe(true);
    expect(breachRecheckDue({ passwordCheckedAt: ago(1_000), updatedAt: ago(60_000) }, NOW)).toBe(false);
    expect(breachRecheckDue({ passwordCheckedAt: ago(1_000), updatedAt: null }, NOW)).toBe(false);
  });
});
