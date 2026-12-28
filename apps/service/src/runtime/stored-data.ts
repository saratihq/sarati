import { DomainError } from '../common/domain-error';
import { sizeText } from './size-text';
import type { VariableValue } from './variable-rules';

/** The most lists and objects a run's data may hold inside one another, whatever the settings. */
export const MAX_DATA_DEPTH = 200;

/** The code data nested past {@link MAX_DATA_DEPTH} is refused with. */
export const DATA_TOO_DEEP = 'data_too_deep';

/** The code data whose cost is over its maximum is refused with. */
export const DATA_TOO_MANY_PIECES = 'data_too_many_pieces';

/** The code the step that takes its run's data over the run's maximum fails with. */
export const RUN_DATA_TOO_MANY_PIECES = 'run_data_too_many_pieces';

/** The code the step that takes its run's data over the most bytes a run may hold fails with. */
export const RUN_DATA_TOO_LARGE = 'run_data_too_large';

/** The code a step of a called run fails with when the runs its tree has called hold too much together. */
export const CALLED_RUNS_DATA_TOO_LARGE = 'called_runs_data_too_large';

/** The code a compiled plan too large to store is refused with. */
export const PLAN_TOO_LARGE = 'plan_too_large';

const DATA_REFUSALS: ReadonlySet<unknown> = new Set([DATA_TOO_DEEP, DATA_TOO_MANY_PIECES, PLAN_TOO_LARGE]);

const LEAST_COST_MAXIMUM = 8_000_000;
const LEAST_RUN_BYTES_MAXIMUM = 32 * 1024 * 1024;
// What a list, an object or a marked value costs beside its depth and path.
const PIECE_COST = 16;
// What it costs in a whole run, whose results are stored as one value: there the memory each takes adds up.
const RUN_PIECE_COST = 48;
// Path characters, times depth, that cost as much as one level: superjson copies a marked value's path at every level.
const MARK_CHARS_PER_COST = 10;
// How many of its largest steps a whole run may hold, by their cost and by their bytes.
const RUN_COST_STEPS = 4;
const RUN_BYTES_STEPS = 16;

// What a list or an object holds in memory beside its contents, and what each key of an object does, in bytes as measured.
const HELD_PER_LIST = 64;
const HELD_PER_KEY = 24;
/** What a run holds however small its data. */
export const HELD_PER_RUN = 32 * 1024;

// What superjson writes per byte of a byte array at most: "255,".
const BYTE_ARRAY_BYTES_PER_BYTE = 4;

interface Bounds {
  bytes: number;
  cost: number;
  depth: number;
}

/** Where a value sits in what is stored with it: in how many lists and objects, and how many characters lead to it. */
interface Place {
  depth: number;
  path: number;
}

type Contents =
  | { kind: 'array'; items: ArrayLike<unknown>; next: number }
  | { kind: 'entries'; entries: Iterator<unknown>; next: number }
  | { kind: 'object'; object: Record<string, unknown>; keys: string[]; next: number; written: number };

// `depth` is how many lists and objects its items sit in, `path` how many characters lead to them.
type Frame = Contents & { depth: number; path: number };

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

function open(value: object): Contents {
  if (Array.isArray(value)) return { kind: 'array', items: value, next: 0 };
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    return { kind: 'array', items: value as unknown as ArrayLike<number>, next: 0 };
  }
  if (value instanceof Map || value instanceof Set) {
    return { kind: 'entries', entries: value[Symbol.iterator](), next: 0 };
  }
  const object = value as Record<string, unknown>;
  return { kind: 'object', object, keys: Object.keys(object), next: 0, written: 0 };
}

// What JSON.stringify writes for an object with its own `toJSON`; a byte array keeps its own count.
function toJson(item: unknown): unknown {
  if (item === null || typeof item !== 'object' || !('toJSON' in item)) return item;
  if (item instanceof Uint8Array) return item;
  const toJSON = item.toJSON;
  return typeof toJSON === 'function' ? (toJSON as () => unknown).call(item) : item;
}

// Whether superjson stores the value's whole path beside it, since JSON alone can't bring it back.
function marked(value: unknown): boolean {
  switch (typeof value) {
    case 'undefined':
    case 'bigint':
      return true;
    case 'number':
      return !Number.isFinite(value) || Object.is(value, -0);
    case 'object':
      return (
        value !== null &&
        !Array.isArray(value) &&
        (value instanceof Date ||
          value instanceof Map ||
          value instanceof Set ||
          value instanceof RegExp ||
          value instanceof URL ||
          value instanceof Error ||
          ArrayBuffer.isView(value))
      );
    default:
      return false;
  }
}

function digits(index: number): number {
  let count = 1;
  for (let left = index; left >= 10; left /= 10) count++;
  return count;
}

class StoredDataWalk {
  bytes = 0;
  cost = 0;
  lists = 0;
  keys = 0;
  over: keyof Bounds | null = null;
  private readonly stack: Frame[] = [];

  constructor(
    private readonly bounds: Bounds,
    /** In how many places the run holds the value: superjson walks it once, and marks it in each. */
    private readonly places = 1,
    private readonly pieceCost = PIECE_COST,
    private readonly at: Place = { depth: 0, path: 0 },
  ) {}

  walk(value: unknown): this {
    this.visit(value, 0, 0);
    while (this.stack.length > 0 && !this.over) this.step(this.stack[this.stack.length - 1]!);
    return this;
  }

  private spend(bytes: number, cost: number): void {
    this.bytes += bytes;
    this.cost += cost;
    if (this.bytes > this.bounds.bytes) this.over = 'bytes';
    else if (this.cost > this.bounds.cost) this.over = 'cost';
  }

  // Past a limit a string is counted by its length alone, which is all a walk with no byte limit needs of one.
  private left(): number {
    return this.bounds.bytes === Infinity ? 0 : this.bounds.bytes - this.bytes;
  }

  private mark(depth: number, path: number): number {
    const whole = (this.at.depth + depth) * (this.at.path + path);
    return this.places * (this.pieceCost + whole / MARK_CHARS_PER_COST);
  }

  private visit(value: unknown, depth: number, path: number): void {
    if (marked(value)) this.cost += this.mark(depth, path);
    const item = toJson(value);
    const leaf = leafBytes(item, this.left());
    if (leaf !== undefined) return this.spend(leaf, omitted(item) && item !== undefined ? 0 : depth);
    if (depth >= this.bounds.depth) {
      this.over = 'depth';
      return;
    }
    this.stack.push({ ...open(item as object), depth: depth + 1, path });
    this.lists++;
    this.spend(1, depth + this.pieceCost);
  }

  private step(frame: Frame): void {
    if (frame.kind === 'object') return this.stepObject(frame);
    const index = frame.next++;
    let item: unknown;
    if (frame.kind === 'array') {
      if (index >= frame.items.length) return this.close();
      item = frame.items[index];
    } else {
      const entry = frame.entries.next();
      if (entry.done) return this.close();
      item = entry.value;
    }
    if (index > 0) this.spend(1, 0);
    this.visit(item, frame.depth, frame.path + digits(index) + 1);
  }

  private stepObject(frame: Extract<Frame, { kind: 'object' }>): void {
    const key = frame.keys[frame.next++];
    if (key === undefined) return this.close();
    const child = frame.object[key];
    const path = frame.path + key.length + 1;
    if (omitted(child)) {
      // JSON leaves it out; superjson still marks an undefined one.
      if (child === undefined) this.spend(0, frame.depth + this.mark(frame.depth, path));
      return;
    }
    this.keys++;
    this.spend((frame.written++ > 0 ? 1 : 0) + (leafBytes(key, this.left()) ?? 0) + 1, 0);
    this.visit(child, frame.depth, path);
  }

  private close(): void {
    this.stack.pop();
    this.spend(1, 0);
  }
}

interface Counted {
  bytes: number;
  lists: number;
  keys: number;
}

// What each value {@link storesWithin} walked to its end comes to, which nothing changes afterwards.
const counted = new WeakMap<object, Counted>();

/** Whether a run can store all of `value` under a limit of `maxBytes`; what it comes to is kept for {@link startHeldBytes} and {@link jsonBytesExceed}. */
export function storesWithin(value: object, maxBytes: number): boolean {
  const bounds = { bytes: maxBytes, cost: costMaximum(maxBytes), depth: MAX_DATA_DEPTH };
  const { over, bytes, lists, keys } = new StoredDataWalk(bounds).walk(value);
  if (over === null) counted.set(value, { bytes, lists, keys });
  return over === null;
}

/** Whether `value`, stored as JSON, takes more than `max` bytes; it stops once past `max`, so its cost is bounded by `max` but for listing an object's keys. */
export function jsonBytesExceed(value: unknown, max: number): boolean {
  if (value === undefined) return false;
  const known = counted.get(value as object);
  if (known) return known.bytes > max;
  return new StoredDataWalk({ bytes: max, cost: Infinity, depth: Infinity }).walk(value).over !== null;
}

// Every byte is counted, however many.
const UNBOUNDED: Bounds = { bytes: Number.MAX_SAFE_INTEGER, cost: Infinity, depth: Infinity };

const heldOf = (bytes: number, lists: number, keys: number): number =>
  bytes + HELD_PER_LIST * lists + HELD_PER_KEY * keys;

/** What `value` holds in memory, in bytes; null once its JSON takes more than `max` (0 for no limit). */
export function heldBytes(value: unknown, max = 0): number | null {
  if (value === undefined) return 0;
  const walked = new StoredDataWalk(max === 0 ? UNBOUNDED : { ...UNBOUNDED, bytes: max }).walk(value);
  return walked.over ? null : heldOf(walked.bytes, walked.lists, walked.keys);
}

/** What a run starts from. */
export interface RunStart {
  plan: unknown;
  pins?: Record<string, unknown>;
  initialScope?: Record<string, unknown>;
  /** What it takes over from the run it goes on from. */
  takenOver?: unknown;
}

/** What a run holds from its start to its end; one the engine `stored` holds the text of its start too. */
export function startHeldBytes({ plan, pins, initialScope, takenOver }: RunStart, stored: boolean): number {
  let [bytes, lists, keys] = [0, 0, 0];
  const count = (value: unknown, places = 1): void => {
    if (value === undefined) return;
    const walked = counted.get(value as object) ?? new StoredDataWalk(UNBOUNDED).walk(value);
    bytes += places * walked.bytes;
    lists += walked.lists;
    keys += walked.keys;
  };
  count(plan);
  count(pins);
  count(takenOver);
  for (const value of Object.values(initialScope ?? {})) {
    const { data, places } = triggerData(value);
    count(data, places);
    // Spread beside itself, a body keeps its keys twice and shares what they hold.
    if (places > 1) keys += Object.keys(data as object).length;
  }
  return HELD_PER_RUN + heldOf(stored ? 2 * bytes : bytes, lists, keys);
}

/** What the stored text of a run's start and of its results holds once loaded, as SQL over the text `column`. */
export const heldSql = (column: string, texts: 1 | 2): string =>
  `(${texts} * octet_length(${column})::bigint
    + ${HELD_PER_LIST}::bigint * (octet_length(${column}) - octet_length(translate(${column}, '[{', '')))
    + ${HELD_PER_KEY}::bigint * (octet_length(${column}) - octet_length(replace(${column}, ':', ''))))`;

/** The most the data stored under a limit of `maxBytes` may cost; a limit of 0 sets none. */
export function costMaximum(maxBytes: number): number {
  return maxBytes === 0 ? Infinity : Math.max(LEAST_COST_MAXIMUM, 2 * maxBytes);
}

// The most bytes one run may hold where one step may return `stepMaxBytes`; a limit of 0 sets none.
function runBytesMaximum(stepMaxBytes: number): number {
  return stepMaxBytes === 0 ? Infinity : Math.max(LEAST_RUN_BYTES_MAXIMUM, RUN_BYTES_STEPS * stepMaxBytes);
}

// The most one run may cost where one step may return `stepMaxBytes`; a limit of 0 sets none.
function runCostMaximum(stepMaxBytes: number): number {
  return RUN_COST_STEPS * costMaximum(stepMaxBytes);
}

/** What loading a run's stored start costs, counted from its text alone: every list and object in it as a run counts one. */
export class StoredStartCost {
  private readonly max: number;
  private cost = 0;
  private depth = 0;
  private quoted = false;
  private escaped = false;

  constructor(stepMaxBytes: number) {
    // A webhook's body is stored twice.
    this.max = 2 * runCostMaximum(stepMaxBytes);
  }

  /** Whether `bytes` of text could be over the maximum: as costly as they can be, each list holds the next. */
  couldExceed(bytes: number): boolean {
    const lists = bytes / 2;
    return lists * ((lists + 1) / 2 + RUN_PIECE_COST) > this.max;
  }

  /** Counts the next part of the text; whether the start is over the maximum by now. */
  exceedsWith(part: string): boolean {
    for (let i = 0; i < part.length; i++) this.read(part[i]!);
    return this.cost > this.max;
  }

  private read(char: string): void {
    if (this.escaped) this.escaped = false;
    else if (this.quoted) {
      if (char === '\\') this.escaped = true;
      else if (char === '"') this.quoted = false;
    } else if (char === '"') this.quoted = true;
    else if (char === '[' || char === '{') this.cost += ++this.depth + RUN_PIECE_COST;
    else if (char === ']' || char === '}') this.depth--;
  }
}

/** What data nested past {@link MAX_DATA_DEPTH} is refused with. */
export const NESTED_TOO_DEEPLY = `This data is nested too deeply: more than ${MAX_DATA_DEPTH} levels.`;

/** Why a run can't store `value` under a limit of `maxBytes`, as the error it is refused with; null when it can. */
export function dataRefusal(
  value: unknown,
  maxBytes: number,
  status: 400 | 422,
  places = 1,
): DomainError | null {
  const bounds = { bytes: Infinity, cost: costMaximum(maxBytes), depth: MAX_DATA_DEPTH };
  const { over } = new StoredDataWalk(bounds, places).walk(value);
  if (over === null) return null;
  return over === 'depth'
    ? new DomainError(NESTED_TOO_DEEPLY, status, { code: DATA_TOO_DEEP })
    : new DomainError('This data has too many small pieces to store: split it into smaller parts.', status, {
        code: DATA_TOO_MANY_PIECES,
      });
}

/** {@link dataRefusal} for what a run starts from: one answer where a delivery comes in and where its run starts. */
export function triggerRefusal(trigger: unknown, maxBytes: number): DomainError | null {
  const { data, places } = triggerData(trigger);
  return dataRefusal(data, maxBytes, 400, places);
}

/** Whether `err` refuses the data itself, so trying again with it can't help. */
export function isDataRefusal(err: unknown): err is DomainError {
  return err instanceof DomainError && DATA_REFUSALS.has(err.details?.code);
}

// The data in a run's trigger scope: a webhook's holds its body twice, as `body` and spread (`coerceWebhookBody`).
function triggerData(trigger: unknown): { data: unknown; places: number } {
  const whole = { data: trigger, places: 1 };
  if (trigger === null || typeof trigger !== 'object' || !Object.hasOwn(trigger, 'body')) return whole;
  const scope = trigger as Record<string, unknown>;
  const keys = Object.keys(scope).filter((key) => key !== 'body');
  if (keys.length === 0) return { data: scope.body, places: 1 };
  if (scope.body === null || typeof scope.body !== 'object') return whole;
  const body = scope.body as Record<string, unknown>;
  const spread = keys.every((key) => Object.hasOwn(body, key) && Object.is(scope[key], body[key]));
  return spread ? { data: body, places: 2 } : whole;
}

// A step's place in its run's result, by its key: each loop around it adds its list and the round's object.
function placeOf(stepKey: string): Place {
  return { depth: 1 + 2 * (stepKey.split('/').length - 1), path: stepKey.length };
}

/** What the called runs of one run tree hold together: each adds what it holds, and takes it back as it ends. */
export interface CalledRunsData {
  bytes: number;
  cost: number;
  /** The variables they read that their callers lack, by name, each with its one value for the whole tree. */
  vars?: Record<string, VariableValue>;
}

/** What one run holds: its trigger's data and every step's output, counted as each comes back, so a replay counts alike. */
export class RunDataTotal {
  private readonly max: { bytes: number; cost: number };
  private bytes = 0;
  private cost = 0;

  constructor(
    stepMaxBytes: number,
    initialScope: Record<string, unknown> | undefined,
    /** A called run's tree; left out for the top one, whose replay would find its called runs at another point. */
    private readonly calledRuns?: CalledRunsData,
  ) {
    this.max = { bytes: runBytesMaximum(stepMaxBytes), cost: runCostMaximum(stepMaxBytes) };
    for (const value of Object.values(initialScope ?? {})) {
      const { data, places } = triggerData(value);
      this.add(data, places);
    }
  }

  /** Counts a step's output at its place in the run, refusing the step when the run would hold too much with it. */
  hold<T>(stepKey: string, output: T): T {
    const { bytes, cost } = this;
    this.count(stepKey.length, 0);
    this.add(output, 1, placeOf(stepKey));
    const refusal = this.refusal();
    if (refusal) {
      this.count(bytes - this.bytes, cost - this.cost);
      throw refusal;
    }
    return output;
  }

  /** Refuses a called run whose trigger's data is already too much, before its first step. */
  start(): void {
    const refusal = this.calledRuns && this.refusal();
    if (!refusal) return;
    this.release();
    throw refusal;
  }

  /** Takes back all it holds, as its run ends. */
  release(): void {
    this.count(-this.bytes, -this.cost);
  }

  private count(bytes: number, cost: number): void {
    this.bytes += bytes;
    this.cost += cost;
    if (!this.calledRuns) return;
    this.calledRuns.bytes += bytes;
    this.calledRuns.cost += cost;
  }

  private refusal(): DomainError | null {
    if (this.bytes > this.max.bytes) {
      return new DomainError(
        `This run holds more data than one run can keep (${sizeText(this.max.bytes)}): this step's result and the ones before it. Return less from each step, or split the work over several runs.`,
        422,
        { code: RUN_DATA_TOO_LARGE },
      );
    }
    if (this.cost > this.max.cost) {
      return new DomainError(
        "This run holds too many small pieces of data: this step's result and the ones before it are more than one run can keep. Return less from each step, or split the work over several runs.",
        422,
        { code: RUN_DATA_TOO_MANY_PIECES },
      );
    }
    const called = this.calledRuns;
    if (!called || (called.bytes <= this.max.bytes && called.cost <= this.max.cost)) return null;
    return new DomainError(
      'The called workflows running side by side hold more data together than one run can keep. Call fewer of them at the same time, or return less from their steps.',
      422,
      { code: CALLED_RUNS_DATA_TOO_LARGE },
    );
  }

  private add(value: unknown, places: number, at?: Place): void {
    if (this.max.bytes === Infinity) return;
    const left = { bytes: this.max.bytes - this.bytes, cost: this.max.cost - this.cost, depth: Infinity };
    const walked = new StoredDataWalk(left, places, RUN_PIECE_COST, at).walk(value);
    this.count(places * walked.bytes, Math.ceil(walked.cost));
  }
}
