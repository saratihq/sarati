import { isLoopbackRedirectUri, redirectUriFault, redirectUriRegistered } from './redirect-uris';

describe('redirectUriFault', () => {
  it('takes https and loopback http, and nothing else', () => {
    for (const ok of [
      'https://agent.example/cb',
      'http://localhost:4000/cb',
      'http://127.0.0.1/cb',
      'http://[::1]:9/cb',
    ]) {
      expect(redirectUriFault(ok)).toBeNull();
    }
    for (const bad of [
      'http://agent.example/cb',
      'http://localhost.agent.example/cb',
      'https://agent.example/cb#frag',
      'https://user:pass@agent.example/cb',
      'javascript:alert(1)',
      'relative/cb',
      'https://agent.example/c b',
      'http://127.0.0.1/cb\u0000',
      'https://agent.example/cb\n',
      `https://agent.example/${'a'.repeat(2048)}`,
      '',
      42,
    ]) {
      expect(redirectUriFault(bad)).not.toBeNull();
    }
  });
});

describe('isLoopbackRedirectUri', () => {
  it('is http on localhost, 127.0.0.1 or [::1] alone', () => {
    for (const loopback of ['http://127.0.0.1:5000/cb', 'http://localhost/cb', 'http://[::1]:9/cb']) {
      expect(isLoopbackRedirectUri(loopback)).toBe(true);
    }
    for (const other of [
      'https://127.0.0.1/cb',
      'https://agent.example/cb',
      'http://localhost.agent.example/cb',
      'x',
    ]) {
      expect(isLoopbackRedirectUri(other)).toBe(false);
    }
  });
});

describe('redirectUriRegistered', () => {
  it('matches exactly, except that a loopback one may name any port', () => {
    const registered = ['https://agent.example/cb', 'http://127.0.0.1:5000/callback'];
    expect(redirectUriRegistered(registered, 'https://agent.example/cb')).toBe(true);
    expect(redirectUriRegistered(registered, 'http://127.0.0.1:61234/callback')).toBe(true);
    expect(redirectUriRegistered(registered, 'http://127.0.0.1/callback')).toBe(true);
    expect(redirectUriRegistered(registered, 'https://agent.example/cb/')).toBe(false);
    expect(redirectUriRegistered(registered, 'https://agent.example:8443/cb')).toBe(false);
    expect(redirectUriRegistered(registered, 'http://127.0.0.1:61234/callback?x=1')).toBe(false);
    expect(redirectUriRegistered(registered, 'http://localhost:5000/callback')).toBe(false);
    expect(redirectUriRegistered(registered, 'http://127.0.0.1:5000/other')).toBe(false);
  });
});
