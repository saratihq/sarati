import { methodConnectedMail, methodDisconnectedMail } from './sign-in-method';

const FRONTEND_URL = 'https://sarati.example.com/';

describe('the sign-in method emails', () => {
  it('names the provider and the account it connected as, and what to do if it was not you', () => {
    const mail = methodConnectedMail({
      provider: 'github',
      as: 'octo@example.com',
      frontendUrl: FRONTEND_URL,
    });
    expect(mail.subject).toBe('GitHub was connected to your Sarati account');
    expect(mail.text).toContain('You can now sign in to Sarati with GitHub as octo@example.com.');
    expect(mail.text).toContain('Review how you sign in: https://sarati.example.com/settings/security');
    expect(mail.text).toContain("If this wasn't you, sign in, disconnect it in Settings");
    expect(methodConnectedMail({ provider: 'oidc', as: null, frontendUrl: FRONTEND_URL }).text).toContain(
      'You can now sign in to Sarati with single sign-on.',
    );
  });

  it('says a disconnected provider no longer signs in and signed its other devices out', () => {
    const mail = methodDisconnectedMail({ provider: 'google', frontendUrl: FRONTEND_URL });
    expect(mail.subject).toBe('Google was disconnected from your Sarati account');
    expect(mail.text).toContain(
      'You can no longer sign in to Sarati with Google, and the other devices signed in with it were signed out.',
    );
    expect(mail.text).toContain("If this wasn't you, sign in, connect it again in Settings");
  });

  it('shows the address a provider confirmed as one escaped line, and links nowhere but FRONTEND_URL', () => {
    const mail = methodConnectedMail({
      provider: 'github',
      as: 'eve<script>@example.com\r\nBcc: x@example.com',
      frontendUrl: FRONTEND_URL,
    });
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('eve&lt;script&gt;@example.com Bcc: x@example.com');
    expect(mail.text).not.toMatch(/\r|\nBcc/);
    expect(mail.html).not.toMatch(/<img|<link|url\(|src=/i);
    const links = [...mail.html.matchAll(/https?:\/\/[^"<\s]+/g)].map(([url]) => url);
    expect(links.every((url) => url.startsWith('https://sarati.example.com/'))).toBe(true);
  });
});
