import { performance } from 'node:perf_hooks';

// Preloaded into a service under test: every look at the clock finds it 5 ms on, so that each query counts as a slow one and what its entry holds is seen.
const now = performance.now.bind(performance);
let ahead = 0;
performance.now = () => now() + (ahead += 5);
