import {
  cacheSeconds,
  clientFromDocument,
  displayName,
  isDocumentClientId,
} from './client-metadata-document';

const URL_ID = 'https://agent.example/oauth/client.json';
const document = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  client_id: URL_ID,
  client_name: 'Agent',
  redirect_uris: ['http://127.0.0.1/callback'],
  ...overrides,
});

describe('isDocumentClientId', () => {
  it('takes an https URL with a path and nothing a document URL must not carry', () => {
    expect(isDocumentClientId(URL_ID)).toBe(true);
    for (const bad of [
      'https://agent.example',
      'https://agent.example/',
      'http://agent.example/client.json',
      'https://agent.example/client.json#x',
      'https://u:p@agent.example/client.json',
      'https://agent.example/a/../client.json',
      'https://AGENT.example/client.json',
      `https://agent.example/${'x'.repeat(2048)}`,
    ]) {
      expect(isDocumentClientId(bad)).toBe(false);
    }
  });
});

describe('clientFromDocument', () => {
  it('reads the client a document describes', () => {
    expect(clientFromDocument(URL_ID, document())).toEqual({
      clientId: URL_ID,
      clientName: 'Agent',
      redirectUris: ['http://127.0.0.1/callback'],
      secretHash: null,
    });
  });

  it('refuses a document naming another client, with no name, no usable redirect URI, a secret, or no code grant', () => {
    for (const overrides of [
      { client_id: 'https://agent.example/other.json' },
      { client_id: `${URL_ID}/` },
      { client_name: undefined },
      { client_name: '‮' },
      { redirect_uris: [] },
      { redirect_uris: ['http://agent.example/cb'] },
      { token_endpoint_auth_method: 'client_secret_post' },
      { grant_types: ['client_credentials'] },
      { response_types: ['token'] },
    ]) {
      expect(() => clientFromDocument(URL_ID, document(overrides))).toThrow();
    }
    expect(() => clientFromDocument(URL_ID, [])).toThrow();
  });
});

describe('displayName', () => {
  it('drops control and bidi characters, trims and caps', () => {
    expect(displayName('  Claude‮ Code\u0007 ')).toBe('Claude Code');
    expect(displayName('x'.repeat(200))).toHaveLength(120);
    expect(displayName(7)).toBeNull();
  });
});

describe('cacheSeconds', () => {
  it('keeps a document as its Cache-Control says, a day at most, five minutes when it says nothing', () => {
    expect(cacheSeconds('public, max-age=600')).toBe(600);
    expect(cacheSeconds('max-age=999999')).toBe(86_400);
    expect(cacheSeconds(null)).toBe(300);
    expect(cacheSeconds('no-store')).toBe(0);
    expect(cacheSeconds('private, max-age=600')).toBe(0);
  });
});
