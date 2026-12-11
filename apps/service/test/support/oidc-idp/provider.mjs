// A real, OpenID-certified provider on loopback: OIDC_IDP_CONFIG='{"clientId":"sarati","clientSecret":"s","redirectUri":"http://localhost:3100/auth/oidc/callback","accountsFile":"accounts.json"}' node provider.mjs binds a free port and prints READY <issuer>; set OIDC_ISSUER to it with that id and secret; accountsFile maps each sub to its claims, re-read on every sign-in, and any password signs a known sub in.
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

import Provider from 'oidc-provider';

const config = JSON.parse(process.env.OIDC_IDP_CONFIG ?? '{}');
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

const accounts = () => JSON.parse(readFileSync(config.accountsFile, 'utf8'));

const server = createServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const issuer = `http://127.0.0.1:${server.address().port}`;

const provider = new Provider(issuer, {
  clients: [
    {
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uris: [config.redirectUri],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
    },
  ],
  pkce: { required: () => true },
  jwks: { keys: [{ ...privateKey.export({ format: 'jwk' }), kid: 'idp-key', alg: 'RS256', use: 'sig' }] },
  cookies: { keys: ['oidc-idp-test-only-cookie-key'] },
  claims: { openid: ['sub'], email: ['email', 'email_verified'], profile: ['name', 'preferred_username'] },
  features: { devInteractions: { enabled: true } },
  async findAccount(_ctx, sub) {
    const account = accounts()[sub];
    if (!account) return undefined;
    return { accountId: sub, claims: async () => ({ sub, ...account }) };
  },
});

server.on('request', provider.callback());
process.stdout.write(`READY ${issuer}\n`);
