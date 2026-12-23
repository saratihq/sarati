import { type IdGenerator, RandomIdGenerator } from '@opentelemetry/sdk-trace';

export interface EntryIds {
  traceId: string;
  spanId: string;
}

const random = new RandomIdGenerator();
let given: EntryIds | undefined;

/** Random ids, but for the entry {@link withIds} makes. */
export const ids: IdGenerator = {
  generateTraceId: () => given?.traceId ?? random.generateTraceId(),
  generateSpanId: () => given?.spanId ?? random.generateSpanId(),
};

/** Has the one entry `make` makes get the ids `own`, its trace's only when it belongs to no other; random ones without any. */
export function withIds<T>(own: EntryIds | undefined, make: () => T): T {
  given = own;
  try {
    return make();
  } finally {
    given = undefined;
  }
}
