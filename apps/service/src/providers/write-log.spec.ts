import { hasSubscribers } from 'node:diagnostics_channel';
import { createServer as createHttpServer, type RequestListener } from 'node:http';
import { type AddressInfo, createServer as createNetServer, type Server, type Socket } from 'node:net';

import {
  ActionError,
  type AuthHandle,
  createDirectAuth,
  HttpClient,
  type Transport,
} from '@sarati/actions-sdk';

import { WriteLog } from './write-log';

const open = new Set<Server>();
const sockets = new Set<Socket>();

async function listening(server: Server): Promise<string> {
  open.add(server);
  server.on('connection', (socket) => sockets.add(socket));
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function closeAll(): Promise<void> {
  const closed = [...open].map((server) => new Promise((done) => server.close(done)));
  sockets.forEach((socket) => socket.destroy());
  await Promise.all(closed);
  open.clear();
  sockets.clear();
}

const app = async (answer: RequestListener): Promise<string> =>
  `http://${await listening(createHttpServer(answer))}`;

/** An app that answers its requests with these statuses, one after another. */
const answering = (...statuses: number[]): Promise<string> =>
  app((_req, res) =>
    res.writeHead(statuses.shift() ?? 200, { 'content-type': 'application/json' }).end('{}'),
  );

/** What a step sent that did `work` and failed. */
async function sentAfter(
  work: (http: HttpClient, auth: AuthHandle) => Promise<unknown>,
): Promise<string | undefined> {
  const log = new WriteLog();
  try {
    const http = new HttpClient({ retry: { baseDelayMs: 1 } });
    const auth = createDirectAuth({ type: 'none' }, { type: 'none' }, { fetchImpl: log.fetch() });
    const failure: unknown = await work(http, auth).then(
      () => Promise.reject(new Error('the step did not fail')),
      (err: unknown) => err,
    );
    return log.sentBefore(failure) ?? 'may have worked';
  } finally {
    log.close();
  }
}

const posted = (url: string, timeoutMs = 5_000) =>
  sentAfter((http, auth) => http.post(url, { auth, body: { text: 'hi' }, timeoutMs }));

describe('what a failed step sent', () => {
  afterEach(closeAll);

  it.each([400, 401, 403, 404, 409, 422, 429])('was refused with a %i', async (status) => {
    expect(await posted(await answering(status, status, status, status))).toBe('refused');
  });

  it.each([408, 500, 502, 503, 504])('may have worked after a %i', async (status) => {
    expect(await posted(await answering(status))).toBe('may have worked');
  });

  it('never went out where nothing listens', async () => {
    const url = await answering(200);
    await closeAll();
    expect(await posted(url)).toBe('nothing');
  });

  it('never went out to a host that is not allowed, nor with a header that can’t be sent', async () => {
    expect(await posted('http://169.254.169.254/latest')).toBe('nothing');
    const url = await answering(200);
    const badHeader = sentAfter((http, auth) => http.post(url, { auth, body: {}, headers: { a: 'x\ny' } }));
    expect(await badHeader).toBe('nothing');
  });

  it('never went out while the connection was still being made', async () => {
    const silent = await listening(createNetServer(() => undefined));
    expect(await posted(`https://${silent}`, 200)).toBe('nothing');
  });

  it('was never answered when no answer came in time', async () => {
    const url = await app(() => undefined);
    expect(await posted(url, 200)).toBe('unanswered');
  });

  it('was never answered when the connection broke on the way', async () => {
    const url = await app((req) => req.socket.destroy());
    expect(await posted(url)).toBe('unanswered');
  });

  it('may have worked when one try got no answer and the next was refused', async () => {
    let asked = 0;
    const url = await app((req, res) =>
      asked++ === 0 ? req.socket.destroy() : res.writeHead(400).end('{}'),
    );
    expect(await sentAfter((http, auth) => http.put(url, { auth, body: {} }))).toBe('may have worked');
    expect(asked).toBe(2);
  });

  it('may have worked when the answer broke off', async () => {
    const url = await app((req, res) => {
      res.writeHead(400, { 'content-length': '100' }).write('{');
      setTimeout(() => req.socket.destroy(), 20);
    });
    expect(await posted(url)).toBe('may have worked');
  });

  it('listens to the network only while a log is open, and closing one leaves the others listening', () => {
    const listens = () =>
      ['request:create', 'client:sendHeaders', 'request:headers', 'request:trailers'].map((name) =>
        hasSubscribers(`undici:${name}`),
      );
    const none = [false, false, false, false];
    expect(listens()).toEqual(none);
    const [first, second] = [new WriteLog(), new WriteLog()];
    first.close();
    expect(listens()).toEqual(none.map(() => true));
    second.close();
    expect(listens()).toEqual(none);
  });

  it('says nothing was sent of a step that only read', async () => {
    const url = await answering(404);
    expect(await sentAfter((http, auth) => http.get(url, { auth }))).toBe('nothing');
  });

  it('counts the tries the client makes by itself', async () => {
    const url = await answering(500, 400);
    expect(await sentAfter((http, auth) => http.put(url, { auth, body: {} }))).toBe('may have worked');
  });

  it('counts a write that worked before the one that was refused', async () => {
    const url = await answering(200, 400);
    const both = sentAfter(async (http, auth) => {
      await http.post(url, { auth, body: {} });
      await http.post(url, { auth, body: {} });
    });
    expect(await both).toBe('may have worked');
  });

  it('may have worked where the app sends the client on to a page that says no', async () => {
    const seen: string[] = [];
    const url = await app((req, res) => {
      seen.push(req.method!);
      if (req.url === '/') res.writeHead(302, { location: '/done' }).end();
      else res.writeHead(404).end();
    });
    expect(await posted(url)).toBe('may have worked');
    expect(seen).toEqual(['POST', 'GET']);
  });

  it('was refused where the app moved and its new place says no', async () => {
    const seen: string[] = [];
    const url = await app((req, res) => {
      seen.push(req.method!);
      if (req.url === '/') res.writeHead(307, { location: '/new' }).end();
      else res.writeHead(400).end();
    });
    expect(await posted(url)).toBe('refused');
    expect(seen).toEqual(['POST', 'POST']);
  });

  it('may have worked where the app moved and the answer of its new place broke off', async () => {
    const url = await app((req, res) => {
      if (req.url === '/') res.writeHead(307, { location: '/new' }).end();
      else {
        res.writeHead(400, { 'content-length': '100' }).write('{');
        setTimeout(() => req.socket.destroy(), 20);
      }
    });
    expect(await posted(url)).toBe('may have worked');
  });

  it('may have worked where another write is still under way as one is refused', async () => {
    const open = await app(() => undefined);
    const no = await answering(400);
    const both = sentAfter((http, auth) =>
      Promise.all([open, no].map((url) => http.post(url, { auth, body: {} }))),
    );
    expect(await both).toBe('may have worked');
  });

  describe('where the app answers 200 and says no inside it', () => {
    const saysNo = (status: number) => (): never => {
      throw new ActionError({
        code: 'provider_error',
        message: 'channel_not_found',
        status,
        retryable: false,
      });
    };

    it('was refused', async () => {
      const url = await answering(200);
      const said = sentAfter((http, auth) => http.post(url, { auth, body: {} }).then(saysNo(400)));
      expect(await said).toBe('refused');
    });

    it('may have worked if the app speaks of its own fault', async () => {
      const url = await answering(200);
      const said = sentAfter((http, auth) => http.post(url, { auth, body: {} }).then(saysNo(503)));
      expect(await said).toBe('may have worked');
    });

    it('may have worked if an earlier write did', async () => {
      const url = await answering(200, 200);
      const said = sentAfter(async (http, auth) => {
        await http.post(url, { auth, body: {} });
        await http.post(url, { auth, body: {} }).then(saysNo(400));
      });
      expect(await said).toBe('may have worked');
    });
  });

  it('was never answered when a time limit cut it off', async () => {
    const url = await app(() => undefined);
    const cut = sentAfter((http, auth) => http.post(url, { auth, body: {}, timeLimitMs: 200 }));
    expect(await cut).toBe('unanswered');
  });

  describe('through a managed connection', () => {
    const through = async (send: Transport['send']): Promise<string> => {
      const log = new WriteLog();
      try {
        const { send: followed } = log.transport({ kind: 'managed', send });
        const failure: unknown = await followed({ method: 'POST', url: 'https://app.test/x', headers: {} })
          .then((answer) => new ActionError({ code: 'http_error', message: '', status: answer.status }))
          .catch((err: unknown) => err);
        return log.sentBefore(failure) ?? 'may have worked';
      } finally {
        log.close();
      }
    };
    const fails = (code: ConstructorParameters<typeof ActionError>[0]['code'], status = 0) =>
      through(() => Promise.reject(new ActionError({ code, message: 'x', status, retryable: false })));

    it('goes by what the app answered inside the managed answer', async () => {
      const answers = (status: number) => through(() => Promise.resolve({ status, headers: {}, data: {} }));
      expect(await answers(400)).toBe('refused');
      expect(await answers(502)).toBe('may have worked');
    });

    it('never went out where our own limit or a body it can’t carry stopped it', async () => {
      expect(await fails('provider_error', 429)).toBe('nothing');
      expect(await fails('unsupported_body')).toBe('nothing');
    });

    it('was never answered where the connection to it was lost, however it is sent', async () => {
      expect(await fails('transport_interrupted')).toBe('unanswered');
      expect(await fails('transport_timeout')).toBe('unanswered');
    });

    it('may have worked where Composio itself fails', async () => {
      const composio = await answering(502);
      const said = await through(async () => {
        await fetch(composio, { method: 'POST', body: '{}' });
        throw new ActionError({ code: 'transport_unreachable', message: '', status: 502, retryable: true });
      });
      expect(said).toBe('may have worked');
    });
  });
});
