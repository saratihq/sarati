import { getHeapStatistics } from 'node:v8';

import type { DomainError } from '../common/domain-error';
import {
  unfinishedDataFull,
  unfinishedDecisionRefused,
  unfinishedResultRefused,
} from '../entitlements/run-limits';

/** The part of the service's heap its unfinished runs may hold together when UNFINISHED_RUNS_MAX_BYTES is unset. */
const HEAP_SHARE = 1 / 4;
/** The part of that one workspace may hold. */
const WORKSPACE_SHARE = 1 / 2;
/** A decision of up to this many bytes is always taken: it is what lets a waiting run end. */
const SMALL_DECISION = 16 * 1024;
/** The least an even share is, more than any run's fixed part: among very many runs a plain part of the maximum would refuse every call. */
const LEAST_SHARE = 64 * 1024;

/** A run about to start: what it will hold, and the workspace it counts in. */
export interface HeldStart {
  id: string;
  workspace: string;
  size: number;
}

/** The workspace a run counts in: its own, or its user for a run in none. */
export const heldIn = (orgId: string | null | undefined, userId: string): string => orgId ?? `user:${userId}`;

/** What sets a called run apart: the run its tree began with, and whether an earlier process began it, so it runs again whole. */
export interface CalledRun {
  root: string;
  again: boolean;
}

/** What one unfinished run holds, counted from its admission, or its start, to its end. */
export class HeldRun {
  /** What it has collected since it started: results, events, decisions on their way to it, and what a run it called started from. */
  collected = 0;
  /** What of that it took while all held more than the maximum: from 0 again each time they fall back to it, and never what a replay brings back. */
  over = 0;
  /** The run whose even share it takes from: the one its tree began with, which is itself unless another called it. */
  readonly share: HeldRun;
  // Of `collected`, the decisions sent to it that it has not received yet.
  private coming = 0;

  constructor(
    private readonly all: HeldData,
    readonly id: string,
    readonly workspace: string,
    readonly start: number,
    root?: HeldRun,
    private readonly again = false,
  ) {
    this.share = root ?? this;
  }

  get size(): number {
    return this.start + this.collected;
  }

  /** Counts `size` more bytes a replay brought back. */
  add(size: number): void {
    this.collected += size;
    this.all.counted(this, size);
  }

  /** Counts `size` bytes it is about to keep, or throws `refused` when it can't: with them the maximum is passed, and its tree has taken more than an even share since it was. A called run that runs again is only counted, as a replay is. */
  take(size: number, refused: (max: number) => DomainError = unfinishedResultRefused): void {
    if (this.again) return this.add(size);
    if (this.all.full(this, size)) throw refused(this.all.max);
    this.add(size);
    if (this.all.passed) this.over += size;
  }

  /** Takes back `size` bytes it took and did not keep. */
  giveBack(size: number): void {
    this.over = Math.max(0, this.over - size);
    this.add(-size);
  }

  /** Counts a decision of `size` bytes about to be sent to it, or throws why it can't take it; the answer takes that back, for one that was not sent. */
  expect(size: number): () => void {
    if (size <= SMALL_DECISION) return () => undefined;
    this.take(size, unfinishedDecisionRefused);
    this.coming += size;
    return () => this.giveBack(this.arrived(size));
  }

  /** Counts an event of `size` bytes it received, but for what was counted as it was sent. */
  receive(size: number): void {
    this.add(size - this.arrived(size));
  }

  /** Takes back all it holds, as it ends. */
  release(): void {
    this.all.release(this);
  }

  private arrived(size: number): number {
    const counted = Math.min(this.coming, size);
    this.coming -= counted;
    return counted;
  }
}

/**
 * What every unfinished run of this process holds in memory, in bytes, against one maximum: a new run past it is
 * refused, and past it a result only to a run whose tree has taken more than an even share since. So what the runs take
 * after a start never passes twice the maximum, or by at most 64 KiB for each run that takes something; what a restart
 * brings back, small decisions, and what a test of a step or an agent starts from come on top.
 */
export class HeldData {
  /** The most the unfinished runs may hold together before a new one is refused; Infinity for none. */
  readonly max: number;
  private total = 0;
  private readonly runs = new Map<string, HeldRun>();
  private readonly workspaces = new Map<string, number>();

  /** `max` is UNFINISHED_RUNS_MAX_BYTES: 0 for none, null for a quarter of the heap this process may use. */
  constructor(max: number | null) {
    this.max = max === 0 ? Infinity : (max ?? Math.floor(getHeapStatistics().heap_size_limit * HEAP_SHARE));
  }

  /** Whether the runs hold more than the maximum. */
  get passed(): boolean {
    return this.total > this.max;
  }

  /** Counts runs about to start, all of them or, throwing why, none; those alone, in all or in their workspace, are let in whatever their size, or nothing would ever take them. */
  admit(starts: readonly HeldStart[]): HeldRun[] {
    if (starts.length === 0) return [];
    const sizes = new Map<string, number>();
    for (const { workspace, size } of starts) sizes.set(workspace, (sizes.get(workspace) ?? 0) + size);
    const together = [...sizes.values()].reduce((sum, size) => sum + size, 0);
    if (this.total > 0 && this.total + together > this.max) throw unfinishedDataFull('instance', this.max);
    const share = this.max * WORKSPACE_SHARE;
    for (const [workspace, size] of sizes) {
      const held = this.workspaces.get(workspace) ?? 0;
      if (held > 0 && held + size > share) throw unfinishedDataFull('workspace', share);
    }
    return starts.map(({ id, workspace, size }) => this.opened(id, workspace, size));
  }

  /** The count of a run that starts: the one its admission opened, else one of its own starting from `size()` bytes. */
  open(id: string, workspace: string, size: () => number, called?: CalledRun): HeldRun {
    return this.runs.get(id) ?? this.opened(id, workspace, size(), called);
  }

  /** The ids of the runs that are at work in this process, those a cancel ended and that still have a step under way among them. */
  ids(): string[] {
    return [...this.runs.keys()];
  }

  /** The count of an unfinished run, by its id. */
  of(id: string | undefined): HeldRun | undefined {
    return id === undefined ? undefined : this.runs.get(id);
  }

  /** Whether `size` more bytes pass the maximum, and take what the tree of `run` took since it was passed over an even share of it: one part for each tree, and never less than {@link LEAST_SHARE}. */
  full(run: HeldRun, size: number): boolean {
    if (this.total + size <= this.max) return false;
    const trees = new Set<HeldRun>();
    let taken = size;
    for (const each of this.runs.values()) {
      trees.add(each.share);
      if (each.share === run.share) taken += each.over;
    }
    return taken > Math.max(this.max / trees.size, LEAST_SHARE);
  }

  counted(run: HeldRun, size: number): void {
    if (this.runs.get(run.id) !== run) return;
    const wasPassed = this.passed;
    this.total += size;
    this.workspaces.set(run.workspace, (this.workspaces.get(run.workspace) ?? 0) + size);
    if (wasPassed && !this.passed) for (const each of this.runs.values()) each.over = 0;
  }

  /** Forgets a run that ended or never started; one opened since on its id stays. */
  release(run: HeldRun): void {
    if (this.runs.get(run.id) !== run) return;
    this.counted(run, -run.size);
    this.runs.delete(run.id);
    if (this.workspaces.get(run.workspace) === 0) this.workspaces.delete(run.workspace);
  }

  private opened(id: string, workspace: string, start: number, called?: CalledRun): HeldRun {
    this.runs.get(id)?.release();
    const run = new HeldRun(this, id, workspace, start, this.of(called?.root), called?.again);
    this.runs.set(id, run);
    this.counted(run, start);
    return run;
  }
}
