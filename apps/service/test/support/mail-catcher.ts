import type { AddressInfo } from 'node:net';

import { SMTPServer, type SMTPServerAddress } from 'smtp-server';

/** A message the catcher accepted: its envelope, the session it came in, its decoded subject and the two bodies. */
export interface CaughtMail {
  from: string;
  to: string[];
  user: string | null;
  secure: boolean;
  ehlo: string;
  headers: Map<string, string>;
  subject: string;
  text: string;
  html: string;
  raw: string;
}

/** An SMTP refusal: the reply code and its text, which the client is free to quote. */
export interface Refusal {
  code: number;
  message: string;
}

/** How the catcher behaves: TLS from the first byte or offered by STARTTLS (with `tls`), a login it requires, a sender, a recipient or a message it refuses, everybody's or one recipient's, the recipients whose message it keeps and then hangs up on unanswered, the queue id its acceptance names. */
export interface MailCatcherOptions {
  port?: number;
  tls?: { key: string | Buffer; cert: string | Buffer; implicit: boolean };
  login?: { username: string; password: string };
  refuseSender?: Refusal;
  refuseRecipient?: (address: string) => Refusal | null;
  refuseMessage?: Refusal | ((address: string) => Refusal | null);
  losesAnswer?: (address: string) => boolean;
  queuedAs?: string;
}

/** An SMTP server on 127.0.0.1 that keeps what it is sent. */
export interface MailCatcher {
  port: number;
  messages: CaughtMail[];
  /** The next message to arrive, or the first one not yet taken. */
  next(timeoutMs?: number): Promise<CaughtMail>;
  /** The first message to `address` under `subject` this has not returned yet, waiting for one to arrive. */
  to(address: string, subject: string, timeoutMs?: number): Promise<CaughtMail>;
  close(): Promise<void>;
}

type Part = { headers: Map<string, string>; body: string };

function splitHeaders(raw: string): Part {
  const at = raw.search(/\r?\n\r?\n/);
  const head = at < 0 ? raw : raw.slice(0, at);
  const body = at < 0 ? '' : raw.slice(at).replace(/^\r?\n\r?\n/, '');
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return { headers, body };
}

function decodeQuotedPrintable(text: string): string {
  const soft = text.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < soft.length; i++) {
    const hex = soft[i] === '=' ? /^[0-9A-F]{2}$/i.exec(soft.slice(i + 1, i + 3)) : null;
    if (hex) {
      bytes.push(parseInt(hex[0], 16));
      i += 2;
    } else {
      bytes.push(...Buffer.from(soft[i] ?? '', 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function decodeBody(part: Part): string {
  const encoding = (part.headers.get('content-transfer-encoding') ?? '').toLowerCase();
  if (encoding === 'base64') return Buffer.from(part.body.replace(/\s+/g, ''), 'base64').toString('utf8');
  if (encoding === 'quoted-printable') return decodeQuotedPrintable(part.body);
  return part.body;
}

function decodeWords(value: string): string {
  return value
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?utf-8\?([bq])\?([^?]*)\?=/gi, (_, kind: string, data: string) =>
      kind.toLowerCase() === 'b'
        ? Buffer.from(data, 'base64').toString('utf8')
        : decodeQuotedPrintable(data.replace(/_/g, ' ')),
    );
}

function leaves(part: Part): Part[] {
  const type = part.headers.get('content-type') ?? 'text/plain';
  const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
  if (!/^multipart\//i.test(type) || !boundary) return [part];
  return part.body
    .split(`--${boundary}`)
    .slice(1, -1)
    .flatMap((chunk) => leaves(splitHeaders(chunk.replace(/^\r?\n/, ''))));
}

/** A raw message as headers, subject and its text and HTML bodies. */
export function readMessage(raw: string): Pick<CaughtMail, 'headers' | 'subject' | 'text' | 'html'> {
  const top = splitHeaders(raw);
  const bodies = leaves(top);
  const body = (type: string): string =>
    bodies
      .filter((p) => (p.headers.get('content-type') ?? 'text/plain').toLowerCase().startsWith(type))
      .map(decodeBody)
      .join('');
  return {
    headers: top.headers,
    subject: decodeWords(top.headers.get('subject') ?? ''),
    text: body('text/plain'),
    html: body('text/html'),
  };
}

function refusal(found: Refusal): Error {
  return Object.assign(new Error(found.message), { responseCode: found.code });
}

// SMTPServer greets a client only after 100 ms, to catch one that talks first.
class PromptServer extends SMTPServer {
  override connect(...args: Parameters<SMTPServer['connect']>): void {
    const before = new Set(this.connections);
    super.connect(...args);
    for (const connection of this.connections) {
      if (before.has(connection)) continue;
      const greet = connection.connectionReady.bind(connection);
      connection.connectionReady = () => undefined;
      greet();
    }
  }
}

/** Start a catcher on 127.0.0.1; STARTTLS is offered only with `tls`, so a client never upgrades onto an untrusted certificate. */
export async function startMailCatcher(options: MailCatcherOptions = {}): Promise<MailCatcher> {
  const messages: CaughtMail[] = [];
  const waiting: Array<(mail: CaughtMail) => void> = [];
  const handed = new Set<CaughtMail>();
  let taken = 0;
  const { tls, login, refuseSender, refuseRecipient, refuseMessage, losesAnswer, queuedAs } = options;
  const server = new (tls ? SMTPServer : PromptServer)({
    secure: tls?.implicit ?? false,
    ...(tls ? { key: tls.key, cert: tls.cert } : {}),
    disabledCommands: tls ? [] : ['STARTTLS'],
    authOptional: !login,
    allowInsecureAuth: !tls,
    disableReverseLookup: true,
    logger: false,
    banner: 'Sarati mail catcher',
    onAuth(auth, _session, callback) {
      if (login && auth.username === login.username && auth.password === login.password) {
        callback(null, { user: auth.username });
        return;
      }
      callback(refusal({ code: 535, message: '5.7.8 Authentication credentials invalid' }));
    },
    onMailFrom(_address, _session, callback) {
      callback(refuseSender ? refusal(refuseSender) : null);
    },
    onRcptTo(address: SMTPServerAddress, _session, callback) {
      const refused = refuseRecipient?.(address.address);
      callback(refused ? refusal(refused) : null);
    },
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        const [recipient] = session.envelope.rcptTo;
        const refused =
          typeof refuseMessage === 'function' ? refuseMessage(recipient?.address ?? '') : refuseMessage;
        if (refused) {
          callback(refusal(refused));
          return;
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        const mail: CaughtMail = {
          from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
          to: session.envelope.rcptTo.map((r) => r.address),
          user: typeof session.user === 'string' ? session.user : null,
          secure: session.secure,
          ehlo: session.hostNameAppearsAs,
          raw,
          ...readMessage(raw),
        };
        messages.push(mail);
        waiting.shift()?.(mail);
        if (losesAnswer && mail.to.some(losesAnswer)) {
          for (const open of server.connections) if (open.id === session.id) open._socket.destroy();
          return;
        }
        callback(null, queuedAs ? `2.0.0 Ok: queued as ${queuedAs}` : undefined);
      });
    },
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve());
  });
  const port = (server.server.address() as AddressInfo).port;
  return {
    port,
    messages,
    next(timeoutMs = 10_000) {
      if (taken < messages.length) return Promise.resolve(messages[taken++] as CaughtMail);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no message reached the mail catcher')), timeoutMs);
        waiting.push((mail) => {
          clearTimeout(timer);
          taken++;
          resolve(mail);
        });
      });
    },
    async to(address, subject, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = messages.find(
          (mail) => !handed.has(mail) && mail.to.includes(address) && mail.subject === subject,
        );
        if (found) {
          handed.add(found);
          return found;
        }
        if (Date.now() > deadline) throw new Error(`no "${subject}" to ${address} reached the mail catcher`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
