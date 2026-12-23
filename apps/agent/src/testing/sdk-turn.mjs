// Runs one turn on the real Agent SDK with the options in argv[2], closed at its first message if they say so, and prints its session id, result, any errors and how long it took to close.
import { query } from '@anthropic-ai/claude-agent-sdk';

const { prompt, options, close = false } = JSON.parse(process.argv[2]);
let sessionId = null;
let result = null;
let errors = [];
let closedAt = null;
try {
  const turn = query({ prompt, options });
  for await (const message of turn) {
    if (close && closedAt === null) {
      closedAt = Date.now();
      turn.close();
    }
    if (message.session_id) sessionId = message.session_id;
    if (message.type === 'result') ({ subtype: result, errors = [] } = message);
  }
} catch (err) {
  result = 'threw';
  errors = [err instanceof Error ? err.message.slice(0, 500) : String(err)];
}
process.stdout.write(
  JSON.stringify({ sessionId, result, errors, ...(close && { closedInMs: Date.now() - closedAt }) }),
);
