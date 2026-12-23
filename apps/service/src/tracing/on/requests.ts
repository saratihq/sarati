import type { IncomingMessage, ServerResponse } from 'node:http';

import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';

/** Asked every few seconds by a health check, and by our agent before each answer: these get no entry, nor does what happens in them. */
const QUIET = new Set(['/api/health', '/api/ready', '/api/internal/platform-keys/anthropic']);

/** Whether its caller hung up before the answer. During the upload the body's reader still answers, to nobody; one refused before its upload was read did get its answer. */
const brokenOff = (request: IncomingMessage, response: ServerResponse): boolean =>
  !response.headersSent || (!request.complete && !response.writableFinished);

/** Makes an entry of every request this process answers from now on; those it makes itself get none. */
export function watchRequests(): void {
  new HttpInstrumentation({
    disableOutgoingRequestInstrumentation: true,
    ignoreIncomingRequestHook: ({ url }) => QUIET.has((url ?? '').split('?', 1)[0]!),
    applyCustomAttributesOnSpan: (span, request, response) => {
      // Express's: the pattern that matched, once one has.
      const { route } = request as { route?: { path?: unknown } };
      if (typeof route?.path === 'string') span.setAttribute('http.route', route.path);
      // The package has given one broken off the status its answer would have had. A field can't be taken back, and the filter sends a status only as a number.
      if (brokenOff(request as IncomingMessage, response as ServerResponse)) {
        span.setAttributes({ 'http.response.status_code': 'none', 'sarati.broken_off': true });
      }
    },
  });
}
