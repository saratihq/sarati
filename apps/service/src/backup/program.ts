import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';

const KILL_AFTER_MS = 10_000;
const KEPT_STDERR = 4_000;

const running = new Set<number>();

/** How a program ended: its exit code, null after a signal, and the end of what it wrote to stderr. */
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
  const child = spawn(command, args, { env, detached: true });
  const { pid } = child;
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-KEPT_STDERR);
  });
  // A program that ends without reading its input closes the pipe under it; its exit code says why.
  child.stdin.on('error', () => undefined);

  let kill: NodeJS.Timeout | undefined;
  const stop = (): void => {
    if (pid === undefined) return;
    signalGroup(pid, 'SIGTERM');
    kill = setTimeout(() => signalGroup(pid, 'SIGKILL'), KILL_AFTER_MS);
  };
  if (pid !== undefined) running.add(pid);
  if (limit?.aborted) stop();
  limit?.addEventListener('abort', stop, { once: true });

  const ended = new Promise<Ended>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => {
      if (pid !== undefined) signalGroup(pid, 'SIGKILL');
    });
    child.once('close', (code) => resolve({ code, stderr }));
  }).finally(() => {
    clearTimeout(kill);
    limit?.removeEventListener('abort', stop);
    if (pid !== undefined) running.delete(pid);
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

/** The last line a program wrote to stderr that says something. */
export const lastWords = (stderr: string): string =>
  stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1) ?? 'no reason given';
