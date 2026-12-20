import { lifetime, render, type MailContent } from './letter';

/** The email carrying the code that confirms an account's new address, or, `confirming`, the address it already has, sent to that address; the code is never in the subject. */
export function emailChangeCodeMail(mail: {
  code: string;
  validForS: number;
  frontendUrl: string;
  confirming: boolean;
}): MailContent {
  return render(
    {
      subject: 'Your Sarati code',
      heading: mail.confirming ? 'Confirm your email' : 'Confirm your new email',
      paragraphs: [
        mail.confirming
          ? 'Enter this code in Sarati to confirm this address on your account.'
          : 'Enter this code in Sarati to sign in to your account with this address from now on.',
      ],
      code: mail.code,
      note: `The code works for ${lifetime(mail.validForS)}. If you didn't ask to use this address for a Sarati account, you can ignore this email: nothing changes without the code.`,
    },
    mail.frontendUrl,
  );
}

/** `address` as a notice shows it: its first character and its domain. */
export function maskedAddress(address: string): string {
  const at = address.lastIndexOf('@');
  const first = Array.from(address.slice(0, at))[0] ?? '';
  return `${first}***${address.slice(at)}`;
}

/** The email telling an account's old address that the account signs in with another one now, shown masked, and what to do if that wasn't its holder. */
export function emailChangedMail(mail: { newAddress: string; frontendUrl: string }): MailContent {
  return render(
    {
      subject: 'Your Sarati sign-in email changed',
      heading: 'Your sign-in email changed',
      paragraphs: [
        `Your Sarati account now signs in with ${maskedAddress(mail.newAddress)} instead of this address, so this address no longer reaches it.`,
        'Devices already signed in to the account stay signed in.',
      ],
      note: "If this was you, there's nothing more to do. If it wasn't, someone else may have your account: ask whoever runs this Sarati to help you get it back.",
    },
    mail.frontendUrl,
  );
}
