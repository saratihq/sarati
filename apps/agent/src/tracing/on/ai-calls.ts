import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';

import type { AiFailure } from './filter';

/** Tokens as Anthropic counts them: those read from and written to its cache come beside the input, not within it. */
export interface AnthropicUsage {
  input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  output_tokens?: number | null;
}

/** Tokens under OpenTelemetry's names, where the input includes the cached ones and a count of none is left out. */
function tokensOf(usage: AnthropicUsage): Record<string, number> {
  const read = usage.cache_read_input_tokens ?? 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  return {
    'gen_ai.usage.input_tokens': (usage.input_tokens ?? 0) + read + written,
    ...(read > 0 && { 'gen_ai.usage.cache_read.input_tokens': read }),
    ...(written > 0 && { 'gen_ai.usage.cache_creation.input_tokens': written }),
    'gen_ai.usage.output_tokens': usage.output_tokens ?? 0,
  };
}

/** How a call went; what was asked and answered has no place here. */
export interface AiCallEnd {
  failure: AiFailure | null;
  usage?: AnthropicUsage;
}

/** Begins the entry of a call to an Anthropic model, under the request it is made for: `chat` for a single one, `invoke_agent` for an answer made of several. */
export function aiCallBegins(operation: 'chat' | 'invoke_agent', model: string): (end: AiCallEnd) => void {
  const span = trace.getTracer('sarati').startSpan('ai call', {
    kind: SpanKind.CLIENT,
    attributes: {
      'gen_ai.operation.name': operation,
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': model,
    },
  });
  return ({ failure, usage }) => {
    if (usage) span.setAttributes(tokensOf(usage));
    if (failure) {
      span.setAttribute('error.type', failure);
      span.setStatus({ code: SpanStatusCode.ERROR });
    }
    span.end();
  };
}
