import { inviteMail } from './invite';
import { testMail } from './test-mail';

const INVITE = {
  orgName: 'Acme',
  inviterName: 'Pat Lee',
  role: 'admin',
  token: 'a1b2c3',
  expiresAt: new Date('2026-12-26T10:00:00Z'),
  frontendUrl: 'https://sarati.example.com/',
};

describe('the invite email', () => {
  it('names the org, the inviter, the role and the expiry, and links to the invite on FRONTEND_URL', () => {
    const mail = inviteMail(INVITE);
    expect(mail.subject).toBe('Join Acme on Sarati');
    expect(mail.text).toContain('Pat Lee invited you to join Acme on Sarati as an admin.');
    expect(mail.text).toContain('Open the invite: https://sarati.example.com/join/a1b2c3');
    expect(mail.text).toContain('expires on December 26, 2026 (UTC)');
    expect(mail.text).toContain('Sent by Sarati at sarati.example.com');
    expect(mail.html).toContain('href="https://sarati.example.com/join/a1b2c3"');
  });

  it('escapes what people typed, keeps it on one line and cuts it at 80 characters', () => {
    const mail = inviteMail({
      ...INVITE,
      orgName: `<img src=x onerror=alert(1)> & "Co"\r\nBcc: victim@example.com ${'x'.repeat(100)}`,
      inviterName: '<script>alert(1)</script>',
    });
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.subject.length).toBeLessThanOrEqual('Join  on Sarati'.length + 80);
    expect(mail.html).not.toMatch(/<img|<script/);
    expect(mail.html).toContain('&lt;img src=x onerror=alert(1)&gt; &amp; &quot;Co&quot; Bcc');
    expect(mail.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('loads nothing remote and carries no link but the invite’s', () => {
    for (const mail of [inviteMail(INVITE), testMail(INVITE.frontendUrl)]) {
      expect(mail.html).not.toMatch(/<img|<link|url\(|src=/i);
      const links = [...mail.html.matchAll(/https?:\/\/[^"<\s]+/g)].map(([url]) => url);
      expect(links.every((url) => url.startsWith('https://sarati.example.com/join/'))).toBe(true);
    }
  });

  it('says "a member" for a member', () => {
    expect(inviteMail({ ...INVITE, role: 'member' }).text).toContain('as a member.');
  });
});
