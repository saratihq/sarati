import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { TracerProvider } from '@opentelemetry/sdk-trace';

import { Sender } from './sender';

/** Puts tracing in place for the whole process, sending to `address`; headers, time limit and compression the package takes from its own settings. */
export function startTracing(address: string): Sender {
  const sender = new Sender(new OTLPTraceExporter({ url: address }));
  const provider = new TracerProvider({
    // Written out rather than detected: the packages' detectors send the machine's name, its user and the full command line.
    resource: resourceFromAttributes({
      'service.name': process.env.OTEL_SERVICE_NAME?.trim() || 'sarati-service',
    }),
    spanProcessors: [sender],
  });
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  return sender;
}
