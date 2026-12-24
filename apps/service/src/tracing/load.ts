import type { Sender } from './on/sender';
import { addEnvFile, tracingSettings } from './settings';

addEnvFile(process.env);
const settings = tracingSettings(process.env);

/** Why tracing is off although the settings ask for it, for the log once there is one. */
export const tracingProblem = settings.address === null ? settings.problem : undefined;

/* eslint-disable @typescript-eslint/no-require-imports -- import() would load it after the rest of main.ts */

/** Tracing while it is on, null while it is off. main.ts imports this first: it has to be in place before what it watches is loaded, and while it is off none of its packages is. */
export const tracing: Pick<Sender, 'lost' | 'shutdown'> | null =
  settings.address === null
    ? null
    : (require('./on/tracer') as typeof import('./on/tracer')).startTracing('sarati-service', settings);

type Runs = typeof import('./on/runs');
const off: Runs = {
  traceLink: () => ({}),
  causedBy: (reported) => reported,
  runBegins: (_run, execute) => execute,
  tracedSteps: (steps) => steps,
  stepIs: () => undefined,
};

/** What follows runs and their steps; does nothing while tracing is off. */
export const { traceLink, causedBy, runBegins, tracedSteps, stepIs }: Runs = tracing
  ? (require('./on/runs') as Runs)
  : off;
