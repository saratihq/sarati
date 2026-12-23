/** Where this process sends its traces; null while tracing is off, with `problem` when the settings ask for what it cannot do. */
export interface TracingSettings {
  address: string | null;
  problem?: string;
}

/** Reads OpenTelemetry's own settings. They belong to every program on the machine, so one Sarati cannot use keeps tracing off and never stops the start. */
export function tracingSettings(env: Record<string, string | undefined>): TracingSettings {
  const setting = (name: string): string => env[name]?.trim() ?? '';
  const firstSet = (...names: string[]): string | undefined => names.find((name) => setting(name) !== '');
  // Never the value itself: some receivers put a key in their address.
  const off = (why: string): TracingSettings => ({ address: null, problem: `Tracing is off: ${why}.` });

  const exporters = setting('OTEL_TRACES_EXPORTER')
    .toLowerCase()
    .split(/\s*,\s*/);
  if (setting('OTEL_SDK_DISABLED').toLowerCase() === 'true' || exporters.includes('none')) {
    return { address: null };
  }
  const from = firstSet('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'OTEL_EXPORTER_OTLP_ENDPOINT');
  if (!from) return { address: null };

  if (!exporters.includes('otlp') && !exporters.includes('')) {
    return off('OTEL_TRACES_EXPORTER names an exporter Sarati does not have, it has only otlp');
  }
  const protocol = firstSet('OTEL_EXPORTER_OTLP_TRACES_PROTOCOL', 'OTEL_EXPORTER_OTLP_PROTOCOL');
  if (protocol && setting(protocol).toLowerCase() !== 'http/protobuf') {
    return off(`${protocol} asks for a protocol Sarati does not speak, it speaks only http/protobuf`);
  }
  const url = URL.canParse(setting(from)) ? new URL(setting(from)) : null;
  if (!url || !/^https?:$/.test(url.protocol)) {
    return off(`${from} is not an http(s) URL like http://localhost:4318`);
  }
  // As OpenTelemetry defines them: the address for traces is taken as it is, the common one is where every kind has its own path.
  if (from === 'OTEL_EXPORTER_OTLP_ENDPOINT') url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/traces`;
  return { address: url.href };
}
