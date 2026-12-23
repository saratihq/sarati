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

  it.each([
    ['password', 'wrong passwords'],
    ['code', 'wrong two-step verification codes'],
  ] as const)(
    'tells an account a signed-in device gave too many wrong ones of a %s, that only it is paused, and where to end it',
    (given, wrong) => {
      const mail = confirmPausedMail({ given, pausedForS: 3600, frontendUrl: FRONTEND_URL });
      expect(mail.subject).toBe(`Too many ${wrong} on a device signed in to your Sarati account`);
      expect(mail.text).toContain(
        "that device can't confirm it's you for 60 minutes. Your other devices aren't affected.",
      );
      expect(mail.text).toContain(
        "See where you're signed in: https://sarati.example.com/settings/security#sessions",
      );
    },
  );

  it('loads nothing remote and links only to FRONTEND_URL', () => {
    for (const mail of [
      passwordResetCodeMail({ code: '1', validForS: 600, frontendUrl: FRONTEND_URL }),
      resetUseProviderMail(FRONTEND_URL),
      passwordChangedMail({ how: 'change', frontendUrl: FRONTEND_URL }),
      signInPausedMail({ pausedForS: 3600, frontendUrl: FRONTEND_URL }),
      confirmPausedMail({ given: 'password', pausedForS: 3600, frontendUrl: FRONTEND_URL }),
    ]) {
      expect(mail.html).not.toMatch(/<img|<link|url\(|src=/i);
      expect(linksIn(mail.html).every((url) => url.startsWith('https://sarati.example.com/'))).toBe(true);
    }
  });
});
