import { writeSync } from 'node:fs';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

import { trace } from '@opentelemetry/api';

/** More than twice what the queue takes. */
const ENTRIES = 20_000;

// Preloaded into a service under test: at each SIGWINCH it makes that many trace entries at once, and says how much memory is in use after them.
setFlagsFromString('--expose_gc');
const collectGarbage = runInNewContext('gc') as () => void;
let times = 0;
process.on('SIGWINCH', () => {
  const tracer = trace.getTracer('test');
  for (let i = 0; i < ENTRIES; i += 1) {
    const attributes = {
      'http.request.method': 'GET',
      'http.response.status_code': 200,
      'sarati.queries.ms': i,
    };
    tracer.startSpan('request', { attributes }).end();
  }
  collectGarbage();
  writeSync(1, `in use ${++times}: ${process.memoryUsage().heapUsed}\n`);
});
