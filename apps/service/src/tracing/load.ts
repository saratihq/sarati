import type { Sender } from './on/sender';
import { addEnvFile, tracingSettings } from './settings';

addEnvFile(process.env);
const settings = tracingSettings(process.env);

/** Why tracing is off although the settings ask for it, for the log once there is one. */
export const tracingProblem = settings.address === null ? settings.problem : undefined;

/** Tracing while it is on, null while it is off. main.ts imports this first: it has to be in place before what it watches is loaded, and while it is off none of its packages is. */
export const tracing: Pick<Sender, 'lost' | 'shutdown'> | null =
  settings.address === null
    ? null
    : // eslint-disable-next-line @typescript-eslint/no-require-imports -- import() would load it after the rest of main.ts
      (require('./on/tracer') as typeof import('./on/tracer')).startTracing('sarati-service', settings);
