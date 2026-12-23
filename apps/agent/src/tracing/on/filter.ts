import { type SpanContext } from '@opentelemetry/api';
import { type ReadableSpan } from '@opentelemetry/sdk-trace';

import { kindOf, withoutValues } from './sql';

/** What leaves of a value found in its field; undefined when the field may not leave with it. */
type Rule = (value: unknown) => string | number | undefined;

const number: Rule = (value) => (typeof value === 'number' ? value : undefined);
const matching =
  (allowed: RegExp, otherwise?: string): Rule =>
  (value) =>
    typeof value === 'string' && allowed.test(value) ? value : otherwise;

/** The only fields an entry leaves with, each by its own rule; whatever else is in one, put there by a package or by us, is dropped until it is listed here. */
const FIELDS: Record<string, Rule> = {
  'http.request.method': matching(/^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)$/, '_OTHER'),
  // The pattern of a route in our code (`/api/hooks/:id`), never a path that was asked for, which can carry a key: ours are lower-case words, `:names` and a `*rest`.
  'http.route': matching(/^(?:\/(?:\.?[a-z]{1,20}(?:-[a-z]{1,20})*|:[a-zA-Z]{1,30}|\*[a-z]{1,20})?)+$/),
  'http.response.status_code': number,
  'db.system.name': matching(/^postgresql$/),
  'db.query.text': (value) => (typeof value === 'string' ? withoutValues(value) : undefined),
  'db.response.status_code': matching(/^[0-9A-Z]{5}$/),
  // A kind, never a message: Postgres's own code, an HTTP status or the system's name for it.
  'error.type': matching(/^(?:[0-9A-Z]{5}|[1-5]\d\d|E[A-Z]{3,20})$/, 'error'),
  'sarati.queries.count': number,
  'sarati.queries.ms': number,
  'sarati.queries.failed': number,
  // Of a call to an AI model only which one, its tokens and whether it failed: never what was asked or answered, nor how long that was.
  'gen_ai.operation.name': matching(/^(?:chat|invoke_agent)$/),
  'gen_ai.provider.name': matching(/^anthropic$/),
  'gen_ai.request.model': matching(/^claude-[a-z\d.-]{1,60}(?:\[1m\])?$/, '_OTHER'),
  'gen_ai.usage.input_tokens': number,
  'gen_ai.usage.cache_read.input_tokens': number,
  'gen_ai.usage.cache_write.input_tokens': number,
  'gen_ai.usage.output_tokens': number,
};

/** Made from what leaves, since a package's own name for an entry can carry the database's name or an address. */
function nameOf(sent: Record<string, string | number>): string {
  const method = sent['http.request.method'];
  if (method) return [method, sent['http.route']].filter(Boolean).join(' ');
  const call = sent['gen_ai.operation.name'];
  if (call) return [call, sent['gen_ai.request.model']].filter(Boolean).join(' ');
  return String(sent['db.operation.name'] ?? 'entry');
}

/** Without the trace state, which is a text whoever called us may have written. */
function idsOf({ traceId, spanId, traceFlags, isRemote }: SpanContext): SpanContext {
  return { traceId, spanId, traceFlags, isRemote };
}

/** What leaves of `span`: a new entry made of what is listed here, so that nothing of it leaves by being forgotten. */
export function filtered(span: ReadableSpan): ReadableSpan {
  const ids = idsOf(span.spanContext());
  const attributes: Record<string, string | number> = Object.fromEntries(
    Object.entries(FIELDS).flatMap(([field, rule]) => {
      const value = field in span.attributes ? rule(span.attributes[field]) : undefined;
      return value === undefined ? [] : [[field, value]];
    }),
  );
  const sql = span.attributes['db.query.text'];
  if (typeof sql === 'string') attributes['db.operation.name'] = kindOf(sql);
  return {
    name: nameOf(attributes),
    kind: span.kind,
    spanContext: () => ids,
    parentSpanContext: span.parentSpanContext && idsOf(span.parentSpanContext),
    startTime: span.startTime,
    endTime: span.endTime,
    duration: span.duration,
    ended: true,
    status: { code: span.status.code },
    attributes,
    events: [],
    links: [],
    resource: span.resource,
    instrumentationScope: { name: 'sarati' },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}
