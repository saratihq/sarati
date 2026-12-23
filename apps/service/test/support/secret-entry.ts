import { writeSync } from 'node:fs';

import { context, createTraceState, SpanStatusCode, trace } from '@opentelemetry/api';

// Preloaded into a service under test: at each SIGWINCH, which Nest does not take for a stop as it does SIGUSR2, it makes one trace entry with a secret in every place that takes a text.
process.on('SIGWINCH', () => {
  const caller = {
    traceId: '0af7651916cd43dd8448eb211c80319c',
    spanId: 'b7ad6b7169203331',
    traceFlags: 1,
    traceState: createTraceState('vendor=key-7-state'),
  };
  const span = trace.getTracer('key-7-scope', 'key-7-version').startSpan(
    'key-7-name',
    {
      attributes: {
        'db.system.name': 'postgresql',
        'db.query.text': `SELECT seen FROM t WHERE a = 'key-7' AND b = E'it\\'s key-7' AND c = $x$key-7$x$`,
        'db.query.parameter.0': 'key-7-parameter',
        'error.type': 'key-7-error',
        'url.full': 'https://user:key-7@example.com/key-7?token=key-7',
        'client.address': 'key-7-address',
      },
    },
    trace.setSpanContext(context.active(), caller),
  );
  span.recordException(new Error('key-7-message'));
  span.addEvent('key-7-event', { any: 'key-7-field' });
  span.addLink({ context: caller, attributes: { any: 'key-7-link' } });
  span.setStatus({ code: SpanStatusCode.ERROR, message: 'key-7-status' });
  span.end();
  writeSync(1, 'entry made\n');
});
