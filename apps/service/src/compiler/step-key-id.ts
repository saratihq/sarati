import { VARS_NAME } from '../runtime/run-names';

// The characters step keys and op names are built from: an id holding one could name another node's step.
const STEP_KEY_CHARS = /[|/#:]/;

/** Refuse a node id that holds a character step keys are built from, before it can name another node's step, and the one a run keeps the variables under. */
export function assertStepKeyId(id: string): void {
  if (STEP_KEY_CHARS.test(id)) {
    throw new Error(`Node id "${id}" can't contain "|", "/", "#" or ":" — they build its step's key`);
  }
  if (id === VARS_NAME) {
    throw new Error(`Node id "${id}" is taken: a run keeps the workflow's variables under it`);
  }
}
