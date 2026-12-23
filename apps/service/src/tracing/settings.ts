/** Where this process sends its traces, or null while tracing is off: with no address set, which is the default, or switched off by OpenTelemetry's own settings. */
export function tracesAddressOf(env: Record<string, string | undefined>): string | null {
  const setting = (name: string): string => env[name]?.trim() ?? '';
  if (setting('OTEL_SDK_DISABLED').toLowerCase() === 'true') return null;
  if (setting('OTEL_TRACES_EXPORTER').toLowerCase() === 'none') return null;
  // As OpenTelemetry defines them: the address for traces is taken as it is, the common one is where every kind has its own path.
  const forTraces = setting('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT');
  if (forTraces) return httpUrl('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', forTraces).href;
  const common = setting('OTEL_EXPORTER_OTLP_ENDPOINT');
  if (!common) return null;
  const url = httpUrl('OTEL_EXPORTER_OTLP_ENDPOINT', common);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/traces`;
  return url.href;
}

function httpUrl(name: string, address: string): URL {
  const url = URL.canParse(address) ? new URL(address) : null;
  if (url && /^https?:$/.test(url.protocol)) return url;
  // Never the address itself: some receivers put a key in it.
  throw new Error(`Invalid environment:\n  - ${name} must be an http(s) URL, like http://localhost:4318`);
}
