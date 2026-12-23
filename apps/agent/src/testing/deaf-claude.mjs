// Stands in for the Claude Code program at its worst: it answers one turn's first words and then hears neither the end of its input nor SIGTERM.
import { createInterface } from 'node:readline';

const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
process.on('SIGTERM', () => undefined);
createInterface({ input: process.stdin }).on('line', (line) => {
  const { type, request_id } = JSON.parse(line);
  if (type !== 'control_request') return;
  out({ type: 'control_response', response: { subtype: 'success', request_id, response: {} } });
});
out({ type: 'system', subtype: 'init', session_id: 'deaf' });
setInterval(() => undefined, 1_000);
