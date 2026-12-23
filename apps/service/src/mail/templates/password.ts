import type { SignInProviderId } from '../../config/sign-in-providers';
import { lifetime, render, type MailContent } from './letter';
import { NAMED } from './sign-in-method';

/** How a password came to change, as its notice explains it. */
export type PasswordChange = 'reset' | 'change' | 'set';

const base = (frontendUrl: string): string => frontendUrl.replace(/\/+$/, '');

const resetAction = (frontendUrl: string) => ({
  label: 'Reset your password',
  url: `${base(frontendUrl)}/forgot-password`,
});

const CHANGED: Record<PasswordChange, { heading: string; what: string }> = {
  reset: {
    heading: 'Your password was reset',
    what: 'The password for your Sarati account was just reset with a code sent to this address.',
  },
  change: {
    heading: 'Your password was changed',
    what: "The password for your Sarati account was just changed from the account's settings.",
  },
  set: {
    heading: 'Your account now has a password',
    what: "A password was just added to your Sarati account from the account's settings, so it can now also sign in with this address and that password.",
  },
};

/** The email carrying the code that lets an address choose a new password; the code is never in the subject. */
export function passwordResetCodeMail(mail: {
  code: string;
  validForS: number;
  frontendUrl: string;
}): MailContent {
  return render(
    {
      subject: 'Your Sarati code',
      heading: 'Reset your password',
      paragraphs: ['Enter this code to choose a new password for your Sarati account.'],
      code: mail.code,
      note: `The code works for ${lifetime(mail.validForS)}. If you didn't ask to reset your password, you can ignore this email: your password stays as it is.`,
    },
    mail.frontendUrl,
  );
}

/** The email answering a reset asked for an account that signs in only through this instance's identity provider, which keeps that the only way in. */
export function resetUseProviderMail(frontendUrl: string): MailContent {
  return render(
    {
      subject: 'How to sign in to Sarati',
      heading: 'Sign in with single sign-on',
      paragraphs: [
        'Someone, perhaps you, asked to reset the password for the Sarati account with this email address.',
        "That account signs in through your organization's identity provider and has no password here, so there is nothing to reset. Sign in with single sign-on instead.",
      ],
      action: { label: 'Sign in', url: `${base(frontendUrl)}/login` },
      note: "If you can't sign in there, ask whoever runs your organization's sign-in. If this wasn't you, you can ignore this email: nothing changed.",
    },
    frontendUrl,
  );
}

/** The email telling an account its password changed, and that every other device it was signed in on was signed out. */
export function passwordChangedMail(mail: { how: PasswordChange; frontendUrl: string }): MailContent {
  const { heading, what } = CHANGED[mail.how];
  return render(
    {
      subject: 'Your Sarati password changed',
      heading,
      paragraphs: [what, 'Every other device signed in to the account was signed out.'],
      action: resetAction(mail.frontendUrl),
      note: "If this was you, there's nothing more to do. If it wasn't, reset your password now: that signs out whoever changed it.",
    },
    mail.frontendUrl,
  );
}

/** The email telling an account that signing in with its password is paused after too many wrong ones, and how to get in now. */
export function signInPausedMail(mail: { pausedForS: number; frontendUrl: string }): MailContent {
  return render(
    {
      subject: 'Sign-in to your Sarati account is paused',
      heading: 'Password sign-in is paused',
      paragraphs: [
        `Too many wrong passwords were tried for your Sarati account, so signing in with its password is paused for ${lifetime(mail.pausedForS)}. Devices already signed in stay signed in.`,
        'To get in now, reset your password with a code sent to this address.',
      ],
      action: resetAction(mail.frontendUrl),
      note: "If this wasn't you, someone may be guessing your password. The pause stops them; resetting your password to a new, long one keeps them out.",
    },
    mail.frontendUrl,
  );
}

const MOMENT = new Intl.DateTimeFormat('en-US', {
  dateStyle: 'long',
  timeStyle: 'short',
  hourCycle: 'h23',
  timeZone: 'UTC',
});
const DAY = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' });

/** The email telling an account which of its signed-in devices gave too many wrong passwords or codes, or the last of them where devices signed in with `provider` are counted together, and when, so it can't confirm it's them for a while: the one sign the account gets that a session is in other hands. */
export function confirmPausedMail(mail: {
  given: 'password' | 'code';
  /** The provider whose every signed-in device the pause holds on, or null for that device alone. */
  provider: SignInProviderId | null;
  /** The device by name, or null when it has none known here. */
  device: string | null;
  signedInAt: Date;
  pausedAt: Date;
  pausedForS: number;
  /** How long no further pause is emailed. */
  quietForS: number;
  frontendUrl: string;
}): MailContent {
  const wrong = mail.given === 'password' ? 'wrong passwords' : 'wrong two-step verification codes';
  const since = `signed in to your Sarati account since ${DAY.format(mail.signedInAt)}`;
  const at = `${MOMENT.format(mail.pausedAt)} (dates in UTC)`;
  const paused = lifetime(mail.pausedForS);
  const through = mail.provider && NAMED[mail.provider].within;
  const told = through
    ? {
        subject: `Too many wrong passwords on devices signed in to Sarati with ${through}`,
        heading: `Too many wrong passwords on devices signed in with ${through}`,
        what: `Too many wrong passwords were given on devices signed in to your Sarati account with ${through}. The last came on ${at}, from ${mail.device ? `${mail.device},` : 'a device'} signed in since ${DAY.format(mail.signedInAt)}. For ${paused}, your password can't confirm it's you on any of them. Other ways to confirm it's you still work, and devices signed in another way aren't affected.`,
      }
    : {
        subject: `Too many ${wrong} on a device signed in to your Sarati account`,
        heading: `Too many ${wrong} on one of your devices`,
        what: `${mail.device ? `${mail.device}, ${since}, gave` : `A device ${since} gave`} too many ${wrong} on ${at}. It can't confirm it's you for ${paused}. Your other devices aren't affected.`,
      };
  return render(
    {
      subject: told.subject,
      heading: told.heading,
      paragraphs: [
        told.what,
        `If this wasn't you, sign it out: open "Where you're signed in" and choose Sign out beside it, or Sign out of all other devices if you can't tell which one it is.${through ? ` Then sign that device out of ${through} too, or it can sign in to Sarati again.` : ''}`,
      ],
      action: {
        label: "See where you're signed in",
        url: `${base(mail.frontendUrl)}/settings/security#sessions`,
      },
      note: `If you can't, whoever runs this Sarati can sign every device out for you. For the next ${mail.quietForS / 3600} hours we won't email you if this happens again, on this device or another.`,
    },
    mail.frontendUrl,
  );
}
