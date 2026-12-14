import { Worker } from 'node:worker_threads';

it('leaves behind a thread that runs on after the run is over', () => {
  void new Worker('setInterval(() => undefined, 1_000)', { eval: true });
});
