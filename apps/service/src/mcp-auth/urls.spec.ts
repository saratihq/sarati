import { agentSignIn, canonicalResource, withoutTrailingSlashes } from './urls';

describe('agentSignIn', () => {
  it('builds every address from PUBLIC_BASE_URL, its trailing slash and default port folded', () => {
    expect(agentSignIn({ publicBaseUrl: 'https://Sarati.Example.com:443/' })).toEqual({
      on: true,
      urls: {
        issuer: 'https://sarati.example.com',
        resource: 'https://sarati.example.com/mcp',
        resourceMetadata: 'https://sarati.example.com/.well-known/oauth-protected-resource/mcp',
        resourceMetadataPath: '/.well-known/oauth-protected-resource/mcp',
        serverMetadataPath: '/.well-known/oauth-authorization-server',
        authorization: 'https://sarati.example.com/api/oauth/authorize',
        token: 'https://sarati.example.com/api/oauth/token',
        revocation: 'https://sarati.example.com/api/oauth/revoke',
        registration: 'https://sarati.example.com/api/oauth/register',
      },
    });
  });

  it('keeps a path PUBLIC_BASE_URL carries in the issuer and both metadata paths', () => {
    const signIn = agentSignIn({ publicBaseUrl: 'https://example.com/sarati' });
    expect(signIn.on && signIn.urls).toMatchObject({
      issuer: 'https://example.com/sarati',
      resource: 'https://example.com/sarati/mcp',
      resourceMetadataPath: '/.well-known/oauth-protected-resource/sarati/mcp',
      serverMetadataPath: '/.well-known/oauth-authorization-server/sarati',
    });
  });

  it('is on over plain http only on this machine', () => {
    expect(agentSignIn({ publicBaseUrl: 'http://localhost:8080' }).on).toBe(true);
    expect(agentSignIn({ publicBaseUrl: 'http://[::1]:8080' }).on).toBe(true);
    expect(agentSignIn({ publicBaseUrl: 'http://sarati.example.com' })).toEqual({
      on: false,
      why: expect.stringMatching(/^Agent sign-in is off: PUBLIC_BASE_URL must be https/),
    });
  });

  it('is off, saying why, without a usable PUBLIC_BASE_URL', () => {
    expect(agentSignIn({ publicBaseUrl: '' })).toEqual({
      on: false,
      why: 'Agent sign-in is off: PUBLIC_BASE_URL is not set.',
    });
    expect(agentSignIn({ publicBaseUrl: 'not a url' }).on).toBe(false);
    expect(agentSignIn({ publicBaseUrl: 'https://u:p@example.com' }).on).toBe(false);
    expect(agentSignIn({ publicBaseUrl: 'https://example.com/?q=1' }).on).toBe(false);
  });
});

describe('canonicalResource', () => {
  it('folds scheme and host case and a default port, and refuses a fragment or a relative URI', () => {
    expect(canonicalResource('HTTPS://Example.COM:443/mcp')).toBe('https://example.com/mcp');
    expect(canonicalResource('https://example.com/mcp#x')).toBeNull();
    expect(canonicalResource('/mcp')).toBeNull();
  });
});

describe('withoutTrailingSlashes', () => {
  it.each([
    ['', ''],
    ['/', ''],
    ['///', ''],
    ['/mcp', '/mcp'],
    ['/mcp//', '/mcp'],
    ['//a//b/', '//a//b'],
  ])('reads %j as %j', (path, trimmed) => {
    expect(withoutTrailingSlashes(path)).toBe(trimmed);
    expect(path.replace(/\/+$/, '')).toBe(trimmed);
  });

  it('reads a long run of slashes before a letter once', () => {
    const path = `${'/'.repeat(300_000)}a`;
    const started = performance.now();
    expect(withoutTrailingSlashes(path)).toBe(path);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
