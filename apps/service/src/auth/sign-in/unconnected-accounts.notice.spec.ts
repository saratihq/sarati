import { madeByClerkNotices } from './unconnected-accounts.notice';

describe('the boot notice for accounts Clerk made', () => {
  const RESET = { passwords: true, resetCodes: true };
  const NO_MAIL = { passwords: true, resetCodes: false };
  const NO_PASSWORDS = { passwords: false, resetCodes: false };

  it('says nothing while there are none', () => {
    expect(madeByClerkNotices({ reachable: 0, placeholders: 0 }, RESET)).toEqual([]);
  });

  it('sends one at a real address to Forgot password where reset codes go out, and to sarati-set-password where they do not', () => {
    expect(madeByClerkNotices({ reachable: 1, placeholders: 0 }, RESET)).toEqual([
      '1 account Clerk made has no password and no other way in — its owner gets one with Forgot password on the sign-in page.',
    ]);
    expect(madeByClerkNotices({ reachable: 2, placeholders: 0 }, NO_MAIL)).toEqual([
      "2 accounts Clerk made have no password and no other way in — set each one with sarati-set-password and the account's address.",
    ]);
    expect(madeByClerkNotices({ reachable: 1, placeholders: 0 }, NO_PASSWORDS)).toEqual([
      "1 account Clerk made has no password and no other way in — set LOCAL_AUTH_ENABLED=true, then set one with sarati-set-password and the account's address.",
    ]);
  });

  it('always sends one at a placeholder address to sarati-set-password, which then signs it in at that address', () => {
    for (const ways of [RESET, NO_MAIL]) {
      expect(madeByClerkNotices({ reachable: 0, placeholders: 1 }, ways)).toEqual([
        '1 account Clerk made holds a placeholder address ending in @users.clerk.local, which receives no mail — set its password with sarati-set-password and that address, which then stays its sign-in address.',
      ]);
    }
    expect(madeByClerkNotices({ reachable: 3, placeholders: 2 }, NO_PASSWORDS)).toEqual([
      expect.stringMatching(/^3 accounts Clerk made have no password .* set LOCAL_AUTH_ENABLED=true, then /),
      '2 accounts Clerk made hold a placeholder address ending in @users.clerk.local, which receives no mail — set LOCAL_AUTH_ENABLED=true, then set each password with sarati-set-password and that address, which then stays their sign-in address.',
    ]);
  });
});
