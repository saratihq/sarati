import pino, { type DestinationStream } from 'pino';

/** The log's way to stdout: in the background while the process runs, so a slow reader never holds it up, and directly from the abort of `stopping` on, as the signal that ends a stop waits for no background write. */
export function logOutput(stopping: AbortSignal): DestinationStream {
  const background = pino.destination({ dest: 1, sync: false });
  const direct = pino.destination({ dest: 1, sync: true });
  stopping.addEventListener('abort', () => background.flushSync(), { once: true });
  return { write: (line) => void (stopping.aborted ? direct : background).write(line) };
}
