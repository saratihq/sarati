import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { debuglog } from 'node:util';
import { Worker } from 'node:worker_threads';

import { Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';

import { DomainError } from '../common/domain-error';
import { errorMessage } from '../common/error-message';

/** Wall-clock ceiling per snippet, counted from when a ready sandbox is handed it. */
export const CODE_TIME_LIMIT_MS = 5_000;

/** A sandbox's whole memory — the snippet, the run data it is given and its output; past it the guest runs `out of memory`. */
export const CODE_MEMORY_LIMIT_BYTES = 128 * 1024 * 1024;

/** Max serialized size of a Code step's return value, capped before it is parsed into the host. */
export const CODE_OUTPUT_LIMIT_BYTES = 1024 * 1024;

/** Max serialized input, so its unchecked copy into the sandbox always fits; parsing it can still run the sandbox out of memory. */
export const CODE_INPUT_LIMIT_BYTES = CODE_MEMORY_LIMIT_BYTES / 4;

/** Max characters of guest-derived text (a thrown message, a compile error) in a Code step's error. */
export const CODE_ERROR_TEXT_LIMIT_CHARS = 2_000;

/** How many Code steps run at once; the rest wait their turn, first come first served. */
export const CODE_SANDBOXES = 2;

const RETIRE_ABOVE_BYTES = CODE_MEMORY_LIMIT_BYTES / 2;
const SANDBOX_START_LIMIT_MS = 30_000;
const WORKER_FILE = join(__dirname, `code-sandbox.worker${extname(__filename)}`);

/** The one input a snippet receives — the run scope plus a `trigger` convenience alias. */
export interface CodeInput {
  /** Prior steps' outputs, keyed by node id — the SAME shape references resolve against. */
  steps: Record<string, unknown>;
  /** The firing event payload (alias of `steps.trigger`), for convenience. */
  trigger: unknown;
}

export interface CodeRunOptions {
  /** Runnable JavaScript (TS is transpiled to JS at compile time — the runner only ever sees JS). */
  code: string;
  /** The data injected as `steps` / `trigger` inside the snippet. */
  input: CodeInput;
  /** Wall-clock ceiling; defaults to {@link CODE_TIME_LIMIT_MS}. */
  timeoutMs?: number;
  /** Max serialized output size in bytes; defaults to {@link CODE_OUTPUT_LIMIT_BYTES}. */
  outputLimitBytes?: number;
}

/** What a sandbox thread starts with. */
export interface SandboxData {
  /** The maximum of the thread's WebAssembly memory. */
  memoryLimitBytes: number;
  /** Where guest-derived error text is cut. */
  errorTextLimitChars: number;
}

/** One snippet handed to a sandbox thread. */
export interface SandboxJob {
  /** Runnable JavaScript. */
  code: string;
  /** The serialized {@link CodeInput}. */
  inputJson: string;
  /** Max serialized output size in bytes. */
  outputLimitBytes: number;
}

/** How a snippet ended: its output's JSON, or the step's error. */
export type SandboxOutcome = { json: string } | { error: string };

/** A sandbox thread's answer: the outcome, its memory size, and any engine fault. */
export type SandboxReply = SandboxOutcome & { wasmBytes: number; fault?: string };

/** What a sandbox thread posts: `ready` once it can take a snippet, `started` as it starts one, then that snippet's reply. */
export type SandboxMessage = 'ready' | 'started' | SandboxReply;

const logger = new Logger('CodeRunner');
const trace = debuglog('code-sandbox');

// Left unfinished for the next boot, as a crash leaves it.
const unfinished = (): Promise<never> => new Promise<never>(() => undefined);

/** What a thread needs to load its file: a TypeScript loader where this build runs from source. */
export function workerExecArgv(): string[] {
  return extname(__filename) === '.ts' ? ['-r', require.resolve('ts-node/register/transpile-only')] : [];
}

function serializeInput(input: CodeInput): string {
  let json: string;
  try {
    json = JSON.stringify({ steps: input.steps, trigger: input.trigger });
  } catch (err) {
    throw new DomainError(`The Code step's input is not serializable: ${errorMessage(err)}`);
  }
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > CODE_INPUT_LIMIT_BYTES) {
    throw new DomainError(
      `The Code step's input is too large — ${Math.ceil(bytes / 1024)}KB exceeds the ${
        CODE_INPUT_LIMIT_BYTES / 1024
      }KB a Code step can take in. Have earlier steps return less data.`,
    );
  }
  return json;
}

class Slots {
  private readonly waiting: (() => void)[] = [];

  constructor(private free: number) {}

  take(): Promise<void> {
    if (this.free > 0) {
      this.free -= 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  give(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.free += 1;
  }

  drop(): void {
    this.waiting.length = 0;
  }
}

interface Pending {
  job: SandboxJob;
  timeoutMs: number;
  settle: (outcome: SandboxOutcome) => void;
  timer?: NodeJS.Timeout;
}

class Sandbox {
  private readonly worker: Worker;
  private readonly exited: Promise<void>;
  private readonly startTimer: NodeJS.Timeout;
  private ready = false;
  private reusable = true;
  private pending: Pending | undefined;

  // Only the thread holds the process: referenced until it goes idle, timers unref'd, every listener attached here (adding one re-refs it).
  constructor(data: SandboxData, startLimitMs: number) {
    this.worker = new Worker(WORKER_FILE, { workerData: data, env: {}, execArgv: workerExecArgv() });
    let markExited!: () => void;
    this.exited = new Promise((resolve) => (markExited = resolve));
    this.worker.on('message', (message: SandboxMessage) => this.onMessage(message));
    this.worker.on('messageerror', (err) => this.fail(`The Code step failed: ${errorMessage(err)}`));
    this.worker.on('error', (err) => this.fail(`The Code step failed: ${errorMessage(err)}`));
    this.worker.on('exit', (code) => {
      markExited();
      this.fail(`The Code step failed: the sandbox stopped (exit code ${code})`);
    });
    this.startTimer = setTimeout(
      () => this.fail(`The Code step failed: the sandbox did not start within ${startLimitMs / 1000}s`),
      startLimitMs,
    ).unref();
  }

  get usable(): boolean {
    return this.reusable;
  }

  run(job: SandboxJob, timeoutMs: number): Promise<SandboxOutcome> {
    return new Promise((settle) => {
      this.pending = { job, timeoutMs, settle };
      if (this.ready) this.post();
    });
  }

  toIdle(): void {
    this.worker.unref();
  }

  fromIdle(): void {
    this.worker.ref();
  }

  drop(): void {
    clearTimeout(this.startTimer);
    clearTimeout(this.pending?.timer);
    this.pending = undefined;
  }

  async terminate(): Promise<void> {
    this.reusable = false;
    await this.worker.terminate();
    await this.exited;
  }

  // The clock starts only once a ready sandbox has the snippet, so a busy pool never records a false timeout.
  private post(): void {
    const pending = this.pending;
    if (!pending) return;
    pending.timer = setTimeout(
      () => this.fail(`The Code step timed out after ${pending.timeoutMs}ms`),
      pending.timeoutMs,
    ).unref();
    this.worker.postMessage(pending.job);
  }

  private onMessage(message: SandboxMessage): void {
    if (message === 'ready') {
      this.ready = true;
      clearTimeout(this.startTimer);
      this.post();
      return;
    }
    if (message === 'started') {
      trace('started a step');
      return;
    }
    if (message.fault !== undefined) {
      logger.warn(`Code sandbox retired after an engine fault: ${message.fault}`);
      this.reusable = false;
    }
    if (message.wasmBytes > RETIRE_ABOVE_BYTES) this.reusable = false;
    this.settle('json' in message ? { json: message.json } : { error: message.error });
  }

  private fail(error: string): void {
    this.reusable = false;
    this.settle({ error });
  }

  private settle(outcome: SandboxOutcome): void {
    const pending = this.pending;
    if (!pending) return;
    this.drop();
    pending.settle(outcome);
  }
}

/**
 * Runs a user snippet in a REAL sandbox: QuickJS compiled to WebAssembly, on a thread of its own
 * (`code-sandbox.worker.ts`), never `node:vm`. Each snippet gets a fresh runtime, and its thread is
 * bounded by {@link CODE_TIME_LIMIT_MS} (the thread is terminated) and {@link CODE_MEMORY_LIMIT_BYTES}
 * (the WebAssembly maximum). Every failure is a {@link DomainError}.
 */
@Injectable()
export class CodeRunner implements OnModuleInit {
  private readonly slots = new Slots(CODE_SANDBOXES);
  private readonly idle: Sandbox[] = [];
  private readonly sandboxes = new Set<Sandbox>();
  private stopped = false;

  constructor(@Optional() private readonly startLimitMs: number = SANDBOX_START_LIMIT_MS) {}

  /** Fails the boot when the sandbox's worker file was not built beside this one. */
  onModuleInit(): void {
    if (!existsSync(WORKER_FILE)) throw new Error(`The Code sandbox's worker is missing: ${WORKER_FILE}`);
  }

  /** Run one snippet and return its JSON-shaped output; every guest failure mode is a {@link DomainError}. */
  async run(opts: CodeRunOptions): Promise<unknown> {
    if (this.stopped) return unfinished();
    const inputJson = serializeInput(opts.input);
    await this.slots.take();
    if (this.stopped) return unfinished();
    const outcome = await this.outcomeOf(
      { code: opts.code, inputJson, outputLimitBytes: opts.outputLimitBytes ?? CODE_OUTPUT_LIMIT_BYTES },
      opts.timeoutMs ?? CODE_TIME_LIMIT_MS,
    );
    if ('error' in outcome) throw new DomainError(outcome.error);
    try {
      return JSON.parse(outcome.json) as unknown;
    } catch (err) {
      throw new DomainError(`The Code step failed: ${errorMessage(err)}`);
    }
  }

  /** Terminate every sandbox; a step still in one, or waiting for one, is dropped and never settles. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.slots.drop();
    this.idle.length = 0;
    const sandboxes = [...this.sandboxes];
    this.sandboxes.clear();
    for (const sandbox of sandboxes) sandbox.drop();
    await Promise.all(sandboxes.map((sandbox) => sandbox.terminate()));
  }

  // Holds the slot taken for it, and gives it back however the job ends.
  private async outcomeOf(job: SandboxJob, timeoutMs: number): Promise<SandboxOutcome> {
    let sandbox: Sandbox;
    try {
      sandbox = this.sandboxFor();
    } catch (err) {
      this.slots.give();
      return { error: `The Code step failed: ${errorMessage(err)}` };
    }
    try {
      return await sandbox.run(job, timeoutMs);
    } finally {
      await this.release(sandbox);
    }
  }

  private sandboxFor(): Sandbox {
    for (let warm = this.idle.pop(); warm; warm = this.idle.pop()) {
      if (warm.usable) {
        warm.fromIdle();
        return warm;
      }
      this.sandboxes.delete(warm);
    }
    const fresh = new Sandbox(
      { memoryLimitBytes: CODE_MEMORY_LIMIT_BYTES, errorTextLimitChars: CODE_ERROR_TEXT_LIMIT_CHARS },
      this.startLimitMs,
    );
    this.sandboxes.add(fresh);
    return fresh;
  }

  // A retired sandbox frees its slot only once its thread has exited, so no more than CODE_SANDBOXES engines live.
  private async release(sandbox: Sandbox): Promise<void> {
    try {
      if (sandbox.usable && !this.stopped) {
        sandbox.toIdle();
        this.idle.push(sandbox);
      } else {
        await sandbox.terminate();
        this.sandboxes.delete(sandbox);
      }
    } finally {
      this.slots.give();
    }
  }
}

let fallback: CodeRunner | undefined;

/** The runner an interpreter built without one shares, one per module registry. */
export function defaultCodeRunner(): CodeRunner {
  fallback ??= new CodeRunner();
  return fallback;
}

/** Stop the shared fallback runner, if one was made. */
export async function stopDefaultCodeRunner(): Promise<void> {
  const runner = fallback;
  fallback = undefined;
  await runner?.stop();
}
