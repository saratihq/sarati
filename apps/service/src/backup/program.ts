import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import type { Readable } from 'node:stream';

import { cutText } from '../common/whole-json';

const KILL_AFTER_MS = 10_000;
/** Of what a program writes to stderr, as much is kept of its beginning and of its end. */
const KEPT_STDERR = 4_000;
const MAX_REASON = 300;

const running = new Set<number>();

// docker/all-in-one/backup.sh ends what this file still names once node is gone, however it went.
function noteRunning(): void {
  const file = process.env.BACKUP_PROGRAMS;
  if (file) writeFileSync(file, [...running].map((pid) => `${pid}\n`).join(''));
}

/** How a program ended: its exit code, null after a signal, and what it wrote to stderr, without the middle of much; before that, what came in on descriptor 3. */
export interface Ended {
  code: number | null;
  stderr: string;
}

/** A program with a process group of its own, so ending it ends what it started too. */
export interface Program {
  child: ChildProcessWithoutNullStreams;
  ended: Promise<Ended>;
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (err) {
    // Nothing of the group is left; macOS says EPERM while its last member is still being cleared away.
    if (!['ESRCH', 'EPERM'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
  }
}

/** End every program still running, and what each started, at once. */
export function endPrograms(): void {
  for (const pid of running) signalGroup(pid, 'SIGKILL');
}

/** Start `command` with nothing but `env`; once `limit` aborts, it and what it started are asked to stop, and killed 10 seconds later. */
export function startProgram(
  command: string,
  args: string[],
  env: Record<string, string>,
  limit?: AbortSignal,
): Program {
  const child = spawn(command, args, {
    env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  const { pid } = child;
  let stderr = '';
  let aside = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = withoutMiddle(stderr + chunk.toString('utf8'));
  });
  (child.stdio[3] as Readable).on('data', (chunk: Buffer) => {
    aside = withoutMiddle(aside + chunk.toString('utf8'));
  });
  // A program that ends without reading its input closes the pipe under it; its exit code says why.
  child.stdin.on('error', () => undefined);

  let kill: NodeJS.Timeout | undefined;
  const stop = (): void => {
    if (pid === undefined) return;
    signalGroup(pid, 'SIGTERM');
    kill = setTimeout(() => signalGroup(pid, 'SIGKILL'), KILL_AFTER_MS);
  };
  if (pid !== undefined) {
    running.add(pid);
    noteRunning();
  }
  if (limit?.aborted) stop();
  limit?.addEventListener('abort', stop, { once: true });

  const ended = new Promise<Ended>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => {
      if (pid !== undefined) signalGroup(pid, 'SIGKILL');
    });
    child.once('close', (code) => resolve({ code, stderr: aside + stderr }));
  }).finally(() => {
    clearTimeout(kill);
    limit?.removeEventListener('abort', stop);
    if (pid !== undefined) running.delete(pid);
    noteRunning();
  });
  return { child, ended };
}

/** Run `command` to its end with `input` on stdin, and answer what it printed. */
export async function runProgram(
  command: string,
  args: string[],
  opts: { env: Record<string, string>; input?: string; limit?: AbortSignal },
): Promise<Ended & { stdout: string }> {
  const { child, ended } = startProgram(command, args, opts.env, opts.limit);
  const printed: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => printed.push(chunk));
  child.stdin.end(opts.input ?? '');
  const end = await ended;
  opts.limit?.throwIfAborted();
  return { ...end, stdout: Buffer.concat(printed).toString('utf8') };
}

const withoutMiddle = (text: string): string =>
  text.length <= 2 * KEPT_STDERR ? text : `${cutText(text, KEPT_STDERR)}\n${text.slice(-KEPT_STDERR)}`;

/** The first error one of Postgres' programs named, or null. What follows it can quote a row, and so can the words of a failed COPY. */
export function firstError(stderr: string): string | null {
  const said = /\w+: error: .*/.exec(stderr)?.[0];
  if (!said) return null;
  return cutText(/copy/i.test(said) ? said.replace(/(ERROR: [^"]*)".*/, '$1[…]') : said, MAX_REASON);
}

/** The last line a program wrote to stderr that says something. */
export const lastWords = (stderr: string): string =>
  stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1) ?? 'no reason given';
