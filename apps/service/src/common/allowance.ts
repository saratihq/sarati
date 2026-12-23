import { tooManyRequests } from './too-many-requests';

const WINDOW_MS = 60_000;

interface Window {
  used: number;
  endsAt: number;
}

/** A place taken from an allowance; giving it back twice gives it back once. */
export interface Place {
  giveBack(): void;
}

/** How often a minute each key may do something, where a place can be given back once it turns out not to count. */
export class Allowance {
  private readonly windows = new Map<string, Window>();
  private sweepAt = 0;

  constructor(private readonly perMinute: number) {}

  /** A place for `key`; throws the 429 naming its wait when it has none left. */
  take(key: string): Place {
    const now = Date.now();
    this.sweep(now);
    let window = this.windows.get(key);
    if (!window || window.endsAt <= now) {
      window = { used: 0, endsAt: now + WINDOW_MS };
      this.windows.set(key, window);
    }
    if (window.used >= this.perMinute) throw tooManyRequests(Math.ceil((window.endsAt - now) / 1000));
    window.used += 1;
    return placeIn(window);
  }

  get size(): number {
    return this.windows.size;
  }

  private sweep(now: number): void {
    if (now < this.sweepAt) return;
    this.sweepAt = now + WINDOW_MS;
    for (const [key, window] of this.windows) if (window.endsAt <= now) this.windows.delete(key);
  }
}

function placeIn(window: Window): Place {
  let held = true;
  return {
    giveBack: () => {
      if (held) window.used -= 1;
      held = false;
    },
  };
}
