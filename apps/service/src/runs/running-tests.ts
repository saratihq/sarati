import { workspaceTestLimit } from '../entitlements/run-limits';

/** Each workspace's step tests running now, counted in memory: a test records no run to count. */
export class RunningTests {
  private readonly running = new Map<string, number>();

  /** Runs `test` in one of `workspace`'s `max` places, held until the test itself ends; with none free it is refused. */
  async run<T>(workspace: string, max: number, test: () => Promise<T>): Promise<T> {
    const taken = this.running.get(workspace) ?? 0;
    if (taken >= max) throw workspaceTestLimit(max);
    this.running.set(workspace, taken + 1);
    try {
      return await test();
    } finally {
      this.leave(workspace);
    }
  }

  private leave(workspace: string): void {
    const left = (this.running.get(workspace) ?? 1) - 1;
    if (left > 0) this.running.set(workspace, left);
    else this.running.delete(workspace);
  }
}
