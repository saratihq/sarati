import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ParentBasedSampler, TraceIdRatioBasedSampler, TracerProvider } from '@opentelemetry/sdk-trace';

import { ids } from './ids';
import { QuerySums, watchQueries } from './queries';
import { watchRequests } from './requests';
import { Sender } from './sender';

/** Puts tracing in place for the whole process, `service`, sending a `share` of its requests to `address`; headers, time limit and compression the package takes from its own settings. */
export function startTracing(
  service: string,
  { address, share }: { address: string; share: number },
): Sender {
  const sender = new Sender(new OTLPTraceExporter({ url: address }));
  const provider = new TracerProvider({
    // Written out rather than detected: the packages' detectors send the machine's name, its user and the full command line.
    resource: resourceFromAttributes({
      'service.name': process.env.OTEL_SERVICE_NAME?.trim() || service,
    }),
    idGenerator: ids,
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(share) }),
    spanProcessors: [new QuerySums(), sender],
  });
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  watchRequests();
  watchQueries();
  return sender;
}
