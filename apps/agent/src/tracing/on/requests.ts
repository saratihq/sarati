import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';

/** Asked every few seconds by a health check, and by our agent before each answer: these get no entry, nor does what happens in them. */
const QUIET = new Set(['/api/health', '/api/ready', '/api/internal/platform-keys/anthropic']);

/** Makes an entry of every request this process answers from now on; those it makes itself get none. */
export function watchRequests(): void {
  new HttpInstrumentation({
    disableOutgoingRequestInstrumentation: true,
    ignoreIncomingRequestHook: ({ url }) => QUIET.has((url ?? '').split('?', 1)[0]!),
    applyCustomAttributesOnSpan: (span, request) => {
      // Express's: the pattern that matched, once one has.
      const { route } = request as { route?: { path?: unknown } };
      if (typeof route?.path === 'string') span.setAttribute('http.route', route.path);
    },
  });
}
