import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import workerThreads from 'node:worker_threads';

import { Logger } from '@nestjs/common';

import { DomainError } from '../common/domain-error';
import {
  CODE_ERROR_TEXT_LIMIT_CHARS,
  CODE_INPUT_LIMIT_BYTES,
  CODE_SANDBOXES,
  CODE_TIME_LIMIT_MS,
  CodeRunner,
  type CodeInput,
  type SandboxMessage,
} from './code-runner';

// Starting a thread can take seconds on a busy machine, and no test here is about how long that is.
jest.setTimeout(60_000);

const MiB = 1024 * 1024;
// For a step whose test is not about time: a busy machine can need longer than CODE_TIME_LIMIT_MS.
const UNHURRIED_MS = 50_000;
const LOOP = 'while (true) {}';
const HANG = 'await new Promise(() => {}); return 1;';
const turn = () => new Promise((resolve) => setImmediate(resolve));

/** The sandbox threads started from here on, and how many snippets they have begun. */
function watchThreads() {
  const RealWorker = workerThreads.Worker;
  const threads: workerThreads.Worker[] = [];
  let begun = 0;
  const spy = jest
    .spyOn(workerThreads, 'Worker')
    .mockImplementation((...args: ConstructorParameters<typeof RealWorker>) => {
      const thread = new RealWorker(...args);
      thread.on('message', (message: SandboxMessage) => {
        if (message === 'started') begun += 1;
      });
      threads.push(thread);
      return thread;
    });
  return {
    threads,
    /** Which of them have ended: an ended thread is given the id -1, and its sandbox's memory went with it. */
    ended: () => threads.map(({ threadId }) => threadId === -1),
    async begun(count: number): Promise<void> {
      while (begun < count) await turn();
    },
    restore: () => spy.mockRestore(),
  };
}

/** From here on a time limit passes only as `pass` says; threads still run by themselves. */
function handClock() {
  jest.useFakeTimers({ doNotFake: ['Date', 'nextTick', 'setImmediate', 'clearImmediate', 'queueMicrotask'] });
  return {
    pass: (ms: number) => jest.advanceTimersByTime(ms),
    /** How many limits are still to come. */
    limits: () => jest.getTimerCount(),
    restore: () => jest.useRealTimers(),
  };
}

/** Whether `work` is still unsettled once all that was ready to happen has. */
async function pending(work: Promise<unknown>): Promise<boolean> {
  let settled = false;
  const mark = () => (settled = true);
  work.then(mark, mark);
  await turn();
  return !settled;
}

/** The largest process RSS seen while `work` runs, sampled every 10 ms. */
async function peakRss<T>(work: Promise<T>): Promise<{ peak: number; settled: PromiseSettledResult<T> }> {
  let peak = process.memoryUsage.rss();
  const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage.rss())), 10);
  const [settled] = await Promise.allSettled([work]);
  clearInterval(sampler);
  return { peak: Math.max(peak, process.memoryUsage.rss()), settled };
}

/**
 * The sandbox proof: every guarantee making it safe to run user code is a NAMED test —
 * the boundary (no host reach), the bounds (time / memory / stack), and the marshalling. Isolation
 * is structural (the engine runs inside WASM), but assert it rather than assume it.
 */
describe('CodeRunner (WASM sandbox)', () => {
  const runner = new CodeRunner();
  afterAll(() => runner.stop());
  const emptyInput: CodeInput = { steps: {}, trigger: undefined };
  const run = (
    code: string,
    input: CodeInput = emptyInput,
    timeoutMs = UNHURRIED_MS,
    outputLimitBytes?: number,
  ) => runner.run({ code, input, timeoutMs, outputLimitBytes });

  describe('I/O contract', () => {
    it('maps input → output: reads steps.<id>.field and returns a transformed object', async () => {
      const input: CodeInput = { steps: { calc: { body: { a: 40, b: 2 } } }, trigger: undefined };
      const out = await run('return { total: steps.calc.body.a + steps.calc.body.b };', input);
      expect(out).toEqual({ total: 42 });
    });

    it('exposes the trigger payload as `trigger`', async () => {
      const input: CodeInput = { steps: { trigger: { name: 'ada' } }, trigger: { name: 'ada' } };
      expect(await run('return trigger.name.toUpperCase();', input)).toBe('ADA');
    });

    it('awaits an async snippet (async/await inside the sandbox)', async () => {
      const input: CodeInput = { steps: { n: 21 }, trigger: undefined };
      expect(await run('return await Promise.resolve(steps.n * 2);', input)).toBe(42);
    });

    it('a bare snippet with no return produces null', async () => {
      expect(await run('const x = 5;')).toBeNull();
    });

    it('coerces to the JSON data model (NaN/Infinity → null, undefined dropped)', async () => {
      expect(await run('return { a: NaN, b: Infinity, c: undefined, d: 1 };')).toEqual({
        a: null,
        b: null,
        d: 1,
      });
    });

    it('returns a deep copy — no live handle; the value is a plain host object', async () => {
      const out = await run('return { nested: { arr: [1, 2, 3] } };');
      expect(out).toEqual({ nested: { arr: [1, 2, 3] } });
      // A plain, mutable, structured-clone-equal host value (not a proxy/handle).
      (out as { nested: { arr: number[] } }).nested.arr.push(4);
      expect((out as { nested: { arr: number[] } }).nested.arr).toEqual([1, 2, 3, 4]);
    });

    it('cannot mutate the host scope (input is JSON-copied into the isolate)', async () => {
      const input: CodeInput = { steps: { data: { count: 1 } }, trigger: undefined };
      await run('steps.data.count = 999; return steps.data.count;', input);
      expect(input.steps.data).toEqual({ count: 1 }); // host object untouched
    });
  });

  describe('failure modes → clean DomainError', () => {
    it('a snippet that throws surfaces as a DomainError (message preserved)', async () => {
      await expect(run('throw new Error("kaboom");')).rejects.toMatchObject({
        constructor: DomainError,
        message: expect.stringContaining('kaboom'),
      });
    });

    it('a syntax error is a clean compile failure', async () => {
      await expect(run('return ((;')).rejects.toBeInstanceOf(DomainError);
    });

    it('a return value with a circular reference fails cleanly (not a host crash)', async () => {
      await expect(run('const o = {}; o.self = o; return o;')).rejects.toBeInstanceOf(DomainError);
    });

    it('a snippet that throws null reads `The code stopped with an error: null`', async () => {
      await expect(run('throw null;')).rejects.toThrow(
        new DomainError('The code stopped with an error: null'),
      );
    });

    it('a snippet that throws null after catching an allocation too large for the sandbox still reads `The code stopped with an error: null`', async () => {
      await expect(run('try { new ArrayBuffer(200 * 1024 * 1024); } catch {} throw null;')).rejects.toThrow(
        new DomainError('The code stopped with an error: null'),
      );
    });
  });

  describe('resource bounds', () => {
    it.each([
      ['a CPU-bound infinite loop', LOOP, 300],
      ['a never-resolving await', HANG, 300],
      ['a step given no limit of its own', LOOP, undefined],
    ])('kills %s at the time limit, not before, and ends its thread', async (_what, code, timeoutMs) => {
      const own = new CodeRunner();
      const seen = watchThreads();
      const clock = handClock();
      try {
        const limit = timeoutMs ?? CODE_TIME_LIMIT_MS;
        const ended = own.run({ code, input: emptyInput, timeoutMs }).catch((err: unknown) => err);
        await seen.begun(1);
        clock.pass(limit - 1);
        expect(clock.limits()).toBe(1);
        clock.pass(1);
        expect(clock.limits()).toBe(0);
        expect(await ended).toEqual(new DomainError(`The Code step timed out after ${limit}ms`));
        expect(seen.ended()).toEqual([true]);
      } finally {
        clock.restore();
        seen.restore();
        await own.stop();
      }
    });

    it('a memory bomb ends as out of memory at the 128 MB cap, and the next step runs', async () => {
      const before = process.memoryUsage.rss();
      const { peak, settled } = await peakRss(
        run('const a = []; for (;;) a.push(new Array(100000).fill(1));', emptyInput, UNHURRIED_MS),
      );
      expect(settled).toMatchObject({
        status: 'rejected',
        reason: { constructor: DomainError, message: expect.stringContaining('memory') },
      });
      expect(peak - before).toBeLessThan(512 * MiB);
      expect(await run('return 42;')).toBe(42);
    });

    it('run data that fills the sandbox while it is parsed ends as out of memory, never as threw: null', async () => {
      const big = Array.from({ length: 660_000 }, (_, i) => ({ id: i, name: `item-${i}`, ok: i % 2 === 0 }));
      const input: CodeInput = { steps: { big }, trigger: undefined };
      expect(JSON.stringify(input).length).toBeGreaterThan(29_000_000);
      expect(JSON.stringify(input).length).toBeLessThan(CODE_INPUT_LIMIT_BYTES);
      await expect(run('return steps.big.length;', input, UNHURRIED_MS)).rejects.toThrow(
        new DomainError('The code stopped with an error: out of memory'),
      );
      expect(await run('return 42;')).toBe(42);
    });

    it('a runaway recursion overflows the guest stack, not the host', async () => {
      await expect(run('function f() { return 1 + f(); } return f();')).rejects.toBeInstanceOf(DomainError);
    });

    it('rejects an output over the size cap — before the giant payload lands in the run record (B10)', async () => {
      // ~2KB return against a 1KB cap → a clean node failure, not a huge value passed through.
      await expect(run(`return 'x'.repeat(2000);`, emptyInput, undefined, 1024)).rejects.toMatchObject({
        constructor: DomainError,
        message: expect.stringMatching(/too much data|output limit/i),
      });
    });

    it('allows an output under the cap unchanged', async () => {
      const out = await run(`return 'x'.repeat(100);`, emptyInput, undefined, 1024);
      expect(out).toBe('x'.repeat(100));
    });
  });

  describe('isolation — no host capability is reachable', () => {
    it('process / require / fetch / setTimeout / global / Buffer are all absent', async () => {
      const out = await run(
        'return { process: typeof process, require: typeof require, fetch: typeof fetch, setTimeout: typeof setTimeout, global: typeof global, Buffer: typeof Buffer, module: typeof module };',
      );
      expect(out).toEqual({
        process: 'undefined',
        require: 'undefined',
        fetch: 'undefined',
        setTimeout: 'undefined',
        global: 'undefined',
        Buffer: 'undefined',
        module: 'undefined',
      });
    });

    it('the Function-constructor escape hatch cannot reach the host', async () => {
      // A classic vm-escape probe: reach a host global via `(function(){}).constructor`.
      // In the WASM isolate there is no host to reach — process stays undefined.
      expect(await run('return typeof (function(){}).constructor("return typeof process")();')).toBe(
        'string',
      );
      expect(await run('return (function(){}).constructor("return typeof process")();')).toBe('undefined');
    });

    it('the injected input global is cleaned up — the snippet sees only steps/trigger', async () => {
      expect(await run('return typeof globalThis.__ORCHESTR_CODE_INPUT__;')).toBe('undefined');
    });
  });

  describe('on threads of their own', () => {
    it("a snippet that never stops leaves the caller's event loop free", async () => {
      const own = new CodeRunner();
      try {
        // Its sandbox is up before the measuring, which is about the snippet.
        await own.run({ code: 'return 1;', input: emptyInput, timeoutMs: UNHURRIED_MS });
        const before = performance.eventLoopUtilization();
        await expect(own.run({ code: LOOP, input: emptyInput, timeoutMs: 1_000 })).rejects.toThrow(
          new DomainError('The Code step timed out after 1000ms'),
        );
        // The share of that second the caller was held, by work or by waiting.
        expect(performance.eventLoopUtilization(before).utilization).toBeLessThan(0.5);
      } finally {
        await own.stop();
      }
    });

    it('Code steps past CODE_SANDBOXES wait their turn, and none of the wait counts toward their time limit', async () => {
      const own = new CodeRunner();
      const seen = watchThreads();
      const clock = handClock();
      try {
        const loops = Array.from({ length: CODE_SANDBOXES }, () =>
          own.run({ code: LOOP, input: emptyInput, timeoutMs: 400 }).catch((err: unknown) => err),
        );
        const last = own.run({ code: 'return 1;', input: emptyInput, timeoutMs: 100 });
        await seen.begun(CODE_SANDBOXES);
        expect(clock.limits()).toBe(CODE_SANDBOXES);
        clock.pass(399);
        expect(clock.limits()).toBe(CODE_SANDBOXES);
        expect(await pending(last)).toBe(true);
        expect(seen.threads).toHaveLength(CODE_SANDBOXES);
        clock.pass(1);
        for (const loop of loops)
          expect(await loop).toEqual(new DomainError('The Code step timed out after 400ms'));
        expect(await last).toBe(1);
      } finally {
        clock.restore();
        seen.restore();
        await own.stop();
      }
    });

    it("a sandbox's start-up does not count toward the first step's time limit", async () => {
      const cold = new CodeRunner();
      const seen = watchThreads();
      const clock = handClock();
      try {
        const first = cold.run({ code: 'return 1;', input: emptyInput, timeoutMs: 40 });
        // No thread can say it is ready before the event loop's next turn, and none is awaited here.
        while (seen.threads.length === 0) await Promise.resolve();
        clock.pass(1_000);
        expect(await first).toBe(1);
      } finally {
        clock.restore();
        seen.restore();
        await cold.stop();
      }
    });

    it('a sandbox that grew past half its memory gives it back once its step ends', async () => {
      const own = new CodeRunner();
      const seen = watchThreads();
      const hold = (mib: number) =>
        own.run({
          code: `const a = []; for (let i = 0; i < ${mib}; i++) a.push('x'.repeat(1024 * 1024) + i); return a.length;`,
          input: emptyInput,
          timeoutMs: UNHURRIED_MS,
        });
      try {
        expect(await hold(1)).toBe(1);
        expect(seen.ended()).toEqual([false]);
        expect(await hold(90)).toBe(90);
        expect(seen.ended()).toEqual([true]);
      } finally {
        seen.restore();
        await own.stop();
      }
    });

    it('an input over a quarter of the sandbox memory is refused before it is copied', async () => {
      const input: CodeInput = { steps: { big: 'x'.repeat(CODE_INPUT_LIMIT_BYTES) }, trigger: undefined };
      await expect(run('return 1;', input)).rejects.toMatchObject({
        constructor: DomainError,
        message: expect.stringMatching(/input is too large/),
      });
    });

    it('a starting or working sandbox keeps its process alive, and an idle one does not', () => {
      const child = spawnSync(
        process.execPath,
        [
          '-r',
          require.resolve('ts-node/register/transpile-only'),
          '-e',
          "new (require('./src/runtime/code-runner').CodeRunner)().run({ code: 'return 6 * 7;', input: { steps: {} } }).then((v) => console.log(v));",
        ],
        { cwd: join(__dirname, '..', '..'), timeout: 15_000, encoding: 'utf8' },
      );
      expect({ stdout: child.stdout.trim(), status: child.status, signal: child.signal }).toEqual({
        stdout: '42',
        status: 0,
        signal: null,
      });
    });

    it('a stopped runner drops its jobs unsettled and leaves no snippet running', async () => {
      const own = new CodeRunner();
      const seen = watchThreads();
      try {
        const jobs = [
          ...Array.from({ length: CODE_SANDBOXES }, () =>
            own.run({ code: LOOP, input: emptyInput, timeoutMs: UNHURRIED_MS }),
          ),
          own.run({ code: 'return 1;', input: emptyInput }),
        ];
        await seen.begun(CODE_SANDBOXES);
        await own.stop();
        expect(seen.ended()).toEqual(Array.from({ length: CODE_SANDBOXES }, () => true));
        expect(await pending(Promise.race(jobs))).toBe(true);
        expect(seen.threads).toHaveLength(CODE_SANDBOXES);
      } finally {
        seen.restore();
      }
    });

    it("a snippet's thrown text is cut to CODE_ERROR_TEXT_LIMIT_CHARS, and the next step runs", async () => {
      const thrown = await run("throw new Error('x'.repeat(5e6));", emptyInput, UNHURRIED_MS).catch(
        (err: unknown) => err,
      );
      expect(thrown).toBeInstanceOf(DomainError);
      const { message } = thrown as DomainError;
      expect(message.startsWith('The code stopped with an error: ')).toBe(true);
      expect(message.length).toBeLessThanOrEqual(
        'The code stopped with an error: '.length + CODE_ERROR_TEXT_LIMIT_CHARS + 1,
      );
      expect(message.endsWith('x…')).toBe(true);
      expect(await run('return 42;')).toBe(42);
    });

    it('an error message too large to copy out of the sandbox still keeps its first characters', async () => {
      await expect(
        run("throw new Error('y'.repeat(40 * 1024 * 1024));", emptyInput, UNHURRIED_MS),
      ).rejects.toThrow(
        new DomainError(`The code stopped with an error: ${'y'.repeat(CODE_ERROR_TEXT_LIMIT_CHARS)}…`),
      );
    });

    it('an output the host cannot parse fails its step as `The Code step failed`', async () => {
      await expect(run("JSON.stringify = () => '{'; return 1;")).rejects.toMatchObject({
        constructor: DomainError,
        message: expect.stringMatching(/^The Code step failed: /),
      });
    });

    it('a sandbox thread that cannot be created fails its step and gives its turn back', async () => {
      const own = new CodeRunner();
      const spawn = jest.spyOn(workerThreads, 'Worker');
      for (let i = 0; i < CODE_SANDBOXES; i++) {
        spawn.mockImplementationOnce(() => {
          throw Object.assign(new Error('uv_thread_create EAGAIN'), { code: 'ERR_WORKER_INIT_FAILED' });
        });
      }
      try {
        const failed = await Promise.allSettled(
          Array.from({ length: CODE_SANDBOXES }, () => own.run({ code: 'return 1;', input: emptyInput })),
        );
        for (const settled of failed) {
          expect(settled).toMatchObject({
            status: 'rejected',
            reason: { constructor: DomainError, message: 'The Code step failed: uv_thread_create EAGAIN' },
          });
        }
        spawn.mockRestore();
        const next = Promise.all(
          Array.from({ length: CODE_SANDBOXES + 1 }, () => own.run({ code: 'return 1;', input: emptyInput })),
        );
        expect(await next).toEqual(Array.from({ length: CODE_SANDBOXES + 1 }, () => 1));
      } finally {
        spawn.mockRestore();
        await own.stop();
      }
    });

    it('a step given a few MiB of run data keeps its sandbox warm for the next', async () => {
      const own = new CodeRunner();
      const RealWorker = workerThreads.Worker;
      const spawn = jest
        .spyOn(workerThreads, 'Worker')
        .mockImplementation((...args: ConstructorParameters<typeof RealWorker>) => new RealWorker(...args));
      try {
        const input: CodeInput = { steps: { big: 'x'.repeat(5 * MiB) }, trigger: undefined };
        for (let i = 0; i < 5; i++) {
          expect(await own.run({ code: 'return steps.big.length;', input, timeoutMs: UNHURRIED_MS })).toBe(
            5 * MiB,
          );
        }
        expect(spawn).toHaveBeenCalledTimes(1);
      } finally {
        spawn.mockRestore();
        await own.stop();
      }
    });

    it("an engine fault is logged, and never replaces the step's decided outcome", async () => {
      const own = new CodeRunner();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const RealWorker = workerThreads.Worker;
      const spawn = jest
        .spyOn(workerThreads, 'Worker')
        .mockImplementation((...args: ConstructorParameters<typeof RealWorker>) => new RealWorker(...args));
      try {
        expect(
          await own.run({
            code: 'Promise.resolve().then(() => { const a = []; for (;;) a.push(new Array(100000).fill(1)); }); return 1;',
            input: emptyInput,
            timeoutMs: UNHURRIED_MS,
          }),
        ).toBe(1);
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(/^Code sandbox retired after an engine fault: /),
        );
        expect(await own.run({ code: 'return 2;', input: emptyInput })).toBe(2);
        expect(spawn).toHaveBeenCalledTimes(2);
      } finally {
        spawn.mockRestore();
        warn.mockRestore();
        await own.stop();
      }
    });

    it('a sandbox that is not ready by the start deadline fails its step, and the next step runs', async () => {
      const hurried = new CodeRunner(1);
      try {
        await expect(hurried.run({ code: 'return 1;', input: emptyInput })).rejects.toMatchObject({
          constructor: DomainError,
          message: expect.stringMatching(/did not start/),
        });
      } finally {
        await hurried.stop();
      }
      expect(await run('return 1;')).toBe(1);
    });
  });

  describe('lifecycle stability', () => {
    it('stays healthy and does not leak across more killed runs than it has sandboxes', async () => {
      const own = new CodeRunner();
      const seen = watchThreads();
      const killed = CODE_SANDBOXES + 2;
      try {
        for (let i = 0; i < killed; i++) {
          await expect(own.run({ code: HANG, input: emptyInput, timeoutMs: 50 })).rejects.toThrow(
            'timed out',
          );
        }
        expect(await own.run({ code: 'return 42;', input: emptyInput, timeoutMs: UNHURRIED_MS })).toBe(42);
        expect(seen.ended()).toEqual([...Array.from({ length: killed }, () => true), false]);
      } finally {
        seen.restore();
        await own.stop();
      }
    });
  });
});
