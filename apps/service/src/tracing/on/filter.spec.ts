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

import { loadComposioCatalog, sdkCatalogEntries } from '../../providers/sdk-actions.registry';
import { FIELDS, filtered } from './filter';

/** Every place of an entry that takes a text, each with a secret of its own. */
const PLACES = [
  'name',
  'field nobody listed',
  'http.request.method',
  'http.route',
  'http.response.status_code',
  'sarati.broken_off',
  'db.system.name',
  'db.query.text',
  'db.response.status_code',
  'error.type',
  'sarati.queries.count',
  'sarati.queries.ms',
  'sarati.queries.failed',
  'sarati.kind',
  'sarati.run.id',
  'sarati.workflow',
  'sarati.action',
  'sarati.steps.count',
  'sarati.steps.failed',
  'sarati.cancelled',
  'gen_ai.operation.name',
  'gen_ai.provider.name',
  'gen_ai.request.model',
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.cache_read.input_tokens',
  'gen_ai.usage.cache_creation.input_tokens',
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
/** The id of a workflow. */
const OPENS = 'b3e0c1de-52a4-4c07-8f6e-1d2c3b4a5968';
const secret = (place: (typeof PLACES)[number]): string => `key-7-${PLACES.indexOf(place)}-end`;

const ids = (place: (typeof PLACES)[number]): SpanContext => ({
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
  traceFlags: TraceFlags.SAMPLED,
  isRemote: true,
  traceState: createTraceState(`other=${secret(place)}`),
});

function entry(
  fields: Record<string, string | number | boolean>,
  fill?: (span: ReturnType<typeof start>) => void,
) {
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
const start = (attributes: Record<string, string | number | boolean>) =>
  provider
    .getTracer(secret('scope name'), secret('scope version'))
    .startSpan(
      secret('name'),
      { kind: SpanKind.SERVER, attributes },
      trace.setSpanContext(ROOT_CONTEXT, ids('trace state')),
    );

const sentBytes = (span: Parameters<typeof filtered>[0]): string =>
  Buffer.from(ProtobufTraceSerializer.serializeRequest([span])!).toString('utf8');

const SUMS = { 'sarati.queries.count': 41, 'sarati.queries.ms': 9.5, 'sarati.queries.failed': 40 };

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

  it("lists fields under OpenTelemetry's own names or ours, each with its place in the search for secrets", () => {
    const names = jest.requireActual<object>('@opentelemetry/semantic-conventions/incubating');
    const official = new Set<unknown>(Object.values(names));
    const fields = Object.keys(FIELDS);
    expect(fields.filter((field) => !official.has(field) && !field.startsWith('sarati.'))).toEqual([]);
    expect(PLACES).toEqual(expect.arrayContaining(fields));
  });

  it('sends of a request broken off before its answer that it was, and no status', () => {
    const fields = { 'http.request.method': 'POST', 'http.route': '/api/deploy', 'sarati.broken_off': true };
    const span = entry({ ...fields, 'http.response.status_code': 'none' });
    expect(filtered(span).attributes).toEqual(fields);
  });

  it('sends a run as its id, its workflow as nobody else can use it, and its steps', () => {
    const fields = {
      'sarati.kind': 'run',
      'sarati.run.id': '6f1c2f0e-3a57-4b1c-9d0f-2f1f6a7f9b10',
      'sarati.steps.count': 12,
      'sarati.steps.failed': 1,
    };
    const sent = filtered(entry({ ...fields, 'sarati.workflow': OPENS }));
    expect(sent.name).toBe('run');
    // As `encode(sha256(id::text::bytea), 'hex')` begins in Postgres.
    expect(sent.attributes).toEqual({ ...fields, 'sarati.workflow': '554aaeefa88c3d15' });
  });

  it('sends a step as its action, or as its kind', () => {
    const step = { 'sarati.kind': 'action', 'sarati.action': 'gmail.send_email' };
    expect(filtered(entry(step))).toMatchObject({ name: 'gmail.send_email', attributes: step });
    expect(filtered(entry({ 'sarati.kind': 'code' })).name).toBe('code');
    expect(filtered(entry({ 'sarati.kind': 'code of our customer' }))).toMatchObject({
      name: 'entry',
      attributes: {},
    });
  });

  it('lets no id out that opens something, as a workflow’s does its webhook and its chat, wherever it stands', () => {
    // All but the field for the ids of runs, which open nothing without a sign-in.
    const fields = Object.keys(FIELDS).filter((field) => field !== 'sarati.run.id');
    const places = [
      Object.fromEntries(fields.map((field) => [field, OPENS])),
      { 'http.request.method': 'POST', 'http.route': `/api/hooks/${OPENS}/production` },
      { 'http.request.method': 'POST', 'http.route': `/api/chat/:${OPENS}` },
      { 'db.query.text': `SELECT a FROM t WHERE id = '${OPENS}' AND b = $x$${OPENS}$x$` },
      { 'db.query.text': `SELECT a FROM t WHERE id = ${OPENS}` },
      { 'sarati.kind': 'action', 'sarati.action': `gmail.${OPENS}`, 'error.type': `404 ${OPENS}` },
    ];
    for (const place of places) {
      const span = entry(place, (open) => {
        open.updateName(OPENS);
        open.setStatus({ code: SpanStatusCode.ERROR, message: `Workflow ${OPENS} not found` });
        open.recordException(new Error(OPENS));
      });
      expect(sentBytes(span)).toContain(OPENS);
      expect([place, sentBytes(filtered(span)).includes(OPENS)]).toEqual([place, false]);
    }
  });

  it.each([
    ['6f1c2f0e-3a57-4b1c-9d0f-2f1f6a7f9b10', true],
    ['sub_0123456789abcdef0123456789abcdef', true],
    ['our-customer-0123', false],
    ['sub_our-customer', false],
    ['x-6f1c2f0e-3a57-4b1c-9d0f-2f1f6a7f9b10', false],
    ['6f1c2f0e-3a57-4b1c-9d0f-2f1f6a7f9b10-x', false],
  ])('of the run id %s it is %s that it leaves', (id, leaves) => {
    expect(filtered(entry({ 'sarati.run.id': id })).attributes).toEqual(
      leaves ? { 'sarati.run.id': id } : {},
    );
  });

  it('sends every action of the catalogs under its name', () => {
    const actions = [...sdkCatalogEntries(), ...loadComposioCatalog()].map(({ type }) => String(type));
    expect(actions.length).toBeGreaterThan(1_000);
    expect(actions.filter((action) => FIELDS['sarati.action']!(action) !== action)).toEqual([]);
  });

  it('sends an AI call as its model, tokens and failure', () => {
    const fields = {
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': 'claude-opus-4-8',
      'gen_ai.usage.input_tokens': 3210,
      'gen_ai.usage.cache_read.input_tokens': 200,
      'gen_ai.usage.cache_creation.input_tokens': 3000,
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
    [{ 'http.request.method': 'POST', 'http.route': '/api/composer/stream' }, {}],
    [{ 'http.request.method': 'POST', 'http.route': `/${secret('http.route')}` }, {}],
    [{ 'http.request.method': 'POST' }, {}],
    [{ 'http.request.method': 'POST', 'http.route': '/api/composer/attach' }, SUMS],
    [{}, SUMS],
  ])('of an entry with %j, sends of the sums of its queries %j', (fields, sums) => {
    const { attributes } = filtered(entry({ ...fields, ...SUMS }));
    expect(Object.fromEntries(Object.entries(attributes).filter(([field]) => field in SUMS))).toEqual(sums);
  });

  it.each([
    ['refusal', 'refusal'],
    ['overloaded', 'overloaded'],
    ['interrupted', 'interrupted'],
    ['transport_timeout', 'transport_timeout'],
    ['composio_monthly_limit', 'composio_monthly_limit'],
    ['refusal of our customer', 'error'],
    ['overloaded_key', 'error'],
  ])('sends the reason %j as %j', (reason, sent) => {
    expect(filtered(entry({ 'error.type': reason })).attributes).toEqual({ 'error.type': sent });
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
