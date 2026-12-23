import { tracingSettings } from './settings';

const { address, problem } = tracingSettings(process.env);

/** Why tracing is off although the settings ask for it, for the log once there is one. */
export const tracingProblem = problem;

// main.ts imports this first: tracing has to be in place before what it watches is loaded, and while it is off none of its packages is.
if (address !== null) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- import() would load it after the rest of main.ts
  require('./on/tracer');
}
