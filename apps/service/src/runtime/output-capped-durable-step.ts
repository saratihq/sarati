import { ForwardingDurableStep, type DurableStep } from '../providers/durable-step';
import { jsonBytesExceed, stepOutputTooLarge } from './step-output-cap';
import { dataRefusal } from './stored-data';

/** A run's substrate with every op's value checked inside its own body, so the substrate records a refusal in place of a value over `max` bytes (0 for none), or one it can't store. */
export class OutputCappedDurableStep extends ForwardingDurableStep {
  constructor(
    inner: DurableStep,
    private readonly max: number,
  ) {
    super(inner);
  }

  override run<T>(name: string, fn: () => Promise<T>): Promise<T> {
    return this.inner.run(name, async () => {
      const value = await fn();
      if (this.max > 0 && jsonBytesExceed(value, this.max)) throw stepOutputTooLarge(this.max);
      const refusal = dataRefusal(value, this.max, 422);
      if (refusal) throw refusal;
      return value;
    });
  }
}
