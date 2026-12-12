// Runs one turn on the real Agent SDK with the options in argv[2] and prints its session id, result and any errors.
import { query } from '@anthropic-ai/claude-agent-sdk';

const { prompt, options } = JSON.parse(process.argv[2]);
let sessionId = null;
let result = null;
let errors = [];
try {
  for await (const message of query({ prompt, options })) {
    if (message.session_id) sessionId = message.session_id;
    if (message.type === 'result') ({ subtype: result, errors = [] } = message);
  }
} catch (err) {
  result = 'threw';
  errors = [err instanceof Error ? err.message.slice(0, 500) : String(err)];
}
process.stdout.write(JSON.stringify({ sessionId, result, errors }));
