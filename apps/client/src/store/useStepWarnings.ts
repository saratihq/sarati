"use client";

import { create } from "zustand";
import type { SaveWarning } from "@/api/client";
import { irContentKey } from "@/lib/irCompare";

interface StepWarningsState {
  /** The document, by its content key, that is asked about now. */
  asking: string | null;
  /** The one `warnings` are about. */
  of: string | null;
  /** What a save of it would warn of. */
  warnings: SaveWarning[];
  /** node id → what of `warnings` is about that step. */
  byStep: Record<string, SaveWarning[] | undefined>;
}

export const NO_WARNINGS: StepWarningsState = { asking: null, of: null, warnings: [], byStep: {} };

export const useStepWarnings = create<StepWarningsState>(() => NO_WARNINGS);

export function tellWarnings(of: string, warnings: SaveWarning[]): void {
  const byStep: StepWarningsState["byStep"] = {};
  for (const warning of warnings) {
    if (warning.node_id) (byStep[warning.node_id] ??= []).push(warning);
  }
  useStepWarnings.setState({ asking: null, of, warnings, byStep });
}

/** Whether the editor shows what is wrong with `doc` at its steps, or is about to. */
export function shownAtSteps(doc: Record<string, unknown>): boolean {
  const { asking, of } = useStepWarnings.getState();
  const key = irContentKey(doc);
  return key === of || key === asking;
}
