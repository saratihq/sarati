import type { WayIn } from '../../auth/ways-in';
import { render, type MailContent } from './letter';

const SIGN_IN_WITH: Record<WayIn, string> = {
  password: 'your password',
  google: 'Google',
  github: 'GitHub',
  oidc: 'single sign-on',
};

// Sent only where passwords are on and mail goes out, so a code can always set the first password.
function signInWith(ways: readonly WayIn[], as: string, setByCode: string): string {
  if (ways.length === 0) return `It has no way to sign in yet: set its password${setByCode}`;
  return `Sign in${as} with ${ways.map((way) => SIGN_IN_WITH[way]).join(' or with ')}.`;
}

/** The email telling an address that tried to sign up that its mailbox already has an account, the address that account holds when it is spelled otherwise, and how it signs in; it links to sign-in, coming back to the invite the sign-up carried. */
export function accountExistsMail(mail: {
  ways: readonly WayIn[];
  heldAs?: string | null;
  inviteToken: string | null;
  frontendUrl: string;
}): MailContent {
  const base = mail.frontendUrl.replace(/\/+$/, '');
  const as = mail.heldAs ? ` as ${mail.heldAs}` : '';
  const setByCode = `${mail.heldAs ? ` for ${mail.heldAs}` : ''} with a code sent here: ${base}/forgot-password`;
  const forgotten = mail.ways.includes('password')
    ? ` If you have forgotten your password, reset it${setByCode}`
    : '';
  return render(
    {
      subject: 'You already have a Sarati account',
      heading: 'You already have an account',
      paragraphs: [
        mail.heldAs
          ? `Someone, perhaps you, tried to create a Sarati account with this email address. Its mailbox already has one, as ${mail.heldAs}, so no new account was made.`
          : 'Someone, perhaps you, tried to create a Sarati account with this email address. It already has one, so no new account was made.',
        signInWith(mail.ways, as, setByCode),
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
