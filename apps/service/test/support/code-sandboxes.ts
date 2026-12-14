import { stop as stopEsbuild } from 'esbuild';

import { stopDefaultCodeRunner } from '../../src/runtime/code-runner';

// esbuild's first sync transpile starts a worker thread that outlives the suite, holding its realm, until stopped.
afterAll(() => Promise.all([stopDefaultCodeRunner(), stopEsbuild()]));
