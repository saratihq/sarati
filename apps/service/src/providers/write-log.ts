import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';

import { ActionError, type FetchLike, guardedFetch, type Transport } from '@sarati/actions-sdk';

import { bothSent, type Sent } from '../runtime/what-was-sent';

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const REQUEST_TIMEOUT = 408;
// Answers after which the client fetches another page and shows what that one says, never what became of the write.
const SEE_ELSEWHERE = new Set([301, 302, 303]);

/** One write as it goes out, its redirects included. */
interface Write {
  /** Whether the network client took it up, and whether it wrote any of it to a connection. */
  taken: boolean;
  sent: boolean;
  /** Whether an answer began to arrive, from the app or from what stands before it. */
  answered: boolean;
  seeElsewhere: boolean;
  signal: AbortSignal | null | undefined;
  /** Set once it is over; `whole` when that was with a whole answer. */
  over?: { sent: Sent | undefined; whole: boolean };
}

const writes = new AsyncLocalStorage<Write>();
const requests = new WeakMap<object, Write>();

interface NetworkEvent {
  request: { method: string };
  response?: { statusCode: number };
}

const writeOf = (event: unknown): Write | undefined => requests.get((event as NetworkEvent).request);

subscribe('undici:request:create', (event) => {
  const { request } = event as NetworkEvent;
  const write = writes.getStore();
  // A proxy's tunnel carries nothing of the write yet.
  if (!write || request.method === 'CONNECT') return;
  write.taken = true;
  requests.set(request, write);
});
subscribe('undici:client:sendHeaders', (event) => {
  const write = writeOf(event);
  if (write) write.sent = true;
});
subscribe('undici:request:headers', (event) => {
  const write = writeOf(event);
  if (!write) return;
  write.answered = true;
  if (SEE_ELSEWHERE.has((event as NetworkEvent).response!.statusCode)) write.seeElsewhere = true;
});

/** Follows every write one try of a step sends, as the network has it: what an error says can hide that an earlier one worked. */
export class WriteLog {
  private readonly sent: Write[] = [];

  /** What the writes of a step that failed with `err` were together. */
  sentBefore(err: unknown): Sent | undefined {
    const last = this.sent.length - 1;
    return this.sent
      .map((write, i) => (i === last && write.over?.whole && appSaidNo(err) ? 'refused' : sentOf(write)))
      .reduce(bothSent, 'nothing');
  }

  /** The network hop of a credential of the person's own. */
  fetch(inner: FetchLike = guardedFetch): FetchLike {
    return (input, init) => this.follow(init?.method ?? 'GET', init?.signal, () => inner(input, init));
  }

  /** The managed hop, whose own request is always a POST: the app's request is the one inside it. */
  transport(inner: Transport): Transport {
    return {
      kind: inner.kind,
      ...(inner.redact ? { redact: (text: string) => inner.redact!(text) } : {}),
      send: (request) => this.follow(request.method, request.signal, () => inner.send(request)),
    };
  }

  private async follow<T extends { status: number }>(
    method: string,
    signal: Write['signal'],
    send: () => Promise<T>,
  ): Promise<T> {
    if (READS.has(method.toUpperCase())) return send();
    const write: Write = { taken: false, sent: false, answered: false, seeElsewhere: false, signal };
    this.sent.push(write);
    try {
      const answer = await writes.run(write, send);
      const refused = !write.seeElsewhere && saidNo(answer.status);
      write.over = { sent: refused ? 'refused' : undefined, whole: true };
      return answer;
    } catch (err) {
      write.over = { sent: cutOff(write, write.sent || mayBeLost(write, err)), whole: false };
      throw err;
    }
  }
}

// A 408 is a server, or one before it, that stopped waiting: what it had by then may have been taken up.
const saidNo = (status: number): boolean => status >= 400 && status < 500 && status !== REQUEST_TIMEOUT;

// Some apps, Slack among them, say no in the body of a 200, which the action reads and throws as this.
const appSaidNo = (err: unknown): boolean =>
  err instanceof ActionError && err.code === 'provider_error' && saidNo(err.status);

// Nothing seen on the network says nothing when the error itself speaks of a request under way.
const mayBeLost = ({ taken }: Write, err: unknown): boolean =>
  !taken &&
  err instanceof ActionError &&
  (err.code === 'transport_interrupted' || err.code === 'transport_timeout');

const cutOff = ({ answered }: Write, went: boolean): Sent | undefined => {
  if (!went) return 'nothing';
  return answered ? undefined : 'unanswered';
};

// One still open when its step has failed was cut off by a time limit, or goes on beside what failed.
const sentOf = (write: Write): Sent | undefined => {
  if (write.over) return write.over.sent;
  return write.signal?.aborted ? cutOff(write, write.sent) : undefined;
};
