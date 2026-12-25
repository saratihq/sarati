/** What a run's Reply step answered. */
export interface Answer {
  value: unknown;
}

/**
 * Hands what a run answers to whoever waits for it, once its Reply step is recorded. In memory: who waits is a request
 * to this process, so a run replayed after a crash finds nobody and answers nobody twice.
 */
export class RunAnswers {
  private readonly waiting = new Map<string, (answer: Answer) => void>();

  /** Has `told` called with the run's answer, once, until the function returned is called. */
  listen(runId: string, told: (answer: Answer) => void): () => void {
    this.waiting.set(runId, told);
    return () => {
      if (this.waiting.get(runId) === told) this.waiting.delete(runId);
    };
  }

  give(runId: string, answer: Answer): void {
    const told = this.waiting.get(runId);
    this.waiting.delete(runId);
    told?.(answer);
  }
}
