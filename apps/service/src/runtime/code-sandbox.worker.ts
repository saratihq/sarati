import { parentPort, workerData, type MessagePort } from 'node:worker_threads';

import releaseAsyncVariant from '@jitl/quickjs-singlefile-cjs-release-asyncify';
import {
  newQuickJSAsyncWASMModuleFromVariant,
  newVariant,
  type QuickJSAsyncContext,
  type QuickJSAsyncRuntime,
  type QuickJSAsyncWASMModule,
  type QuickJSHandle,
} from 'quickjs-emscripten';

import { errorMessage } from '../common/error-message';
import { cutText } from '../common/whole-json';
import type { SandboxData, SandboxJob, SandboxOutcome, SandboxReply } from './code-runner';

const WASM_PAGE_BYTES = 64 * 1024;
// The 16 MiB this QuickJS build declares; a smaller initial memory fails to link.
const INITIAL_PAGES = 256;
// Below the host V8 stack, so deep recursion ends in the guest's own `stack overflow`.
const STACK_LIMIT_BYTES = 256 * 1024;
// Emscripten's last resize try grows the heap 5%: once that is refused, no allocation fits.
const SMALLEST_GROWTH = 1.05;
const INPUT_GLOBAL = '__ORCHESTR_CODE_INPUT__';
// Cut inside the guest: a text too long to copy out of the sandbox's memory would come back empty.
const SHORTEN_THROWN = `(e, n) => {
  if (typeof e === 'string') return e.length > n ? e.slice(0, n + 1) : e;
  const m = e !== null && typeof e === 'object' ? e.message : undefined;
  return typeof m === 'string' && m.length > n ? { message: m.slice(0, n + 1) } : e;
}`;

interface WasmMemory {
  readonly buffer: ArrayBuffer;
  grow(pages: number): number;
}

// The Node typings declare no WebAssembly values; this is the one the sandbox uses.
declare const WebAssembly: { Memory: new (descriptor: { initial: number; maximum: number }) => WasmMemory };

function wrap(code: string): string {
  return `(async () => {
  "use strict";
  const { steps, trigger } = JSON.parse(globalThis.${INPUT_GLOBAL});
  delete globalThis.${INPUT_GLOBAL};
  const __orchestr_run = async () => {
${code}
  };
  const __orchestr_result = await __orchestr_run();
  return JSON.stringify(__orchestr_result === undefined ? null : __orchestr_result);
})()`;
}

function outputOf(json: unknown, limitBytes: number): SandboxOutcome {
  if (typeof json !== 'string') return { json: 'null' };
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > limitBytes) {
    return {
      error: `The Code step returned too much data — ${Math.ceil(bytes / 1024)}KB exceeds the ${Math.round(
        limitBytes / 1024,
      )}KB output limit. Return a summary or a reference instead of the full payload.`,
    };
  }
  return { json };
}

class SandboxMemory {
  readonly memory: WasmMemory;
  full = false;

  constructor(private readonly limitBytes: number) {
    this.memory = new WebAssembly.Memory({ initial: INITIAL_PAGES, maximum: limitBytes / WASM_PAGE_BYTES });
    const grow = this.memory.grow.bind(this.memory);
    // Emscripten swallows a refused grow, and QuickJS then throws null when it cannot build its out-of-memory error.
    this.memory.grow = (pages) => {
      try {
        return grow(pages);
      } catch (err) {
        this.full ||= this.bytes * SMALLEST_GROWTH > this.limitBytes;
        throw err;
      }
    };
  }

  watch(): void {
    this.full = false;
  }

  get bytes(): number {
    return this.memory.buffer.byteLength;
  }
}

class Sandbox {
  constructor(
    private readonly engine: QuickJSAsyncWASMModule,
    private readonly memory: SandboxMemory,
    private readonly errorTextLimitChars: number,
  ) {}

  // No reply while the guest's promise is still pending once its jobs drain: it can never settle.
  async execute(job: SandboxJob): Promise<SandboxReply | undefined> {
    this.memory.watch();
    const runtime = this.engine.newRuntime();
    runtime.setMaxStackSize(STACK_LIMIT_BYTES);
    const context = runtime.newContext();
    let outcome: SandboxOutcome | undefined;
    let fault: string | undefined;
    try {
      ({ outcome, fault } = await this.evaluate(context, runtime, job));
    } catch (err) {
      fault = this.capped(errorMessage(err));
      outcome = { error: `The Code step failed: ${fault}` };
    } finally {
      try {
        context.dispose();
        runtime.dispose();
      } catch (err) {
        fault ??= this.capped(errorMessage(err));
      }
    }
    if (!outcome) return undefined;
    return {
      ...outcome,
      wasmBytes: this.memory.bytes,
      ...(fault === undefined ? {} : { fault }),
    };
  }

  private async evaluate(
    context: QuickJSAsyncContext,
    runtime: QuickJSAsyncRuntime,
    job: SandboxJob,
  ): Promise<{ outcome?: SandboxOutcome; fault?: string }> {
    const inputHandle = context.newString(job.inputJson);
    context.setProp(context.global, INPUT_GLOBAL, inputHandle);
    inputHandle.dispose();

    const evalResult = await context.evalCodeAsync(wrap(job.code));
    if (evalResult.error) {
      const message = this.messageOf(context, evalResult.error);
      evalResult.error.dispose();
      return { outcome: { error: `The Code step failed to compile: ${message}` } };
    }
    const promise = evalResult.value;
    try {
      const drained = runtime.executePendingJobs();
      if (drained.error) {
        const message = this.messageOf(context, drained.error);
        drained.error.dispose();
        return { outcome: { error: `The code stopped with an error: ${message}` }, fault: message };
      }
      const state = context.getPromiseState(promise);
      if (state.type === 'fulfilled') {
        const json: unknown = context.dump(state.value);
        state.value.dispose();
        return { outcome: outputOf(json, job.outputLimitBytes) };
      }
      if (state.type === 'rejected') {
        const message = this.messageOf(context, state.error);
        state.error.dispose();
        return { outcome: { error: `The code stopped with an error: ${message}` } };
      }
      return {};
    } finally {
      promise.dispose();
    }
  }

  private messageOf(context: QuickJSAsyncContext, thrown: QuickJSHandle): string {
    const shortened = this.shortened(context, thrown);
    try {
      return this.messageFrom(context.dump(shortened ?? thrown));
    } finally {
      shortened?.dispose();
    }
  }

  private shortened(context: QuickJSAsyncContext, thrown: QuickJSHandle): QuickJSHandle | undefined {
    const shorten = context.evalCode(SHORTEN_THROWN);
    if (shorten.error) {
      shorten.error.dispose();
      return undefined;
    }
    const limit = context.newNumber(this.errorTextLimitChars);
    const result = context.callFunction(shorten.value, context.undefined, thrown, limit);
    limit.dispose();
    shorten.value.dispose();
    if (result.error) {
      result.error.dispose();
      return undefined;
    }
    return result.value;
  }

  private messageFrom(dumped: unknown): string {
    if (dumped == null && this.memory.full) return 'out of memory';
    if (dumped && typeof dumped === 'object' && 'message' in dumped) {
      const message = (dumped as { message?: unknown }).message;
      if (typeof message === 'string' && message.length > 0) return this.capped(message);
    }
    return this.capped(typeof dumped === 'string' ? dumped : String(JSON.stringify(dumped)));
  }

  private capped(text: string): string {
    return text.length > this.errorTextLimitChars ? `${cutText(text, this.errorTextLimitChars)}…` : text;
  }
}

async function serve(
  port: MessagePort,
  { memoryLimitBytes, errorTextLimitChars }: SandboxData,
): Promise<void> {
  const memory = new SandboxMemory(memoryLimitBytes);
  const engine = await newQuickJSAsyncWASMModuleFromVariant(
    newVariant(releaseAsyncVariant, { wasmMemory: memory.memory }),
  );
  const sandbox = new Sandbox(engine, memory, errorTextLimitChars);
  await sandbox.execute({ code: 'return 1', inputJson: '{}', outputLimitBytes: 64 });
  port.on('message', (job: SandboxJob) => {
    port.postMessage('started');
    void sandbox.execute(job).then((reply) => {
      if (reply) port.postMessage(reply);
    });
  });
  port.postMessage('ready');
}

// A start or job that throws is left unhandled: the host sees it as the worker's `error`.
if (parentPort) void serve(parentPort, workerData as SandboxData);
