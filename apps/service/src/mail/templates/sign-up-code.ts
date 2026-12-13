import { lifetime, render, type MailContent } from './letter';

/** The email carrying the code that confirms a new account's address; the code is never in the subject. */
export function signUpCodeMail(mail: { code: string; validForS: number; frontendUrl: string }): MailContent {
  return render(
    {
      subject: 'Your Sarati code',
      heading: 'Confirm your email',
      paragraphs: ['Enter this code to finish creating your Sarati account.'],
      code: mail.code,
      note: `The code works for ${lifetime(mail.validForS)}. If you didn't try to create an account, you can ignore this email: nothing is created without the code.`,
    },
    mail.frontendUrl,
  );
}
