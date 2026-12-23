const { SpanKind, SpanStatusCode, context, trace } = require('@opentelemetry/api');
const { AsyncLocalStorageContextManager } = require('@opentelemetry/context-async-hooks');
const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-proto');
const { registerInstrumentations } = require('@opentelemetry/instrumentation');
const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
const { resourceFromAttributes } = require('@opentelemetry/resources');
const { BatchSpanProcessor, TracerProvider } = require('@opentelemetry/sdk-trace');

/** No entry is made for these requests, nor for what happens in them. */
const QUIET = new Set(['/api/health', '/api/ready', '/api/internal/platform-keys/anthropic']);

/** A request or step sends at most its slowest queries from SLOW_MS and its first failed ones; all others are only counted, so what is sent follows the requests, not how fast the machine is. */
const SLOW_MS = 5;
const SLOWEST = 2;
const FAILED = 3;
/** The same for the queries a request's run makes once it was answered, until a run has an entry of its own. */
const AFTERWARDS = 3;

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
  'sarati.queries.count': (v) => v,
  'sarati.queries.ms': (v) => v,
  'sarati.queries.failed': (v) => v,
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

const queriesOf = new WeakMap();

/** Counts a query on the request or step it belongs to; answers whether it is one to send now, because that has ended. */
function counted(above, query) {
  let sum = queriesOf.get(above);
  if (!sum) queriesOf.set(above, (sum = { count: 0, ms: 0, failed: 0, slowest: [], firstFailed: [], afterwards: 0 }));
  const ms = query.ended - query.began;
  const worth = query.code !== undefined || ms >= SLOW_MS;
  if (above.ended) return worth && (sum.afterwards += 1) <= AFTERWARDS;
  sum.count += 1;
  sum.ms += ms;
  if (query.code !== undefined) {
    sum.failed += 1;
    if (sum.firstFailed.length < FAILED) sum.firstFailed.push(query);
  } else if (worth) {
    sum.slowest.push(query);
    sum.slowest.sort((a, b) => b.ended - b.began - (a.ended - a.began));
    sum.slowest.length = Math.min(sum.slowest.length, SLOWEST);
  }
  return false;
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
  // 40 requests at once and a receiver that takes a second fill the package's 2,048; memory only while it is full, 14 MB.
  maxQueueSize: 8192,
  maxExportBatchSize: 512,
  scheduledDelayMillis: 5_000,
  exportTimeoutMillis: 10_000,
});

const provider = new TracerProvider({
  resource: resourceFromAttributes({ 'service.name': process.env.M_NAME }),
  spanProcessors: [
    {
      onStart: () => {},
      onEnd: (span) => {
        const entry = filtered(span);
        const sum = queriesOf.get(span);
        if (sum?.count) {
          entry.attributes['sarati.queries.count'] = sum.count;
          entry.attributes['sarati.queries.ms'] = sum.ms;
          if (sum.failed) entry.attributes['sarati.queries.failed'] = sum.failed;
        }
        counts.handed += 1;
        batch.onEnd(entry);
        for (const query of sum ? [...sum.slowest.splice(0), ...sum.firstFailed.splice(0)] : []) send(span, query);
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
      ignoreIncomingRequestHook: (request) => QUIET.has(request.url.split('?')[0]),
      applyCustomAttributesOnSpan: (span, request) => {
        if (typeof request.route?.path === 'string') span.setAttribute('http.route', request.route.path);
      },
    }),
  ],
});

const tracer = provider.getTracer('sarati');

/** The entry of a query that is over, made with the times it had. */
function send(above, { began, ended, text, code }) {
  const failed = code === undefined ? {} : { 'db.response.status_code': code, 'error.type': code };
  const attributes = { 'db.system.name': 'postgresql', 'db.query.text': text, ...failed };
  const span = tracer.startSpan(
    'query',
    { kind: SpanKind.CLIENT, startTime: began, attributes },
    trace.setSpan(context.active(), above),
  );
  if (failed['error.type']) span.setStatus({ code: SpanStatusCode.ERROR });
  span.end(ended);
}

/** Watches every query of the app's database package, and makes no entry before it is known to be sent. */
function watchQueries({ Client }) {
  const { query } = Client.prototype;
  const now = () => performance.timeOrigin + performance.now();
  Client.prototype.query = function (...args) {
    const active = context.active();
    const above = trace.getSpan(active);
    if (!above || typeof args[0]?.submit === 'function') return query.apply(this, args);
    const began = now();
    const text = typeof args[0] === 'string' ? args[0] : args[0].text;
    const over = (err) => {
      const done = { began, ended: now(), text, code: err ? String(err.code ?? 'error') : undefined };
      if (counted(above, done)) send(above, done);
    };
    const callback = args.at(-1);
    if (typeof callback === 'function') {
      args[args.length - 1] = context.bind(active, function (err, result) {
        over(err);
        return callback.call(this, err, result);
      });
      return query.apply(this, args);
    }
    return query.apply(this, args).then(
      (result) => {
        over();
        return result;
      },
      (err) => {
        over(err);
        throw err;
      },
    );
  };
}
if (process.env.M_NAME === 'sarati-service') watchQueries(require(`${process.cwd()}/node_modules/pg`));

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
