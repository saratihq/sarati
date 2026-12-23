import type { ServerResponse } from 'node:http';

type StreamEvent = { type: string } & Record<string, unknown>;

/** One answer of a stand-in for Anthropic's API: a message of one block. */
interface Answer {
  message: { id: string; model: string };
  /** The tokens it counts as read. */
  usage: Record<string, number>;
  output_tokens: number;
  stop_reason: string;
  content_block: object;
  deltas: object[];
}

/** The events that API streams for `answer`; the last three end it. */
export function answerEvents(answer: Answer): StreamEvent[] {
  const { message, usage, output_tokens, stop_reason, content_block, deltas } = answer;
  const start = { type: 'message', role: 'assistant', stop_sequence: null, content: [], stop_reason: null };
  return [
    { type: 'message_start', message: { ...message, ...start, usage: { ...usage, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block },
    ...deltas.map((delta) => ({ type: 'content_block_delta', index: 0, delta })),
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason }, usage: { output_tokens } },
    { type: 'message_stop' },
  ];
}

/** Sends `events` as that API does, and leaves the answer open. */
export function streamEvents(res: ServerResponse, events: StreamEvent[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}
