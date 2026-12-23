import { type SpanContext } from '@opentelemetry/api';
import { type ReadableSpan } from '@opentelemetry/sdk-trace';

import { kindOf, withoutValues } from './sql';

/** What leaves of a value found in its field; undefined when the field may not leave with it. */
type Leaves = string | number | true;
type Rule = (value: unknown) => Leaves | undefined;

const number: Rule = (value) => (typeof value === 'number' ? value : undefined);
const matching =
  (allowed: RegExp, otherwise?: string): Rule =>
  (value) =>
    typeof value === 'string' && allowed.test(value) ? value : otherwise;

/** Our words for why a call to an AI model failed, never the provider's text. */
const FAILURES = [
  'authentication_failed',
  'billing_error',
  'rate_limit',
  'overloaded',
  'server_error',
  'model_not_found',
  'prompt_too_long',
  'max_output_tokens',
  'refusal',
  'interrupted',
] as const;
export type AiFailure = (typeof FAILURES)[number] | 'error';

/** The composer stores an answer piece by piece while this route sends it, so the sums of its queries would tell how long the answer was. A request whose route is not known leaves without them too. */
const ANSWERS = '/api/composer/stream';
const SUMS = ['sarati.queries.count', 'sarati.queries.ms', 'sarati.queries.failed'];

/** The only fields an entry leaves with, each by its own rule; whatever else is in one, put there by a package or by us, is dropped until it is listed here. */
export const FIELDS: Record<string, Rule> = {
  'http.request.method': matching(/^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)$/, '_OTHER'),
  // The pattern of a route in our code (`/api/hooks/:id`), never a path that was asked for, which can carry a key: ours are lower-case words, `:names` and a `*rest`.
  'http.route': matching(/^(?:\/(?:\.?[a-z]{1,20}(?:-[a-z]{1,20})*|:[a-zA-Z]{1,30}|\*[a-z]{1,20})?)+$/),
  'http.response.status_code': number,
  'sarati.broken_off': (value) => (value === true ? value : undefined),
  'db.system.name': matching(/^postgresql$/),
  'db.query.text': (value) => (typeof value === 'string' ? withoutValues(value) : undefined),
  'db.response.status_code': matching(/^[0-9A-Z]{5}$/),
  // A kind, never a message: Postgres's own code, an HTTP status or the system's name for it.
  'error.type': matching(
    new RegExp(`^(?:[0-9A-Z]{5}|[1-5]\\d\\d|E[A-Z]{3,20}|${FAILURES.join('|')})$`),
    'error',
  ),
  'sarati.queries.count': number,
  'sarati.queries.ms': number,
  'sarati.queries.failed': number,
  // Of a call to an AI model only which one, the tokens as its vendor counts them, and whether it failed: no text, and no number of characters or pieces.
  'gen_ai.operation.name': matching(/^(?:chat|invoke_agent)$/),
  'gen_ai.provider.name': matching(/^anthropic$/),
  'gen_ai.request.model': matching(/^claude-[a-z\d.-]{1,60}(?:\[1m\])?$/, '_OTHER'),
  'gen_ai.usage.input_tokens': number,
  'gen_ai.usage.cache_read.input_tokens': number,
  'gen_ai.usage.cache_creation.input_tokens': number,
  'gen_ai.usage.output_tokens': number,
};

/** Made from what leaves, since a package's own name for an entry can carry the database's name or an address. */
function nameOf(sent: Record<string, Leaves>): string {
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
  const attributes: Record<string, Leaves> = Object.fromEntries(
    Object.entries(FIELDS).flatMap(([field, rule]) => {
      const value = field in span.attributes ? rule(span.attributes[field]) : undefined;
      return value === undefined ? [] : [[field, value]];
    }),
  );
  if (
    attributes['http.request.method'] &&
    [undefined, ANSWERS].includes(attributes['http.route'] as string)
  ) {
    for (const sum of SUMS) delete attributes[sum];
  }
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
