"use client";

import { create } from "zustand";
import type { SaveWarning } from "@/api/client";
import { irContentKey } from "@/lib/irCompare";

interface StepWarningsState {
  /** The document, by its content key, that `warnings` are about. */
  of: string | null;
  /** What a save of it would warn of. */
  warnings: SaveWarning[];
  /** node id → what of `warnings` is about that step. */
  byStep: ReadonlyMap<string, SaveWarning[]>;
}

export const NO_WARNINGS: StepWarningsState = { of: null, warnings: [], byStep: new Map() };

export const useStepWarnings = create<StepWarningsState>(() => NO_WARNINGS);

export function tellWarnings(of: string, warnings: SaveWarning[]): void {
  const byStep = new Map<string, SaveWarning[]>();
  for (const warning of warnings) {
    if (warning.node_id) byStep.set(warning.node_id, [...(byStep.get(warning.node_id) ?? []), warning]);
  }
  useStepWarnings.setState({ of, warnings, byStep });
}

/** Whether the editor shows what is wrong with `doc` at its steps. */
export const shownAtSteps = (doc: Record<string, unknown>): boolean => irContentKey(doc) === useStepWarnings.getState().of;
