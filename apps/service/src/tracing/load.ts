import { tracesAddressOf } from './settings';

// main.ts imports this first: tracing has to be in place before what it watches is loaded, and while it is off none of its packages is.
if (tracesAddressOf(process.env) !== null) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- import() would load it after the rest of main.ts
  require('./on/tracer');
}
