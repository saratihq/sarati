import { emailChangeCodeMail, emailChangedMail, maskedAddress } from './email-change';

const FRONTEND_URL = 'https://sarati.example.com/';

describe('the email change emails', () => {
  it('sets the code to the new address apart on its own line, never in the subject, and says how long it works', () => {
    const mail = emailChangeCodeMail({
      code: '042917',
      validForS: 599,
      frontendUrl: FRONTEND_URL,
      confirming: false,
    });
    expect(mail.subject).toBe('Your Sarati code');
    expect(mail.text).toContain('Confirm your new email');
    expect(mail.text).toMatch(/^042917$/m);
    expect(mail.html).toContain('>042917</p>');
    expect(mail.text).toContain('The code works for 9 minutes.');
    expect(mail.text).toContain('nothing changes without the code');
  });

  it('asks an account an invite vouched for to confirm the address it has, with the same code, lifetime and ignore-it note', () => {
    const mail = emailChangeCodeMail({
      code: '042917',
      validForS: 599,
      frontendUrl: FRONTEND_URL,
      confirming: true,
    });
    expect(mail.subject).toBe('Your Sarati code');
    expect(mail.text).toContain('Confirm your email');
    expect(mail.text).not.toContain('Confirm your new email');
    expect(mail.text).toContain('Enter this code in Sarati to confirm this address on your account.');
    expect(mail.text).toMatch(/^042917$/m);
    expect(mail.text).toContain('The code works for 9 minutes.');
    expect(mail.text).toContain('nothing changes without the code');
  });

  it('tells the old address where the account went, its new address masked, and what to do if it was not them', () => {
    const mail = emailChangedMail({ newAddress: 'nadia.new@example.org', frontendUrl: FRONTEND_URL });
    expect(mail.subject).toBe('Your Sarati sign-in email changed');
    expect(mail.text).toContain('now signs in with n***@example.org instead of this address');
    expect(mail.text).toContain('Devices already signed in to the account stay signed in.');
    expect(mail.text).toContain('ask whoever runs this Sarati to help you get it back');
    expect(`${mail.text}${mail.html}`).not.toContain('nadia.new');
    expect(mail.text).not.toMatch(/\d{6}/);
  });

  it('masks an address to its first character, whole even outside the basic plane, and its domain', () => {
    expect(maskedAddress('ada@example.com')).toBe('a***@example.com');
    expect(maskedAddress('😀x@bücher.example')).toBe('😀***@bücher.example');
  });

  it('loads nothing remote and links nowhere', () => {
    for (const mail of [
      emailChangeCodeMail({ code: '1', validForS: 600, frontendUrl: FRONTEND_URL, confirming: false }),
      emailChangeCodeMail({ code: '1', validForS: 600, frontendUrl: FRONTEND_URL, confirming: true }),
      emailChangedMail({ newAddress: 'b@example.com', frontendUrl: FRONTEND_URL }),
    ]) {
      expect(mail.html).not.toMatch(/<img|<link|url\(|src=|href=/i);
    }
  });
});
