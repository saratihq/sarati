import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';

import { AgentProcess } from '../testing/composer-harness';

interface LoggedRequest {
  id?: string;
  url?: string;
  headers?: Record<string, string>;
  remoteAddress?: string;
}

interface RequestLine {
  req?: LoggedRequest;
  res?: { statusCode?: number; headers?: Record<string, unknown> };
  responseTime?: number;
}

let agent: AgentProcess | undefined;

async function requestLine(id: string): Promise<RequestLine> {
  for (let i = 0; i < 100; i++) {
    const line = agent!
      .log()
      .split('\n')
      .filter((logged) => logged.startsWith('{"level":'))
      .map((logged) => JSON.parse(logged) as RequestLine)
      .find((logged) => logged.req?.id === id && logged.responseTime !== undefined);
    if (line) return line;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no request line for ${id}\n${agent!.log().slice(-4_000)}`);
}

/** Sends `target` as written on the request line, which fetch would rewrite into a path. */
function sendRaw(target: string, id: string): Promise<string> {
  const { hostname, port } = new URL(agent!.base);
  return new Promise((resolve, reject) => {
    let reply = '';
    const socket = connect(Number(port), hostname, () =>
      socket.write(
        `GET ${target} HTTP/1.1\r\nHost: ${hostname}\r\nX-Request-ID: ${id}\r\nConnection: close\r\n\r\n`,
      ),
    );
    socket.on('data', (chunk: Buffer) => (reply += chunk.toString()));
    socket.on('end', () => resolve(reply));
    socket.on('error', reject);
  });
}

beforeAll(async () => {
  agent = await AgentProcess.start({ LOG_LEVEL: 'info', TRUST_PROXY_HOPS: '1' });
}, 60_000);

afterAll(async () => {
  await agent?.stop();
});

describe('the agent request log', () => {
  it('prints only the allowed headers, a referer as its origin, no query value, and the address its proxy names', async () => {
    const credentials = ['session', 'cookie', 'apikey', 'hmac', 'path', 'query', 'param', 'bare'].map(
      (label) => `${label}-${randomBytes(12).toString('hex')}`,
    );
    const [session, cookie, apiKey, hmac, path, query, param, bare] = credentials;
    const id = `log-e2e-${randomBytes(6).toString('hex')}`;
    const res = await fetch(`${agent!.base}/api/composer/status?probe=${param}&${bare}`, {
      headers: {
        'x-request-id': id,
        authorization: `Bearer ${session}`,
        cookie: `orchestr_local_session=${cookie}`,
        'x-api-key': apiKey!,
        'x-hub-signature-256': `sha256=${hmac}`,
        referer: `https://app.example/workflows/${path}?token=${query}`,
        'x-forwarded-for': '198.51.100.9, 203.0.113.7',
        'x-org-id': 'org-1',
        'user-agent': 'agent-e2e',
      },
    });
    expect(res.status).toBe(200);

    const { req: logged, res: answered } = await requestLine(id);
    expect(logged?.url).toBe('/api/composer/status?probe=[REDACTED]&[REDACTED]');
    expect(logged?.headers).toEqual({
      host: new URL(agent!.base).host,
      referer: 'https://app.example',
      'user-agent': 'agent-e2e',
      accept: '*/*',
      'x-org-id': 'org-1',
    });
    expect(logged?.remoteAddress).toBe('203.0.113.7');
    expect(logged).not.toHaveProperty('remotePort');
    expect(answered).toEqual({
      statusCode: 200,
      headers: {
        'content-type': res.headers.get('content-type'),
        'content-length': res.headers.get('content-length'),
        'x-request-id': id,
      },
    });
    for (const credential of [...credentials, '198.51.100.9']) expect(agent!.log()).not.toContain(credential);
  });

  it('prints a request target that is not a path, userinfo and all, as [REDACTED]', async () => {
    const credentials = ['userinfo', 'query'].map((label) => `${label}-${randomBytes(12).toString('hex')}`);
    const [userinfo, query] = credentials;
    const id = `log-e2e-${randomBytes(6).toString('hex')}`;
    const reply = await sendRaw(
      `http://user:${userinfo}@${new URL(agent!.base).host}/api/composer/status?probe=${query}`,
      id,
    );
    expect(reply).toMatch(/^HTTP\/1\.1 200 /);

    expect((await requestLine(id)).req?.url).toBe('[REDACTED]');
    for (const credential of credentials) expect(agent!.log()).not.toContain(credential);
  });
});
