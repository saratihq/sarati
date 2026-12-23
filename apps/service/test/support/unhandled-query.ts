import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { Client } from 'pg';

import { watchQueries } from '../../src/tracing/on/queries';

// A process of its own, since Jest takes an unhandled error itself: a query fails in a traced request, and nobody handles it.
async function main(): Promise<void> {
  trace.setGlobalTracerProvider(new TracerProvider());
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  watchQueries();
  const client = new Client({ connectionString: process.argv[2] });
  await client.connect();
  trace.getTracer('test').startActiveSpan('request', (span) => {
    void client.query('SELECT 1 / 0');
    span.end();
  });
  await client.query('SELECT pg_sleep(0.1)');
  await client.end();
}

void main();
