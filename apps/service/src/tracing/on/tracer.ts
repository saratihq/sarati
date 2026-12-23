import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { TracerProvider } from '@opentelemetry/sdk-trace';

const provider = new TracerProvider({
  // Written out rather than detected: the packages' detectors send the machine's name, its user and the full command line.
  resource: resourceFromAttributes({
    'service.name': process.env.OTEL_SERVICE_NAME?.trim() || 'sarati-service',
  }),
});
trace.setGlobalTracerProvider(provider);
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
