import { tracesAddressOf } from './settings';

describe('tracesAddressOf', () => {
  it('is null, tracing off, until an address is set', () => {
    expect(tracesAddressOf({})).toBeNull();
    expect(tracesAddressOf({ OTEL_EXPORTER_OTLP_ENDPOINT: '' })).toBeNull();
    expect(
      tracesAddressOf({ OTEL_EXPORTER_OTLP_ENDPOINT: '  ', OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: ' ' }),
    ).toBeNull();
    expect(
      tracesAddressOf({
        OTEL_SERVICE_NAME: 'sarati',
        OTEL_TRACES_EXPORTER: 'otlp',
        OTEL_EXPORTER_OTLP_HEADERS: 'a=b',
      }),
    ).toBeNull();
  });

  it('adds the path for traces to the common address, and takes the one for traces as it is, before the common one', () => {
    const common = (address: string) => tracesAddressOf({ OTEL_EXPORTER_OTLP_ENDPOINT: address });
    expect(common('http://localhost:4318')).toBe('http://localhost:4318/v1/traces');
    expect(common(' https://otel.example.test/ ')).toBe('https://otel.example.test/v1/traces');
    expect(common('https://otel.example.test/team/7/?region=eu')).toBe(
      'https://otel.example.test/team/7/v1/traces?region=eu',
    );
    expect(
      tracesAddressOf({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://traces.example.test/take',
      }),
    ).toBe('https://traces.example.test/take');
  });

  it("is null with an address set when OpenTelemetry's own settings switch it off", () => {
    const address = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' };
    expect(tracesAddressOf({ ...address, OTEL_SDK_DISABLED: 'TRUE' })).toBeNull();
    expect(tracesAddressOf({ ...address, OTEL_TRACES_EXPORTER: 'none' })).toBeNull();
    expect(
      tracesAddressOf({ ...address, OTEL_SDK_DISABLED: 'false', OTEL_TRACES_EXPORTER: 'otlp' }),
    ).not.toBeNull();
  });

  it('refuses what is no http(s) URL, naming the setting and never the address', () => {
    for (const name of ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']) {
      for (const address of ['otel.example.test:4318/key-7', 'grpc://otel.example.test/key-7', 'key-7']) {
        expect(() => tracesAddressOf({ [name]: address })).toThrow(
          `${name} must be an http(s) URL, like http://localhost:4318`,
        );
        expect(() => tracesAddressOf({ [name]: address })).not.toThrow(/key-7/);
      }
    }
  });
});
