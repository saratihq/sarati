import { render, supplied, suppliedName, type MailContent } from './letter';

const EXPIRY_DATE = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' });

/** What an invite email says. */
export interface InviteMail {
  orgName: string;
  inviterName: string;
  role: string;
  token: string;
  expiresAt: Date;
  frontendUrl: string;
}

/** The email inviting someone into an organization, its link built from FRONTEND_URL alone. */
export function inviteMail(invite: InviteMail): MailContent {
  const org = suppliedName(invite.orgName);
  const inviter = suppliedName(invite.inviterName) || 'A teammate';
  const role = invite.role === 'member' ? 'a member' : `an ${invite.role}`;
  const base = invite.frontendUrl.replace(/\/+$/, '');
  return render(
    {
      subject: `Join ${supplied(invite.orgName)} on Sarati`,
      heading: `Join ${org} on Sarati`,
      paragraphs: [
        `${inviter} invited you to join ${org} on Sarati as ${role}.`,
        'Open the invite to sign in, or to create your account with this email address.',
      ],
      action: { label: 'Open the invite', url: `${base}/join/${invite.token}` },
      note: `The invite admits only this email address, works once and expires on ${EXPIRY_DATE.format(invite.expiresAt)} (UTC). If you weren't expecting it, you can ignore this email.`,
    },
    invite.frontendUrl,
  );
}
