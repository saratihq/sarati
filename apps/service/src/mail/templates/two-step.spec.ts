import {
  backupCodesRegeneratedMail,
  twoStepDisabledMail,
  twoStepEnabledMail,
  twoStepPausedMail,
} from './two-step';

const FRONTEND_URL = 'https://sarati.example.com/';

const linksIn = (html: string): string[] => [
  ...new Set([...html.matchAll(/https?:\/\/[^"<\s]+/g)].map(([url]) => url)),
];

describe('the two-step verification emails', () => {
  it('says two-step is on, that other devices were signed out, and who can undo it for someone locked out', () => {
    const mail = twoStepEnabledMail(FRONTEND_URL);
    expect(mail.subject).toBe('Two-step verification is on for your Sarati account');
    expect(mail.text).toContain('Every other device signed in to the account was signed out.');
    expect(mail.text).toContain('sarati-reset-two-step');
    expect(linksIn(mail.html)).toEqual(['https://sarati.example.com/settings/security#two-step']);
  });

  it.each([
    ['user', "from the account's settings"],
    ['operator', 'Whoever runs this Sarati turned off two-step verification for your account'],
  ] as const)(
    'says who turned two-step off when the %s did, and that backup codes no longer work',
    (by, who) => {
      const mail = twoStepDisabledMail({ by, frontendUrl: FRONTEND_URL });
      expect(mail.subject).toBe('Two-step verification is off for your Sarati account');
      expect(mail.text).toContain(who);
      expect(mail.text).toContain('your backup codes no longer work');
      expect(mail.text).toContain("If this wasn't you, reset your password now");
    },
  );

  it('says the old backup codes no longer work, and never carries a code', () => {
    const mail = backupCodesRegeneratedMail(FRONTEND_URL);
    expect(mail.text).toContain('the old ones no longer work');
    expect(mail.text).not.toMatch(/[A-Z2-7]{4}-[A-Z2-7]{4}/);
  });

  it('says how long codes are refused, and that whoever tried them got past the first way in', () => {
    const mail = twoStepPausedMail({ pausedForS: 3600, frontendUrl: FRONTEND_URL });
    expect(mail.subject).toBe('Two-step verification for your Sarati account is paused');
    expect(mail.text).toContain('no code is accepted for 60 minutes');
    expect(mail.text).toContain('got past your password or another way you sign in');
    expect(linksIn(mail.html)).toEqual(['https://sarati.example.com/forgot-password']);
  });
});
