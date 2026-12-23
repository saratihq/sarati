import type { SignInProviderId } from '../../config/sign-in-providers';
import { render, supplied, type MailContent } from './letter';

/** What each provider is called at the start of a sentence, and within one. */
export const NAMED: Record<SignInProviderId, { title: string; within: string }> = {
  google: { title: 'Google', within: 'Google' },
  github: { title: 'GitHub', within: 'GitHub' },
  oidc: { title: 'Single sign-on', within: 'single sign-on' },
};

function reviewAction(frontendUrl: string): { label: string; url: string } {
  return { label: 'Review how you sign in', url: `${frontendUrl.replace(/\/+$/, '')}/settings/security` };
}

/** The email telling an account that a provider now signs in to it, as which of the provider's accounts, and what to do if that wasn't its holder. */
export function methodConnectedMail(mail: {
  provider: SignInProviderId;
  as: string | null;
  frontendUrl: string;
}): MailContent {
  const { title, within } = NAMED[mail.provider];
  const as = mail.as ? ` as ${supplied(mail.as)}` : '';
  return render(
    {
      subject: `${title} was connected to your Sarati account`,
      heading: `${title} connected`,
      paragraphs: [`You can now sign in to Sarati with ${within}${as}.`],
      action: reviewAction(mail.frontendUrl),
      note: "If this wasn't you, sign in, disconnect it in Settings, and sign out the devices you don't recognise.",
    },
    mail.frontendUrl,
  );
}

/** The email telling an account that a provider no longer signs in to it, and that the other devices it signed in were signed out. */
export function methodDisconnectedMail(mail: {
  provider: SignInProviderId;
  frontendUrl: string;
}): MailContent {
  const { title, within } = NAMED[mail.provider];
  return render(
    {
      subject: `${title} was disconnected from your Sarati account`,
      heading: `${title} disconnected`,
      paragraphs: [
        `You can no longer sign in to Sarati with ${within}, and the other devices signed in with it were signed out.`,
      ],
      action: reviewAction(mail.frontendUrl),
      note: "If this wasn't you, sign in, connect it again in Settings, and sign out the devices you don't recognise.",
    },
    mail.frontendUrl,
  );
}
