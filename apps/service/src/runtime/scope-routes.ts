import { type DagNode, failureOf } from './dag-plan';

const NONE: ReadonlySet<string> = new Set();

/** The output a step that ran left by: a router's own number, its error output, or `any` for the one output of another step. */
type Output = number | 'any' | 'error';

/** Whether a step that left by `output`, undefined for one that was skipped, did so by its normal output `port`; a document may leave a wire's number out. */
const leaves = (output: Output | undefined, port: number | undefined): boolean =>
  output === 'any' || (typeof output === 'number' && output === port);

/**
 * Which steps of one scope run (constitution row 12): one with a live source, unless a failure cut another of its wires
 * and none of its live ones comes from a path that handles that failure. A step a live error output leads straight to always runs.
 */
export class ScopeRoutes {
  private readonly leftBy = new Map<string, Output>();
  /** The failures whose handling led to each step that runs. */
  private readonly ledBy = new Map<string, ReadonlySet<string>>();
  /** The failures each skipped step is skipped for. */
  private readonly cutBy = new Map<string, ReadonlySet<string>>();

  /** Notes that a step ran, and which output it left by. */
  ran(id: string, output: Output = 'any'): void {
    this.leftBy.set(id, output);
  }

  /** Whether `node` runs, every source of it in this scope having run or been skipped. */
  takes({ id, guards }: Pick<DagNode, 'id' | 'guards'>): boolean {
    if (guards.length === 0) return true;
    const led = new Set<string>();
    const cut = new Set<string>();
    let live = false;
    let handles = false;
    for (const { source, port } of guards) {
      const failing = failureOf(source);
      const from = failing ?? source;
      const output = this.leftBy.get(from);
      if (failing === null ? leaves(output, port) : output === 'error') {
        live = true;
        if (failing !== null) {
          handles = true;
          led.add(failing);
        }
        for (const failure of this.ledBy.get(from) ?? NONE) led.add(failure);
      } else if (failing === null) {
        if (output === 'error') cut.add(from);
        // A step that ran has no entry.
        for (const failure of this.cutBy.get(from) ?? NONE) cut.add(failure);
      }
    }
    for (const failure of led) cut.delete(failure);
    const runs = live && (handles || cut.size === 0);
    if (runs) this.ledBy.set(id, led);
    else this.cutBy.set(id, cut);
    return runs;
  }
}
