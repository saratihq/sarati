import {
  type DurableStep,
  type EventWait,
  ForwardingDurableStep,
  type ParkHooks,
} from '../providers/durable-step';
import type { HeldRun } from './held-data';
import { stepOutputTooLarge } from './step-output-cap';
import { dataRefusal, heldBytes } from './stored-data';

/**
 * A run's substrate with every op's value checked inside its own body, so the substrate records a refusal in place of
 * a value over `max` bytes (0 for none), of one it can't store, or of one the unfinished runs have no room for; what
 * comes back, from its body or from a replay, is counted in `held`.
 */
export class OutputCappedDurableStep extends ForwardingDurableStep {
  constructor(
    inner: DurableStep,
    private readonly max: number,
    private readonly held: HeldRun,
  ) {
    super(inner);
  }

  override async run<T>(name: string, fn: () => Promise<T>): Promise<T> {
    // Counted in the body, so results of steps side by side are never let in on the same room.
    let counted: number | null = null;
    try {
      const value = await this.inner.run(name, async () => {
        const result = await fn();
        const size = heldBytes(result, this.max);
        if (size === null) throw stepOutputTooLarge(this.max);
        const refusal = dataRefusal(result, this.max, 422);
        if (refusal) throw refusal;
        this.held.take(size);
        counted = size;
        return result;
      });
      if (counted === null) this.held.add(heldBytes(value)!);
      return value;
    } catch (err) {
      if (counted !== null) this.held.giveBack(counted);
      throw err;
    }
  }

  override async waitForEvent<T = unknown>(wait: EventWait, hooks: ParkHooks): Promise<T | null> {
    const payload = await this.inner.waitForEvent<T>(wait, hooks);
    this.held.receive(heldBytes(payload)!);
    return payload;
  }
}
