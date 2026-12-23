import {
  createTraceState,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
  type SpanContext,
} from '@opentelemetry/api';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';

import { filtered } from './filter';

/** Every place of an entry that takes a text, each with a secret of its own. */
const PLACES = [
  'name',
  'field nobody listed',
  'http.request.method',
  'http.route',
  'http.response.status_code',
  'db.system.name',
  'db.query.text',
  'db.response.status_code',
  'error.type',
  'sarati.queries.count',
  'sarati.queries.ms',
  'sarati.queries.failed',
  'gen_ai.operation.name',
  'gen_ai.provider.name',
  'gen_ai.request.model',
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.cache_read.input_tokens',
  'gen_ai.usage.cache_write.input_tokens',
  'gen_ai.usage.output_tokens',
  'gen_ai.input.messages',
  'gen_ai.output.messages',
  'gen_ai.system_instructions',
  'trace state',
  'parent trace state',
  'event name',
  'event field',
  'exception message',
  'exception stack',
  'link field',
  'link trace state',
  'status message',
  'scope name',
  'scope version',
] as const;
const secret = (place: (typeof PLACES)[number]): string => `key-7-${PLACES.indexOf(place)}-end`;

const ids = (place: (typeof PLACES)[number]): SpanContext => ({
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
  traceFlags: TraceFlags.SAMPLED,
  isRemote: true,
  traceState: createTraceState(`other=${secret(place)}`),
});

function entry(fields: Record<string, string | number>, fill?: (span: ReturnType<typeof start>) => void) {
  const span = start(fields);
  fill?.(span);
  span.end();
  return made.getFinishedSpans().at(-1)!;
}
const made = new InMemorySpanExporter();
const provider = new TracerProvider({
  resource: resourceFromAttributes({ 'service.name': 'sarati-service' }),
  spanProcessors: [new SimpleSpanProcessor({ exporter: made })],
});
const start = (attributes: Record<string, string | number>) =>
  provider
    .getTracer(secret('scope name'), secret('scope version'))
    .startSpan(
      secret('name'),
      { kind: SpanKind.SERVER, attributes },
      trace.setSpanContext(ROOT_CONTEXT, ids('trace state')),
    );

const sentBytes = (span: Parameters<typeof filtered>[0]): string =>
  Buffer.from(ProtobufTraceSerializer.serializeRequest([span])!).toString('utf8');

describe('the filter, the only way out of the process', () => {
  it('lets no secret out, wherever in an entry it stands', () => {
    const fields = Object.fromEntries(
      PLACES.slice(1, PLACES.indexOf('trace state')).map(
        (place) => [place, secret(place)] as [string, string],
      ),
    );
    fields['http.route'] = `/api/hooks/:id?key=${secret('http.route')}`;
    fields['db.query.text'] = `SELECT a FROM t WHERE b = '${secret('db.query.text')}'`;
    const span = entry(fields, (open) => {
      const failure = new Error(secret('exception message'));
      failure.stack = secret('exception stack');
      open.recordException(failure);
      open.addEvent(secret('event name'), { any: secret('event field') });
      open.addLink({ context: ids('link trace state'), attributes: { any: secret('link field') } });
      open.setStatus({ code: SpanStatusCode.ERROR, message: secret('status message') });
    });
    Object.assign(span, { parentSpanContext: ids('parent trace state') });

    // As the packages would send it: everything is in there, so the search below would find it.
    const unfiltered = sentBytes(span) + JSON.stringify(span.parentSpanContext?.traceState?.serialize());
    expect(PLACES.filter((place) => !unfiltered.includes(secret(place)))).toEqual([]);

    const sent = filtered(span);
    expect(sentBytes(sent)).toContain('SELECT a FROM t WHERE b = ?');
    for (const text of [sentBytes(sent), JSON.stringify(sent), JSON.stringify(sent.spanContext())]) {
      expect(PLACES.filter((place) => text.includes(secret(place)))).toEqual([]);
      expect(text).not.toContain('key-7');
    }
    expect([sent.spanContext().traceState, sent.parentSpanContext?.traceState]).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('sends a request as its method, route, status and queries', () => {
    const fields = {
      'http.request.method': 'POST',
      'http.route': '/api/hooks/:id/:env',
      'http.response.status_code': 500,
      'error.type': '500',
      'sarati.queries.count': 7,
      'sarati.queries.ms': 12.5,
      'sarati.queries.failed': 1,
    };
    const span = entry(
      { ...fields, 'client.address': '203.0.113.9', 'user_agent.original': 'Browser' },
      (open) => open.setStatus({ code: SpanStatusCode.ERROR }),
    );
    expect(filtered(span)).toMatchObject({
      name: 'POST /api/hooks/:id/:env',
      kind: SpanKind.SERVER,
      startTime: span.startTime,
      duration: span.duration,
      status: { code: SpanStatusCode.ERROR },
      instrumentationScope: { name: 'sarati' },
    });
    expect(filtered(span).attributes).toEqual(fields);
    expect(filtered(span).resource.attributes).toEqual({ 'service.name': 'sarati-service' });
  });

  it('sends an AI call as its model, tokens and failure', () => {
    const fields = {
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': 'claude-opus-4-8',
      'gen_ai.usage.input_tokens': 3210,
      'gen_ai.usage.cache_read.input_tokens': 200,
      'gen_ai.usage.cache_write.input_tokens': 3000,
      'gen_ai.usage.output_tokens': 40,
      'error.type': 'error',
    };
    const sent = filtered(
      entry({ ...fields, 'gen_ai.conversation.id': 'b602e6c9', 'gen_ai.output.length': 12 }),
    );
    expect(sent.name).toBe('invoke_agent claude-opus-4-8');
    expect(sent.attributes).toEqual(fields);
  });

  it.each([
    ['claude-opus-4-8', 'claude-opus-4-8'],
    ['claude-sonnet-5-5[1m]', 'claude-sonnet-5-5[1m]'],
    ['claude-', '_OTHER'],
    ['claude-opus of our customer', '_OTHER'],
    ['my-own-gateway/secret', '_OTHER'],
  ])('sends the model %j as %j', (model, sent) => {
    expect(filtered(entry({ 'gen_ai.request.model': model })).attributes).toEqual({
      'gen_ai.request.model': sent,
    });
  });

  it('sends of a statement it cannot read for certain only its kind', () => {
    const span = entry({ 'db.system.name': 'postgresql', 'db.query.text': `SELECT a, 'not closed` });
    expect(filtered(span).attributes).toEqual({
      'db.system.name': 'postgresql',
      'db.operation.name': 'SELECT',
    });
  });

  it('keeps an entry in its trace, under the one it belongs to', () => {
    const span = entry({});
    const { traceId, spanId } = span.spanContext();
    expect(filtered(span).spanContext()).toMatchObject({ traceId, spanId, traceFlags: TraceFlags.SAMPLED });
    expect(filtered(span).parentSpanContext).toMatchObject({ traceId, spanId: 'b7ad6b7169203331' });
  });

  it.each([
    ['/', true],
    ['/api/workflows/:workflowId/runs', true],
    ['/.well-known/oauth-protected-resource/*path', true],
    ['/api/hooks/f3c1a2', false],
    ['/api/hooks/kQxZpLwT', false],
    ['/api/invites/someone@example.com', false],
    ['/api/runs?key=abc', false],
    ['api/runs', false],
  ])('of the route %s it is %s that it leaves', (route, leaves) => {
    expect(filtered(entry({ 'http.route': route })).attributes).toEqual(
      leaves ? { 'http.route': route } : {},
    );
  });

  it.each([
    [{ 'http.request.method': 'GET' }, 'GET'],
    [{ 'http.request.method': 'BREW' }, '_OTHER'],
    [{ 'db.query.text': 'update t set a = 1' }, 'UPDATE'],
    [{ 'db.query.text': `'x'` }, 'OTHER'],
    [{}, 'entry'],
  ])('names %j %s', (fields, name) => {
    expect(filtered(entry(fields as Record<string, string>)).name).toBe(name);
  });

  it.each([
    ['23505', '23505'],
    ['404', '404'],
    ['ECONNREFUSED', 'ECONNREFUSED'],
    ['duplicate key (email)=(a@b.c)', 'error'],
    ['TypeError: x', 'error'],
  ])('says of the error %j only %j', (type, sent) => {
    expect(filtered(entry({ 'error.type': type })).attributes).toEqual({ 'error.type': sent });
  });
});
