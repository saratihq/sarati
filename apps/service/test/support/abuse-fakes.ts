import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** What a loopback fake was asked. */
export interface Asked {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** Answer 200 at once, then a byte at a time, never finishing: no pause long enough for an idle timer. */
function trickle(res: ServerResponse, start: string): void {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.write(start);
  const drip = setInterval(() => res.write(' '), 250);
  res.on('close', () => clearInterval(drip));
}

function collect(req: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => resolve(body));
  });
}

const SPENT = { success: false, 'error-codes': ['timeout-or-duplicate'] };

/** Cloudflare's siteverify on 127.0.0.1: a token it was told about answers as told, any other as an invalid response, each once — a second ask is a duplicate unless it is a retry under the first's idempotency key, and an expired token is one too — every answer a 500 while it is down, one that never finishes while it trickles, and none while it is held. */
export class SiteverifyFake {
  readonly asked: Asked[] = [];
  readonly answers = new Map<string, Record<string, unknown>>();
  down = false;
  trickles = false;
  url = '';
  private readonly redeemed = new Map<string, { key: string; answer: Record<string, unknown> }>();
  private readonly expired = new Set<string>();
  private readonly answeredAbout = new Set<string>();
  private readonly waiting: { token: string; done: () => void }[] = [];
  private gate: { arrived: () => void; opened: Promise<void> } | null = null;
  private readonly server = createServer((req, res) => {
    void collect(req).then(async (body) => {
      this.asked.push({ path: req.url ?? '', headers: req.headers, body });
      const gate = this.gate;
      if (gate) {
        gate.arrived();
        await gate.opened;
      }
      if (this.trickles) return trickle(res, '{"success":');
      const asked = JSON.parse(body || '{}') as { response?: string; idempotency_key?: string };
      const token = asked.response ?? '';
      const answer = this.down ? null : this.answerTo(token, asked.idempotency_key ?? '');
      res.writeHead(answer ? 200 : 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer ?? { error: 'down' }));
      this.answeredAbout.add(token);
      this.waiting.filter((w) => w.token === token).forEach((w) => w.done());
    });
  });

  private answerTo(token: string, key: string): Record<string, unknown> {
    const earlier = this.redeemed.get(token);
    if (earlier) return earlier.key === key ? earlier.answer : SPENT;
    const answer = this.expired.has(token)
      ? SPENT
      : (this.answers.get(token) ?? { success: false, 'error-codes': ['invalid-input-response'] });
    this.redeemed.set(token, { key, answer });
    return answer;
  }

  /** Let `token`'s five minutes pass: asked about it for the first time from now, it answers a duplicate. */
  expire(token: string): void {
    this.expired.add(token);
  }

  /** Park every ask from now until `release`; `arrived` resolves once one is parked. */
  hold(): { arrived: Promise<void>; release: () => void } {
    let arrived = (): void => undefined;
    let open = (): void => undefined;
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    this.gate = { arrived, opened: new Promise<void>((resolve) => (open = resolve)) };
    return {
      arrived: reached,
      release: () => {
        this.gate = null;
        open();
      },
    };
  }

  /** Resolves once it has answered an ask about `token`. */
  answered(token: string): Promise<void> {
    return new Promise((done) => {
      if (this.answeredAbout.has(token)) done();
      else this.waiting.push({ token, done });
    });
  }

  async start(): Promise<void> {
    this.url = `${await listen(this.server)}/turnstile/v0/siteverify`;
  }

  stop(): Promise<void> {
    return close(this.server);
  }

  /** A token that passes for `action` on `hostname`, as Cloudflare would vouch for one solved there. */
  pass(token: string, action: string, hostname = '127.0.0.1', extra: Record<string, unknown> = {}): string {
    this.answers.set(token, {
      success: true,
      hostname,
      action,
      challenge_ts: new Date().toISOString(),
      ...extra,
    });
    return token;
  }

  /** The tokens it was asked about, in order. */
  tokens(): string[] {
    return this.asked.map((a) => (JSON.parse(a.body) as { response: string }).response);
  }

  /** What it was asked about `token`, in order. */
  asksAbout(token: string): Record<string, unknown>[] {
    return this.asked
      .map((a) => JSON.parse(a.body) as Record<string, unknown>)
      .filter((body) => body.response === token);
  }
}

/** Have I Been Pwned's range API on 127.0.0.1: each prefix answers the suffixes it was given, padded with suffixes counted 0; every answer a 503 while it is down, and one that never finishes while it trickles. */
export class PwnedRangeFake {
  readonly asked: Asked[] = [];
  readonly ranges = new Map<string, string[]>();
  down = false;
  trickles = false;
  url = '';
  private readonly server = createServer((req, res) => {
    void collect(req).then((body) => {
      this.asked.push({ path: req.url ?? '', headers: req.headers, body });
      if (this.trickles) return trickle(res, '0018A45C4D1DEF81644B54AB7F969B88D65:0\r\n');
      if (this.down) {
        res.writeHead(503, { 'content-type': 'text/plain' });
        res.end('Service Unavailable');
        return;
      }
      const prefix = /^\/range\/([0-9A-F]{5})$/i.exec(req.url ?? '')?.[1]?.toUpperCase() ?? '';
      const lines = [
        ...(this.ranges.get(prefix) ?? []).map((suffix) => `${suffix}:42`),
        '0018A45C4D1DEF81644B54AB7F969B88D65:0',
        '00D4F6E8FA6EECAD2A3AA415EEC418D38EC:0',
      ];
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(lines.join('\r\n'));
    });
  });

  async start(): Promise<void> {
    this.url = await listen(this.server);
  }

  stop(): Promise<void> {
    return close(this.server);
  }

  /** Count `sha1` — the hex SHA-1 of a password — breached. */
  breach(sha1: string): void {
    const digest = sha1.toUpperCase();
    this.ranges.set(digest.slice(0, 5), [...(this.ranges.get(digest.slice(0, 5)) ?? []), digest.slice(5)]);
  }
}
