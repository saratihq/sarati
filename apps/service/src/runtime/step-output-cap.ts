import { DomainError } from '../common/domain-error';
import { ForwardingDurableStep, type DurableStep } from '../providers/durable-step';

/** STEP_OUTPUT_MAX_BYTES unset: 4 MiB, above the largest request body a webhook may deliver. */
export const DEFAULT_STEP_OUTPUT_MAX_BYTES = 4_194_304;

/** DI seam for STEP_OUTPUT_MAX_BYTES; unbound, a run is capped at {@link DEFAULT_STEP_OUTPUT_MAX_BYTES}. */
export const STEP_OUTPUT_MAX_BYTES = Symbol('STEP_OUTPUT_MAX_BYTES');

/** The code a step refused for its output's size fails with. */
export const STEP_OUTPUT_TOO_LARGE = 'step_output_too_large';

// What superjson writes per byte of a byte array at most: "255,".
const BYTE_ARRAY_BYTES_PER_BYTE = 4;

type Frame =
  | { kind: 'value'; value: unknown }
  | { kind: 'array'; items: ArrayLike<unknown>; next: number }
  | { kind: 'entries'; entries: Iterator<unknown>; started: boolean }
  | { kind: 'object'; object: Record<string, unknown>; keys: string[]; next: number; written: number };

const omitted = (value: unknown): boolean =>
  value === undefined || typeof value === 'function' || typeof value === 'symbol';

function leafBytes(value: unknown, remaining: number): number | undefined {
  if (value === null || omitted(value)) return 4;
  switch (typeof value) {
    case 'string':
      // Its UTF-8 bytes are never fewer than its UTF-16 units, so a string past the budget is judged by its length.
      return value.length + 2 > remaining ? value.length + 2 : Buffer.byteLength(JSON.stringify(value));
    case 'number':
      return Number.isFinite(value) ? String(value).length : 4;
    case 'boolean':
      return value ? 4 : 5;
    case 'bigint':
      return String(value).length + 2;
  }
  if (value instanceof Uint8Array) return 2 + BYTE_ARRAY_BYTES_PER_BYTE * value.byteLength;
  if (value instanceof ArrayBuffer) return 2 + BYTE_ARRAY_BYTES_PER_BYTE * value.byteLength;
  return undefined;
}

function open(value: object): { bytes: number; frame: Frame } {
  if (Array.isArray(value)) return { bytes: 1, frame: { kind: 'array', items: value, next: 0 } };
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    return { bytes: 1, frame: { kind: 'array', items: value as unknown as ArrayLike<number>, next: 0 } };
  }
  if (value instanceof Map || value instanceof Set) {
    return { bytes: 1, frame: { kind: 'entries', entries: value[Symbol.iterator](), started: false } };
  }
  const object = value as Record<string, unknown>;
  return { bytes: 1, frame: { kind: 'object', object, keys: Object.keys(object), next: 0, written: 0 } };
}

/** Whether `value`, stored as JSON, takes more than `max` bytes; it stops once past `max`, so its cost is bounded by `max` but for listing an object's keys. */
export function jsonBytesExceed(value: unknown, max: number): boolean {
  if (value === undefined) return false;
  let total = 0;
  const stack: Frame[] = [{ kind: 'value', value }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.kind === 'value') {
      stack.pop();
      const item = frame.value;
      const json = item !== null && typeof item === 'object' && 'toJSON' in item ? toJson(item) : item;
      const leaf = leafBytes(json, max - total);
      if (leaf !== undefined) {
        total += leaf;
      } else {
        const opened = open(json as object);
        total += opened.bytes;
        stack.push(opened.frame);
      }
    } else if (frame.kind === 'array') {
      if (frame.next >= frame.items.length) {
        total += 1;
        stack.pop();
      } else {
        if (frame.next > 0) total += 1;
        stack.push({ kind: 'value', value: frame.items[frame.next++] });
      }
    } else if (frame.kind === 'entries') {
      const entry = frame.entries.next();
      if (entry.done) {
        total += 1;
        stack.pop();
      } else {
        if (frame.started) total += 1;
        frame.started = true;
        stack.push({ kind: 'value', value: entry.value });
      }
    } else {
      const key = frame.keys[frame.next++];
      if (key === undefined) {
        total += 1;
        stack.pop();
      } else {
        const child = frame.object[key];
        if (!omitted(child)) {
          total += (frame.written++ > 0 ? 1 : 0) + (leafBytes(key, max - total) ?? 0) + 1;
          stack.push({ kind: 'value', value: child });
        }
      }
    }
    if (total > max) return true;
  }
  return false;
}

// What JSON.stringify writes for an object with its own `toJSON`; a byte array keeps its own count.
function toJson(item: object): unknown {
  if (item instanceof Uint8Array) return item;
  const toJSON = (item as { toJSON?: unknown }).toJSON;
  return typeof toJSON === 'function' ? (toJSON as () => unknown).call(item) : item;
}

function sizeText(bytes: number): string {
  const mib = 1024 * 1024;
  if (bytes >= mib) return `${Number((bytes / mib).toFixed(1))} MB`;
  if (bytes >= 1024) return `${Number((bytes / 1024).toFixed(1))} KB`;
  return `${bytes} bytes`;
}

/** A step refused for returning more than `max` bytes: a plain step error an error lane, continue-on-fail or an agent takes. */
export function stepOutputTooLarge(max: number): DomainError {
  return new DomainError(
    `Step returned too much data: more than ${sizeText(max)}, the most one step may return (STEP_OUTPUT_MAX_BYTES). Return less: pick the fields you need, filter, or fetch a page at a time.`,
    422,
    { code: STEP_OUTPUT_TOO_LARGE },
  );
}

/** A run's substrate with every op's value checked inside its own body, so the substrate records a refusal in place of a value over `max`. */
export class OutputCappedDurableStep extends ForwardingDurableStep {
  constructor(
    inner: DurableStep,
    private readonly max: number,
  ) {
    super(inner);
  }

  override run<T>(name: string, fn: () => Promise<T>): Promise<T> {
    return this.inner.run(name, async () => {
      const value = await fn();
      if (jsonBytesExceed(value, this.max)) throw stepOutputTooLarge(this.max);
      return value;
    });
  }
}
