import {
  confirmPausedMail,
  passwordChangedMail,
  passwordResetCodeMail,
  resetUseProviderMail,
  signInPausedMail,
} from './password';

const FRONTEND_URL = 'https://sarati.example.com/';

const linksIn = (html: string): string[] => [...html.matchAll(/https?:\/\/[^"<\s]+/g)].map(([url]) => url);

describe('the password emails', () => {
  it('sets a reset code apart on its own line, never in the subject, and says how long it works', () => {
    const mail = passwordResetCodeMail({ code: '042917', validForS: 599, frontendUrl: FRONTEND_URL });
    expect(mail.subject).toBe('Your Sarati code');
    expect(mail.text).toMatch(/^042917$/m);
    expect(mail.html).toContain('>042917</p>');
    expect(mail.text).toContain('The code works for 9 minutes.');
    expect(mail.text).toContain('your password stays as it is');
    expect(linksIn(mail.html)).toEqual([]);
  });

  it('tells an account that signs in only through its identity provider that there is no password to reset, with no code', () => {
    const mail = resetUseProviderMail(FRONTEND_URL);
    expect(mail.text).toContain('has no password here, so there is nothing to reset');
    expect(mail.text).toContain('Sign in: https://sarati.example.com/login');
    expect(mail.text).not.toMatch(/\d{6}/);
  });

  it.each([
    ['reset', 'was just reset with a code sent to this address'],
    ['change', "was just changed from the account's settings"],
    ['set', 'A password was just added to your Sarati account'],
  ] as const)(
    'tells an account its password was %s, that other devices were signed out, and how to undo it',
    (how, what) => {
      const mail = passwordChangedMail({ how, frontendUrl: FRONTEND_URL });
      expect(mail.subject).toBe('Your Sarati password changed');
      expect(mail.text).toContain(what);
      expect(mail.text).toContain('Every other device signed in to the account was signed out.');
      expect(mail.text).toContain('Reset your password: https://sarati.example.com/forgot-password');
    },
  );

  it('tells an account its password sign-in is paused, for how long, and that a reset gets it in now', () => {
    const mail = signInPausedMail({ pausedForS: 3600, frontendUrl: FRONTEND_URL });
    expect(mail.subject).toBe('Sign-in to your Sarati account is paused');
    expect(mail.text).toContain('paused for 60 minutes');
    expect(mail.text).toContain('Devices already signed in stay signed in.');
    expect(mail.text).toContain('Reset your password: https://sarati.example.com/forgot-password');
  });

  const PAUSE = {
    provider: null,
    device: 'Chrome on macOS',
    signedInAt: new Date('2026-12-03T23:30:00Z'),
    pausedAt: new Date('2026-12-23T04:05:00Z'),
    pausedForS: 3600,
    quietForS: 86_400,
    frontendUrl: FRONTEND_URL,
  };

  it.each([
    ['password', 'wrong passwords'],
    ['code', 'wrong two-step verification codes'],
  ] as const)(
    'tells an account which signed-in device gave too many wrong ones of a %s, when, how to sign it out, and how long no other is emailed',
    (given, wrong) => {
      const mail = confirmPausedMail({ ...PAUSE, given });
      expect(mail.subject).toBe(`Too many ${wrong} on a device signed in to your Sarati account`);
      expect(mail.text).toContain(
        `Chrome on macOS, signed in to your Sarati account since December 3, 2026, gave too many ${wrong} on December 23, 2026 at 04:05 (dates in UTC). It can't confirm it's you for 60 minutes. Your other devices aren't affected.`,
      );
      expect(mail.text).toContain(
        `sign it out: open "Where you're signed in" and choose Sign out beside it, or Sign out of all other devices if you can't tell which one it is.\n\nSee where you're signed in: https://sarati.example.com/settings/security#sessions`,
      );
      expect(mail.text).toContain("For the next 24 hours we won't email you if this happens again");
      expect(mail.text).not.toContain('sign in to Sarati again');
    },
  );

  it.each([
    ['google', 'Google'],
    ['github', 'GitHub'],
    ['oidc', 'single sign-on'],
  ] as const)(
    'tells an account whose devices signed in with %s share the pause which gave the last wrong password, blaming it for no other',
    (provider, name) => {
      const mail = confirmPausedMail({ ...PAUSE, given: 'password', provider });
      expect(mail.subject).toBe(`Too many wrong passwords on devices signed in to Sarati with ${name}`);
      expect(mail.text).toContain(
        `Too many wrong passwords were given on devices signed in to your Sarati account with ${name}. The last came on December 23, 2026 at 04:05 (dates in UTC), from Chrome on macOS, signed in since December 3, 2026. For 60 minutes, your password can't confirm it's you on any of them. Other ways to confirm it's you still work, and devices signed in another way aren't affected.`,
      );
      expect(mail.text).toContain(
        `if you can't tell which one it is. Then sign that device out of ${name} too, or it can sign in to Sarati again.\n\nSee where`,
      );
      expect(confirmPausedMail({ ...PAUSE, given: 'password', provider, device: null }).text).toContain(
        '(dates in UTC), from a device signed in since December 3, 2026. For',
      );
    },
  );

  it('names no device it has no name for', () => {
    expect(confirmPausedMail({ ...PAUSE, given: 'code', device: null }).text).toContain(
      'A device signed in to your Sarati account since December 3, 2026 gave too many wrong',
    );
  });

  it('loads nothing remote and links only to FRONTEND_URL', () => {
    for (const mail of [
      passwordResetCodeMail({ code: '1', validForS: 600, frontendUrl: FRONTEND_URL }),
      resetUseProviderMail(FRONTEND_URL),
      passwordChangedMail({ how: 'change', frontendUrl: FRONTEND_URL }),
      signInPausedMail({ pausedForS: 3600, frontendUrl: FRONTEND_URL }),
      confirmPausedMail({ ...PAUSE, given: 'password' }),
    ]) {
      expect(mail.html).not.toMatch(/<img|<link|url\(|src=/i);
      expect(linksIn(mail.html).every((url) => url.startsWith('https://sarati.example.com/'))).toBe(true);
    }
  });
});
