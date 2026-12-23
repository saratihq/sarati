import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

/** Where this process sends its traces and which share of its requests, over 0 and up to 1; no address while tracing is off, with `problem` when the settings ask for what it cannot do. */
export type TracingSettings = { address: string; share: number } | { address: null; problem?: string };

/** Adds to `env` what a clone's `.env` sets of OpenTelemetry's; Nest reads that file only after tracing has to be in place. What `env` holds already stays, as it does for Nest. */
export function addEnvFile(env: Record<string, string | undefined>, file = '.env'): void {
  if (!existsSync(file)) return;
  for (const [name, value] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
    if (name.startsWith('OTEL_')) env[name] ??= value;
  }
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

  const sampler = /^(?:|(?:parentbased_)?(always_on|always_off|traceidratio))$/.exec(
    setting('OTEL_TRACES_SAMPLER').toLowerCase(),
  );
  if (!sampler) {
    return off('OTEL_TRACES_SAMPLER names a sampler Sarati does not have, see "Tracing" in its docs');
  }
  if (sampler[1] === 'always_off') return { address: null };
  const share = sampler[1] === 'traceidratio' ? Number(setting('OTEL_TRACES_SAMPLER_ARG') || 1) : 1;
  if (!(share >= 0 && share <= 1)) {
    return off('OTEL_TRACES_SAMPLER_ARG is not a share from 0 to 1, like 0.1 for one request in ten');
  }
  return share === 0 ? { address: null } : { address: url.href, share };
}
