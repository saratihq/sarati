import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** One entry as the receiver gets it. */
export interface SentEntry {
  name: string;
  /** What it shares with every other entry of the same request, also in another process. */
  trace: string;
  id: string;
  /** The entry it belongs to, empty for one that belongs to none. */
  parent: string;
  /** OpenTelemetry's number: 2 for a request answered, 3 for something asked of another program. */
  kind: number;
  failed: boolean;
  startNs: bigint;
  endNs: bigint;
  attributes: Record<string, string | number | boolean>;
}

type Field = bigint | Buffer;

/** The fields of a protobuf message by their number, each as often as it was written. */
function fieldsOf(message: Buffer): Map<number, Field[]> {
  const fields = new Map<number, Field[]>();
  let at = 0;
  const varint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      const byte = message[at++]!;
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return value;
    }
  };
  while (at < message.length) {
    const tag = Number(varint());
    const lengths: Record<number, () => number> = { 1: () => 8, 2: () => Number(varint()), 5: () => 4 };
    const length = lengths[tag & 7]?.();
    const value = length === undefined ? varint() : message.subarray(at, (at += length));
    fields.set(tag >> 3, [...(fields.get(tag >> 3) ?? []), value]);
  }
  return fields;
}

const messages = (within: Map<number, Field[]>, field: number) =>
  ((within.get(field) ?? []) as Buffer[]).map(fieldsOf);
const bytes = (within: Map<number, Field[]>, field: number) =>
  (within.get(field)?.[0] as Buffer | undefined) ?? Buffer.alloc(0);

function valueOf(value: Map<number, Field[]>): string | number | boolean {
  if (value.has(2)) return value.get(2)![0] === 1n;
  if (value.has(3)) return Number(value.get(3)![0]);
  return value.has(4) ? bytes(value, 4).readDoubleLE() : bytes(value, 1).toString();
}

/** What a collector on this machine was sent, byte for byte, answered with `status`, or never when it has none. */
export class Collector {
  readonly deliveries: { url: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];
  private readonly server: Server;

  constructor(status?: number) {
    this.server = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (part: Buffer) => parts.push(part));
      req.on('end', () => {
        this.deliveries.push({ url: req.url!, headers: req.headers, body: Buffer.concat(parts) });
        if (status) res.writeHead(status).end('key-7-answer');
      });
    });
  }

  async listen(): Promise<number> {
    await once(this.server.listen(0, '127.0.0.1'), 'listening');
    return (this.server.address() as AddressInfo).port;
  }

  /** Every entry delivered so far, the first begun first. */
  entries(): SentEntry[] {
    return this.deliveries
      .flatMap(({ body }) => messages(fieldsOf(body), 1))
      .flatMap((resource) => messages(resource, 2))
      .flatMap((scope) => messages(scope, 2))
      .map((span) => ({
        name: bytes(span, 5).toString(),
        trace: bytes(span, 1).toString('hex'),
        id: bytes(span, 2).toString('hex'),
        parent: bytes(span, 4).toString('hex'),
        kind: Number(span.get(6)?.[0]),
        failed: messages(span, 15).some((status) => status.get(3)?.[0] === 2n),
        startNs: bytes(span, 7).readBigUInt64LE(),
        endNs: bytes(span, 8).readBigUInt64LE(),
        attributes: Object.fromEntries(
          messages(span, 9).map((field) => [bytes(field, 1).toString(), valueOf(messages(field, 2)[0]!)]),
        ),
      }))
      .sort((a, b) => Number(a.startNs - b.startNs));
  }

  close(): void {
    this.server.close();
    this.server.closeAllConnections();
  }
}
