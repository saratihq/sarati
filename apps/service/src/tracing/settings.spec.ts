import { tracingSettings, type TracingSettings } from './settings';

describe('tracingSettings', () => {
  const OFF = { address: null };
  const at = (address: string): TracingSettings => ({ address, share: 1 });
  const LOCAL = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' };

  it('is off, with nothing to say, until an address is set', () => {
    expect(tracingSettings({})).toEqual(OFF);
    expect(tracingSettings({ OTEL_EXPORTER_OTLP_ENDPOINT: '' })).toEqual(OFF);
    expect(
      tracingSettings({ OTEL_EXPORTER_OTLP_ENDPOINT: '  ', OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: ' ' }),
    ).toEqual(OFF);
    expect(
      tracingSettings({
        OTEL_SERVICE_NAME: 'sarati',
        OTEL_TRACES_EXPORTER: 'zipkin',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
        OTEL_EXPORTER_OTLP_HEADERS: 'a=b',
      }),
    ).toEqual(OFF);
  });

  it('adds the path for traces to the common address, and takes the one for traces as it is, before the common one', () => {
    const common = (address: string) => tracingSettings({ OTEL_EXPORTER_OTLP_ENDPOINT: address });
    expect(common('http://localhost:4318')).toEqual(at('http://localhost:4318/v1/traces'));
    expect(common(' https://otel.example.test/ ')).toEqual(at('https://otel.example.test/v1/traces'));
    expect(common('https://otel.example.test/team/7/?region=eu')).toEqual(
      at('https://otel.example.test/team/7/v1/traces?region=eu'),
    );
    expect(
      tracingSettings({ ...LOCAL, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://traces.example.test/take' }),
    ).toEqual(at('https://traces.example.test/take'));
  });

  it("is off, with nothing to say, when OpenTelemetry's own settings switch it off", () => {
    expect(tracingSettings({ ...LOCAL, OTEL_SDK_DISABLED: ' TRUE' })).toEqual(OFF);
    expect(tracingSettings({ ...LOCAL, OTEL_TRACES_EXPORTER: 'None' })).toEqual(OFF);
  });

  it('is on with the exporter and the protocol it has named outright, the one for traces before the common one', () => {
    const on = at('http://localhost:4318/v1/traces');
    expect(tracingSettings({ ...LOCAL, OTEL_SDK_DISABLED: 'false' })).toEqual(on);
    expect(tracingSettings({ ...LOCAL, OTEL_TRACES_EXPORTER: 'console , OTLP' })).toEqual(on);
    expect(tracingSettings({ ...LOCAL, OTEL_EXPORTER_OTLP_PROTOCOL: 'HTTP/protobuf' })).toEqual(on);
    expect(
      tracingSettings({
        ...LOCAL,
        OTEL_EXPORTER_OTLP_PROTOCOL: 'grpc',
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/protobuf',
      }),
    ).toEqual(on);
  });

  it.each<[string, string | undefined, number]>([
    ['always_on', undefined, 1],
    ['ParentBased_Always_On', '0.5', 1],
    ['traceidratio', '0.1', 0.1],
    ['parentbased_traceidratio', ' 0.25 ', 0.25],
    ['traceidratio', '', 1],
    ['traceidratio', '1', 1],
    ['traceidratio', '0', 0],
    ['always_off', undefined, 0],
    ['parentbased_always_off', undefined, 0],
  ])('with the sampler %s and %j traces this share of the requests: %d', (sampler, arg, share) => {
    expect(tracingSettings({ ...LOCAL, OTEL_TRACES_SAMPLER: sampler, OTEL_TRACES_SAMPLER_ARG: arg })).toEqual(
      share === 0 ? OFF : { address: 'http://localhost:4318/v1/traces', share },
    );
  });

  it.each([
    ['OTEL_TRACES_SAMPLER', 'jaeger_remote key-7'],
    ['OTEL_TRACES_SAMPLER', 'parentbased_'],
    ['OTEL_TRACES_SAMPLER_ARG', '10%'],
    ['OTEL_TRACES_SAMPLER_ARG', '10'],
    ['OTEL_TRACES_SAMPLER_ARG', '-0.1'],
    ['OTEL_TRACES_SAMPLER_ARG', 'NaN'],
    ['OTEL_EXPORTER_OTLP_ENDPOINT', 'collector:4317/key-7'],
    ['OTEL_EXPORTER_OTLP_ENDPOINT', 'key-7'],
    ['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'grpc://otel.example.test/key-7'],
    ['OTEL_EXPORTER_OTLP_PROTOCOL', 'grpc key-7'],
    ['OTEL_EXPORTER_OTLP_TRACES_PROTOCOL', 'http/json key-7'],
    ['OTEL_TRACES_EXPORTER', 'zipkin key-7'],
  ])('is off and names %s when it is %s, never what it holds', (name, value) => {
    const settings = tracingSettings({ ...LOCAL, OTEL_TRACES_SAMPLER: 'traceidratio', [name]: value });
    expect(settings.address).toBeNull();
    const problem = settings.address === null ? settings.problem : undefined;
    expect(problem).toMatch(new RegExp(`^Tracing is off: ${name} [^\\n]+\\.$`));
    expect(problem).not.toMatch(/key-7|zipkin|grpc|json|jaeger|10/);
  });
});
