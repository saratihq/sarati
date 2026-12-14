import { accountExistsMail } from './account-exists';
import { signUpCodeMail } from './sign-up-code';

const FRONTEND_URL = 'https://sarati.example.com/';

describe('the sign-up code email', () => {
  const mail = signUpCodeMail({ code: '042917', validForS: 600, frontendUrl: FRONTEND_URL });

  it('sets the code apart on its own line and never in the subject', () => {
    expect(mail.subject).toBe('Your Sarati code');
    expect(mail.text).toMatch(/^042917$/m);
    expect(mail.html).toContain('>042917</p>');
    expect(mail.text).toContain('The code works for 10 minutes.');
  });

  it('loads nothing remote and links nowhere', () => {
    expect(mail.html).not.toMatch(/<img|<link|url\(|src=|href=/i);
  });

  it('never promises a code sent late in its sign-up more time than it has', () => {
    const worksFor = (validForS: number) =>
      /The code works for ([^.]+)\./.exec(
        signUpCodeMail({ code: '1', validForS, frontendUrl: FRONTEND_URL }).text,
      )?.[1];
    expect(worksFor(300)).toBe('5 minutes');
    expect(worksFor(299)).toBe('4 minutes');
    expect(worksFor(119)).toBe('1 minute');
    expect(worksFor(59)).toBe('less than a minute');
  });
});

describe('the account-exists email', () => {
  it('names how the account signs in, and links to sign-in coming back to the invite the sign-up carried', () => {
    const mail = accountExistsMail({
      ways: ['password', 'oidc'],
      inviteToken: 'a1b2c3',
      frontendUrl: FRONTEND_URL,
    });
    expect(mail.subject).toBe('You already have a Sarati account');
    expect(mail.text).toContain('Sign in with your password or with single sign-on.');
    expect(mail.text).toContain(
      'Sign in and open the invite: https://sarati.example.com/login?redirect_url=%2Fjoin%2Fa1b2c3',
    );
    expect(mail.text).toContain(
      'If you have forgotten your password, reset it with a code sent here: https://sarati.example.com/forgot-password',
    );
    expect(mail.text).not.toMatch(/\d{6}/);
  });

  it('links to sign-in without an invite, asks after no password the account does not have, and sends one with no way in to set its first', () => {
    const sso = accountExistsMail({
      ways: ['oidc'],
      inviteToken: null,
      frontendUrl: FRONTEND_URL,
    });
    expect(sso.text).toContain('Sign in with single sign-on.');
    expect(sso.text).toContain('Sign in: https://sarati.example.com/login');
    expect(sso.text).not.toContain('password');
    const unknown = accountExistsMail({
      ways: [],
      inviteToken: null,
      frontendUrl: FRONTEND_URL,
    });
    expect(unknown.text).toContain(
      'It has no way to sign in yet: set its password with a code sent here: https://sarati.example.com/forgot-password',
    );
    const providers = accountExistsMail({
      ways: ['google', 'github'],
      inviteToken: null,
      frontendUrl: FRONTEND_URL,
    });
    expect(providers.text).toContain('Sign in with Google or with GitHub.');
  });

  it('names the address the account holds when its mailbox holds it spelled otherwise', () => {
    const mail = accountExistsMail({
      ways: ['password'],
      heldAs: 'j.smith@gmail.com',
      inviteToken: null,
      frontendUrl: FRONTEND_URL,
    });
    expect(mail.text).toContain(
      'Its mailbox already has one, as j.smith@gmail.com, so no new account was made.',
    );
    expect(mail.text).toContain('Sign in as j.smith@gmail.com with your password.');
    expect(mail.text).toContain('reset it for j.smith@gmail.com with a code sent here');
  });

  it('loads nothing remote and carries no link off FRONTEND_URL', () => {
    const mail = accountExistsMail({
      ways: ['password'],
      inviteToken: 'a1b2c3',
      frontendUrl: FRONTEND_URL,
    });
    expect(mail.html).not.toMatch(/<img|<link|url\(|src=/i);
    const links = [...mail.html.matchAll(/https?:\/\/[^"<\s]+/g)].map(([url]) => url);
    expect(links.every((url) => url.startsWith('https://sarati.example.com/'))).toBe(true);
  });
});
