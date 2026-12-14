import { lifetime, render, type MailContent } from './letter';

/** Who turned an account's two-step verification off, as its notice explains it: the account itself, or whoever runs this Sarati. */
export type TwoStepOffBy = 'user' | 'operator';

const base = (frontendUrl: string): string => frontendUrl.replace(/\/+$/, '');

const reviewAction = (frontendUrl: string) => ({
  label: 'Review your two-step verification',
  url: `${base(frontendUrl)}/settings/security#two-step`,
});

/** The email telling an account that signing in now also asks for a code from its authenticator app, and that its other devices were signed out. */
export function twoStepEnabledMail(frontendUrl: string): MailContent {
  return render(
    {
      subject: 'Two-step verification is on for your Sarati account',
      heading: 'Two-step verification is on',
      paragraphs: [
        'Signing in to your Sarati account now also asks for a code from your authenticator app, or one of your backup codes.',
        'Every other device signed in to the account was signed out.',
      ],
      action: reviewAction(frontendUrl),
      note: "If this wasn't you, someone signed in to your account can now keep you out of it: ask whoever runs this Sarati to turn two-step verification off for you with sarati-reset-two-step, then reset your password.",
    },
    frontendUrl,
  );
}

/** The email telling an account that signing in no longer asks for a code, and who turned that off. */
export function twoStepDisabledMail(mail: { by: TwoStepOffBy; frontendUrl: string }): MailContent {
  const who =
    mail.by === 'operator'
      ? 'Whoever runs this Sarati turned off two-step verification for your account, and every device signed in to it was signed out.'
      : "Two-step verification was turned off for your Sarati account from the account's settings.";
  return render(
    {
      subject: 'Two-step verification is off for your Sarati account',
      heading: 'Two-step verification is off',
      paragraphs: [
        who,
        'Signing in no longer asks for a code from your authenticator app, and your backup codes no longer work.',
      ],
      action: reviewAction(mail.frontendUrl),
      note: "If this wasn't you, reset your password now, then turn two-step verification on again.",
    },
    mail.frontendUrl,
  );
}

/** The email telling an account that it has new backup codes and its old ones no longer work. */
export function backupCodesRegeneratedMail(frontendUrl: string): MailContent {
  return render(
    {
      subject: 'New backup codes for your Sarati account',
      heading: 'You have new backup codes',
      paragraphs: ['New backup codes were made for your Sarati account, and the old ones no longer work.'],
      action: reviewAction(frontendUrl),
      note: "If this wasn't you, someone signed in to your account has them: sign out the devices you don't recognise, make new backup codes, and reset your password.",
    },
    frontendUrl,
  );
}

/** The email telling an account that too many wrong codes paused its two-step verification, and that whoever typed them got past its first way in. */
export function twoStepPausedMail(mail: { pausedForS: number; frontendUrl: string }): MailContent {
  return render(
    {
      subject: 'Two-step verification for your Sarati account is paused',
      heading: 'Too many wrong codes',
      paragraphs: [
        `Too many wrong two-step verification codes were tried for your Sarati account, so no code is accepted for ${lifetime(mail.pausedForS)}. Devices already signed in stay signed in.`,
        'Whoever tried them got past your password or another way you sign in.',
      ],
      action: { label: 'Reset your password', url: `${base(mail.frontendUrl)}/forgot-password` },
      note: "If this wasn't you, reset your password to a new, long one now, and change the password of any account you sign in to Sarati with.",
    },
    mail.frontendUrl,
  );
}
