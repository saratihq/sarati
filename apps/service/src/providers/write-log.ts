import { AsyncLocalStorage } from 'node:async_hooks';
import { type ChannelListener, subscribe, unsubscribe } from 'node:diagnostics_channel';

import { ActionError, type FetchLike, guardedFetch, type Transport } from '@sarati/actions-sdk';

import { isRecord } from '../common/json-util';
import { bothSent, type Sent } from '../runtime/what-was-sent';

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const REQUEST_TIMEOUT = 408;
// Answers after which the client fetches another page and shows what that one says, never what became of the write.
const SEE_ELSEWHERE = new Set([301, 302, 303]);

/** One write as it goes out, its redirects included. */
interface Write {
  /** A read some address may act on all the same, of which no answer tells. */
  mayAct: boolean;
  /** Whether the network client took it up, and whether it wrote any of it to a connection. */
  taken: boolean;
  sent: boolean;
  /** Whether an answer began to arrive, from the app or from what stands before it. */
  answered: boolean;
  /** Whether the answer to its last request came whole. */
  whole: boolean;
  seeElsewhere: boolean;
  signal: AbortSignal | null | undefined;
  /** Set once it is over: with an answer, which may still be on its way, or cut off. */
  over?: { status: number } | { sent: Sent | undefined };
}

const writes = new AsyncLocalStorage<Write>();
const requests = new WeakMap<object, Write>();

interface NetworkEvent {
  request: { method: string };
  response?: { statusCode: number };
}

const writeOf = (event: unknown): Write | undefined => requests.get((event as NetworkEvent).request);

const listeners: ReadonlyArray<[channel: string, listener: ChannelListener]> = [
  [
    'undici:request:create',
    (event) => {
      const { request } = event as NetworkEvent;
      const write = writes.getStore();
      // A proxy's tunnel carries nothing of the write yet.
      if (!write || request.method === 'CONNECT') return;
      write.taken = true;
      write.whole = false;
      requests.set(request, write);
    },
  ],
  [
    'undici:client:sendHeaders',
    (event) => {
      const write = writeOf(event);
      if (write) write.sent = true;
    },
  ],
  [
    'undici:request:headers',
    (event) => {
      const write = writeOf(event);
      if (!write) return;
      write.answered = true;
      if (SEE_ELSEWHERE.has((event as NetworkEvent).response!.statusCode)) write.seeElsewhere = true;
    },
  ],
  [
    'undici:request:trailers',
    (event) => {
      const write = writeOf(event);
      if (write) write.whole = true;
    },
  ],
];

// The channels are the whole process's and hold on to whoever listens, so nobody does while no step runs.
let logsOpen = 0;

/** Follows every write one try of a step sends, until closed, as the network has it: what an error says can hide that an earlier one worked. */
export class WriteLog {
  private readonly sent: Write[] = [];
  /** The last request, unless it was a read. */
  private last?: Write;

  /** `readsMayAct` where a person picks the address: some act on a GET. */
  constructor(private readonly opts: { readsMayAct?: boolean } = {}) {
    if (logsOpen++ === 0) for (const [channel, listener] of listeners) subscribe(channel, listener);
  }

  /** Called once, when the try is over. */
  close(): void {
    if (--logsOpen === 0) for (const [channel, listener] of listeners) unsubscribe(channel, listener);
  }

  /** What the writes of a step that failed with `err` were together. */
  sentBefore(err: unknown): Sent | undefined {
    return this.sent
      .map((write) =>
        write === this.last && answeredWhole(write) && slackSaidNo(err) ? 'refused' : sentOf(write),
      )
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
    const reads = READS.has(method.toUpperCase());
    this.last = undefined;
    if (reads && !this.opts.readsMayAct) return send();
    const write: Write = {
      mayAct: reads,
      taken: false,
      sent: false,
      answered: false,
      whole: false,
      seeElsewhere: false,
      signal,
    };
    this.sent.push(write);
    this.last = write;
    try {
      const answer = await writes.run(write, send);
      write.over = { status: answer.status };
      return answer;
    } catch (err) {
      write.over = { sent: cutOff(write, write.sent || mayBeLost(write, err)) };
      throw err;
    }
  }
}

// A 408 is a server, or one before it, that stopped waiting: what it had by then may have been taken up.
const saidNo = (status: number): boolean => status >= 400 && status < 500 && status !== REQUEST_TIMEOUT;

// Slack says no in the body of a 200, which its action throws as this. Others, Linear among them, name an error there beside what they did; `unknown_error` is an answer that isn't Slack's.
const slackSaidNo = (err: unknown): boolean =>
  err instanceof ActionError &&
  err.code === 'provider_error' &&
  saidNo(err.status) &&
  isRecord(err.detail) &&
  err.detail.provider === 'slack' &&
  err.detail.error !== 'unknown_error';

// Nothing seen on the network says nothing when the error itself speaks of a request under way.
const mayBeLost = ({ taken }: Write, err: unknown): boolean =>
  !taken &&
  err instanceof ActionError &&
  (err.code === 'transport_interrupted' || err.code === 'transport_timeout');

const cutOff = ({ answered }: Write, went: boolean): Sent | undefined => {
  if (!went) return 'nothing';
  return answered ? undefined : 'unanswered';
};

// An answer the network doesn't show is taken as whole.
const answeredWhole = ({ over, taken, whole }: Write): boolean =>
  over !== undefined && 'status' in over && (whole || !taken);

// One still open when its step has failed was cut off by a time limit, or goes on beside what failed.
const sentOf = (write: Write): Sent | undefined => {
  const what = seenOf(write);
  return write.mayAct && what !== 'nothing' ? undefined : what;
};

const seenOf = (write: Write): Sent | undefined => {
  const { over, seeElsewhere } = write;
  if (over && 'status' in over)
    return answeredWhole(write) && !seeElsewhere && saidNo(over.status) ? 'refused' : undefined;
  if (over) return over.sent;
  return write.signal?.aborted ? cutOff(write, write.sent) : undefined;
};
