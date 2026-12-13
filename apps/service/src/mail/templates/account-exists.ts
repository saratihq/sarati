import type { WayIn } from '../../auth/ways-in';
import { render, type MailContent } from './letter';

const SIGN_IN_WITH: Record<WayIn, string> = {
  password: 'your password',
  google: 'Google',
  github: 'GitHub',
  oidc: 'single sign-on',
};

function signInWith(ways: readonly WayIn[]): string {
  if (ways.length === 0) return 'Sign in the way you did before.';
  return `Sign in with ${ways.map((way) => SIGN_IN_WITH[way]).join(' or with ')}.`;
}

/** The email telling an address that tried to sign up that it already has an account, and how that account signs in; it links to sign-in, coming back to the invite the sign-up carried. */
export function accountExistsMail(mail: {
  ways: readonly WayIn[];
  inviteToken: string | null;
  frontendUrl: string;
}): MailContent {
  const base = mail.frontendUrl.replace(/\/+$/, '');
  const forgotten = mail.ways.includes('password')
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
