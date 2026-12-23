import { Injectable } from '@nestjs/common';

/** How long a stop waits, all told, for work in flight: inside the 10 s Docker gives by default a container whose process is the agent. */
export const SHUTDOWN_WAIT_MS = 8_000;

/** Why work was ended before it was done: the agent is stopping. */
export class ShuttingDown extends Error {
  constructor() {
    super('the agent is stopping');
    this.name = 'ShuttingDown';
  }
}

/** Settles as `work` does, whichever way, and after `ms` at the latest; `work` goes on, its settling still handled. */
export async function settlesWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
  try {
    await Promise.race([
      work.then(
        () => undefined,
        () => undefined,
      ),
      timeUp,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The one deadline every wait of a stop shares, {@link SHUTDOWN_WAIT_MS} after the stop began. */
@Injectable()
export class ShutdownDeadline {
  private at: number | undefined;

  /** Whether the stop has begun. */
  get begun(): boolean {
    return this.at !== undefined;
  }

  /** The milliseconds left until the deadline; the first call begins the stop. */
  remainingMs(): number {
    const now = Date.now();
    this.at ??= now + SHUTDOWN_WAIT_MS;
    return Math.max(0, this.at - now);
  }
}
