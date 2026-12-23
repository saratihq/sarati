import { once } from 'node:events';
import { createServer } from 'node:http';
import { Writable } from 'node:stream';

import express from 'express';
import { pinoHttp } from 'pino-http';
import request from 'supertest';

import '../orgs/invite-preview.controller';
import '../orgs/orgs.controller';
import '../triggers/catch.controller';
import '../triggers/chat-events.controller';
import '../triggers/chat.controller';
import '../triggers/hooks.controller';
import { INTERNAL_TOKEN_HEADER } from '../platform/internal-token';
import {
  LOGGED_HEADERS,
  LOGGED_RESPONSE_HEADERS,
  loggedUrl,
  REQUEST_LOG_SERIALIZERS,
} from './request-log-redaction';

interface LoggedRequest {
  url: string;
  headers: Record<string, string>;
  remoteAddress?: string;
  query?: unknown;
  params?: unknown;
}

interface LoggedResponse {
  statusCode: number;
  headers: Record<string, unknown>;
}

/** What `send` answers from `app` on 127.0.0.1 alone: on every address, another test's server on the same port could answer in its place. */
async function served(
  app: express.Express,
  send: (agent: ReturnType<typeof request>) => request.Test,
): Promise<void> {
  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await send(request(server));
  } finally {
    server.close();
  }
}

/** One real request through the request logger, behind one trusted proxy, answered with `answer` as its headers. */
async function loggedLine(
  path: string,
  headers: Record<string, string> = {},
  answer: Record<string, string> = {},
): Promise<{ req: LoggedRequest; res: LoggedResponse }> {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  const logger = pinoHttp({ serializers: REQUEST_LOG_SERIALIZERS }, sink);
  const app = express();
  app.set('trust proxy', 1);
  app.use((req, res) => {
    logger(req, res);
    res.set(answer).send('ok');
  });
  await served(app, (agent) => agent.get(path).set(headers));
  return JSON.parse(lines.join('')) as { req: LoggedRequest; res: LoggedResponse };
}

const loggedRequest = async (path: string, headers: Record<string, string> = {}): Promise<LoggedRequest> =>
  (await loggedLine(path, headers)).req;

describe('the request log', () => {
  it('prints only the allowed headers, never a credential, a webhook secret or a signature', async () => {
    const logged = await loggedRequest('/api/hooks/wf/production', {
      Authorization: 'Bearer user-session-credential',
      Cookie: 'orchestr_local_session=cookie-credential',
      [INTERNAL_TOKEN_HEADER]: 'process-credential',
      'X-Webhook-Secret': 'byo-header-credential',
      'X-Api-Key': 'api-key-credential',
      'X-Hub-Signature-256': 'sha256=hmac-credential',
      'Webhook-Signature': 'v1,composio-credential',
      'Webhook-Id': 'msg_composio-delivery',
      'User-Agent': 'GitHub-Hookshot/1',
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Org-Id': 'org-1',
    });

    expect(JSON.stringify(logged)).not.toMatch(/credential|composio-delivery/);
    expect(
      Object.keys(logged.headers).every((name) => (LOGGED_HEADERS as readonly string[]).includes(name)),
    ).toBe(true);
    expect(logged.headers).toMatchObject({
      'user-agent': 'GitHub-Hookshot/1',
      accept: 'application/json',
      'content-type': 'application/json',
      'x-org-id': 'org-1',
    });
    expect(logged.headers.host).toMatch(/^127\.0\.0\.1:\d+$/);
  });

  it('prints a referer and an origin as an origin alone', async () => {
    const logged = await loggedRequest('/api/orgs', {
      Referer: 'https://app.example/join/invite-credential?from=mail#credential',
      Origin: 'https://app.example',
    });
    expect(logged.headers.referer).toBe('https://app.example');
    expect(logged.headers.origin).toBe('https://app.example');
    expect(JSON.stringify(logged)).not.toMatch(/credential/);
    expect((await loggedRequest('/api/orgs', { Referer: 'not a url' })).headers.referer).toBe('[REDACTED]');
  });

  it('prints the client address the trusted proxy names, never the X-Forwarded-For header itself', async () => {
    const logged = await loggedRequest('/api/orgs', { 'X-Forwarded-For': '198.51.100.9, 203.0.113.7' });
    expect(logged.remoteAddress).toBe('203.0.113.7');
    expect(logged).not.toHaveProperty('remotePort');
    expect(JSON.stringify(logged)).not.toContain('198.51.100.9');
  });

  it('prints a response with only the allowed headers', async () => {
    const { res } = await loggedLine(
      '/api/orgs',
      {},
      {
        'Content-Type': 'text/plain',
        'Retry-After': '30',
        'X-Request-ID': 'req-1',
        'Set-Cookie': 'orchestr_local_session=cookie-credential',
        'X-Session-Token': 'token-credential',
        Location: '/join/invite-credential',
      },
    );
    expect(res).toEqual({
      statusCode: 200,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': '2',
        'x-request-id': 'req-1',
        'retry-after': '30',
      },
    });
    expect(Object.keys(res.headers)).toEqual([...LOGGED_RESPONSE_HEADERS]);
  });

  it('prints no body either way: no code a request gives, and no authenticator secret or backup code an answer shows', async () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const logger = pinoHttp({ serializers: REQUEST_LOG_SERIALIZERS }, sink);
    const app = express();
    app.use(express.json());
    app.use((req, res) => {
      logger(req, res);
      res.json({
        otpauth_uri: 'otpauth://totp/Sarati:a%40example.com?secret=SECRETCREDENTIAL',
        secret: 'SECRETCREDENTIAL',
        backup_codes: ['BACK-UPCO-DECR-EDNT'],
        second_factor_token: 'step-credential',
      });
    });
    await served(app, (agent) =>
      agent.post('/api/account/two-step/totp/confirm').send({
        code: '123456',
        totp: '654321',
        backup_code: 'GIVE-NCOD-ECRE-DENT',
        password: 'pw-credential',
      }),
    );

    const line = lines.join('');
    expect(JSON.parse(line).req.url).toBe('/api/account/two-step/totp/confirm');
    expect(line).not.toMatch(
      /SECRETCREDENTIAL|BACK-UPCO|step-credential|123456|654321|GIVE-NCOD|pw-credential/,
    );
  });

  it('prints a capability URL with its credential replaced, and no query or params copy of it', async () => {
    const logged = await loggedRequest(
      '/api/orgs/invites/invite-credential/accept?session_id=stream-credential',
    );
    expect(logged.url).toBe('/api/orgs/invites/[REDACTED]/accept?session_id=[REDACTED]');
    expect(JSON.stringify(logged)).not.toMatch(/invite-credential|stream-credential/);
    expect(logged).not.toHaveProperty('query');
    expect(logged).not.toHaveProperty('params');
  });
});

describe('loggedUrl', () => {
  it.each([
    ['/api/orgs/invites/tok', '/api/orgs/invites/[REDACTED]'],
    ['/API/Orgs/Invites/tok/', '/API/Orgs/Invites/[REDACTED]/'],
    ['/api/hooks/catch/cid', '/api/hooks/catch/[REDACTED]'],
    ['/api/hooks/Catch/cid/', '/api/hooks/Catch/[REDACTED]/'],
    ['/api/catch/cid', '/api/catch/[REDACTED]'],
    ['/api/hooks/wf/production?x=1', '/api/hooks/[REDACTED]/[REDACTED]?x=[REDACTED]'],
    [
      '/api/chat/wf/production/events?session_id=sid&',
      '/api/chat/[REDACTED]/[REDACTED]/events?session_id=[REDACTED]&',
    ],
    ['/api/hooks/composio', '/api/hooks/composio'],
    ['/api/workflows/wf/runs?limit=5&flag', '/api/workflows/wf/runs?limit=[REDACTED]&[REDACTED]'],
    ['/api/orgs/invites/tok#fragment', '/api/orgs/invites/[REDACTED]'],
    ['http://host/api/orgs/invites/tok', '[REDACTED]'],
    ['//api/orgs/invites/tok', '[REDACTED]'],
  ])('%s logs as %s', (url, logged) => {
    expect(loggedUrl(url)).toBe(logged);
  });
});
