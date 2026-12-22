const { SpanKind, context, trace } = require('@opentelemetry/api');
const { AsyncLocalStorageContextManager } = require('@opentelemetry/context-async-hooks');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-proto');
const { registerInstrumentations } = require('@opentelemetry/instrumentation');
const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
const { PgInstrumentation } = require('@opentelemetry/instrumentation-pg');
const { resourceFromAttributes } = require('@opentelemetry/resources');
const { BatchSpanProcessor, TracerProvider } = require('@opentelemetry/sdk-trace');

const counts = { handed: 0, sent: 0, failed: 0 };

/** SQL with every quoted text and number replaced. */
const withoutValues = (sql) => sql.replace(/'(?:[^']|'')*'|(?<![\w$])\d+(?:\.\d+)?/g, '?');

/** The only fields an entry leaves with, each by its own rule; what a package adds beside them is dropped. */
const SENT = {
  'http.request.method': (v) => v,
  'http.route': (v) => v,
  'http.response.status_code': (v) => v,
  'db.system.name': (v) => v,
  'db.query.text': withoutValues,
  'db.response.status_code': (v) => v,
  'error.type': (v) => v,
};

/** Built from what is sent, since the packages' own names carry the database's name. */
const nameOf = (sent) => {
  if (sent['http.request.method']) return `${sent['http.request.method']} ${sent['http.route'] ?? ''}`.trim();
  if (sent['db.system.name'])
    return /^\s*([a-z]+)/i.exec(sent['db.query.text'] ?? '')?.[1].toUpperCase() ?? 'query';
  return 'step';
};

function filtered(span) {
  const spanContext = span.spanContext();
  const attributes = {};
  for (const [field, rule] of Object.entries(SENT))
    if (span.attributes[field] !== undefined) attributes[field] = rule(span.attributes[field]);
  return {
    name: nameOf(attributes),
    kind: span.kind,
    spanContext: () => spanContext,
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    duration: span.duration,
    status: { code: span.status.code },
    attributes,
    links: [],
    events: [],
    ended: true,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}

const sender = new OTLPTraceExporter({ url: process.env.M_RECEIVER, timeoutMillis: 10_000 });
const batch = new BatchSpanProcessor({
  exporter: {
    export: (spans, done) =>
      sender.export(spans, (result) => {
        counts[result.code === 0 ? 'sent' : 'failed'] += spans.length;
        done(result);
      }),
    shutdown: () => sender.shutdown(),
    forceFlush: () => sender.forceFlush(),
  },
  maxQueueSize: 2048,
  maxExportBatchSize: 512,
  scheduledDelayMillis: 5_000,
  exportTimeoutMillis: 10_000,
});

const provider = new TracerProvider({
  resource: resourceFromAttributes({ 'service.name': process.env.M_NAME }),
  spanProcessors: [
    {
      onStart: () => undefined,
      onEnd: (span) => {
        counts.handed += 1;
        batch.onEnd(filtered(span));
      },
      shutdown: () => batch.shutdown(),
      forceFlush: () => batch.forceFlush(),
    },
  ],
});
trace.setGlobalTracerProvider(provider);
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());

registerInstrumentations({
  tracerProvider: provider,
  instrumentations: [
    new HttpInstrumentation({
      disableOutgoingRequestInstrumentation: true,
      applyCustomAttributesOnSpan: (span, request) => {
        if (typeof request.route?.path === 'string') span.setAttribute('http.route', request.route.path);
      },
    }),
    new PgInstrumentation({ requireParentSpan: true, ignoreConnectSpans: true }),
  ],
});

const tracer = provider.getTracer('sarati');
const step = (body) =>
  tracer.startActiveSpan('step', { kind: SpanKind.INTERNAL }, async (span) => {
    try {
      return await body();
    } finally {
      span.end();
    }
  });

/** What became of the entries so far; the batch drops silently what comes on top of a full queue. */
async function delivered() {
  const { handed } = counts;
  await batch.forceFlush();
  const { sent, failed } = counts;
  return { sent, failed, lost: Math.max(0, handed - sent - failed) };
}

module.exports = { delivered, step };
