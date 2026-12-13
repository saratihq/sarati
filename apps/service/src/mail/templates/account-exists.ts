import { render, type MailContent } from './letter';

/** How an account signs in, as its notice names it. */
export interface WaysIn {
  password: boolean;
  singleSignOn: boolean;
}

function signInWith(ways: WaysIn): string {
  if (ways.password && ways.singleSignOn) return 'Sign in with your password or with single sign-on.';
  if (ways.password) return 'Sign in with your password.';
  if (ways.singleSignOn) return 'Sign in with single sign-on.';
  return 'Sign in the way you did before.';
}

/** The email telling an address that tried to sign up that it already has an account, and how that account signs in; it links to sign-in, coming back to the invite the sign-up carried. */
export function accountExistsMail(mail: {
  ways: WaysIn;
  inviteToken: string | null;
  frontendUrl: string;
}): MailContent {
  const base = mail.frontendUrl.replace(/\/+$/, '');
  const forgotten = mail.ways.password
    ? ` If you have forgotten your password, reset it with a code sent here: ${base}/forgot-password`
    : '';
  return render(
    {
      subject: 'You already have a Sarati account',
      heading: 'You already have an account',
      paragraphs: [
        'Someone, perhaps you, tried to create a Sarati account with this email address. It already has one, so no new account was made.',
        signInWith(mail.ways),
      ],
      action: mail.inviteToken
        ? {
            label: 'Sign in and open the invite',
            url: `${base}/login?redirect_url=${encodeURIComponent(`/join/${mail.inviteToken}`)}`,
          }
        : { label: 'Sign in', url: `${base}/login` },
      note: `If this wasn't you, you can ignore this email: nothing changed.${forgotten}`,
    },
    mail.frontendUrl,
  );
}
