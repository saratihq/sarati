import { bearerChallenge } from './protected-resource';
import { agentSignIn } from './urls';

describe('bearerChallenge', () => {
  const signIn = agentSignIn({ publicBaseUrl: 'https://sarati.example.com' });
  if (!signIn.on) throw new Error('agent sign-in should be on for an https base URL');

  it('names the metadata and scopes, and the error when there is one', () => {
    expect(bearerChallenge(signIn.urls, ['workflow:read', 'workflow:invoke'])).toBe(
      'Bearer resource_metadata="https://sarati.example.com/.well-known/oauth-protected-resource/mcp", scope="workflow:read workflow:invoke"',
    );
    expect(bearerChallenge(signIn.urls, ['workflow:read'], 'insufficient_scope')).toBe(
      'Bearer error="insufficient_scope", resource_metadata="https://sarati.example.com/.well-known/oauth-protected-resource/mcp", scope="workflow:read"',
    );
  });
});
