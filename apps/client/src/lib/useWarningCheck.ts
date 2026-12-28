"use client";

import { useEffect, useMemo, useReducer, useRef } from "react";
import { ApiError, checkWorkflow } from "@/api/client";
import { irContentKey } from "@/lib/irCompare";
import { onComeBack } from "@/lib/onComeBack";
import { NO_WARNINGS, tellWarnings, useStepWarnings } from "@/store/useStepWarnings";

/** How long nothing changes before the service is asked, which answers 60 a minute. */
export const PAUSE_MS = 1000;

/** Keeps {@link useStepWarnings} up to date with the document being edited, null while there is none; `workflowId` is null for one never saved. */
export function useWarningCheck(workflowId: string | null, ir: Record<string, unknown> | null): void {
  const key = useMemo(() => (ir ? irContentKey(ir) : null), [ir]);
  const latest = useRef(ir);
  useEffect(() => {
    latest.current = ir;
  });
  // A variable added or an account connected in another tab changes the answer.
  const [asked, askAgain] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onComeBack(askAgain), []);

  useEffect(() => {
    if (key === null) {
      useStepWarnings.setState(NO_WARNINGS);
      return;
    }
    let older = false;
    const pause = setTimeout(() => {
      checkWorkflow(workflowId, latest.current!).then(
        ({ warnings }) => {
          if (!older) tellWarnings(key, warnings);
        },
        // Nothing is claimed about a document nobody checked, and the save says it then; asked too often, the last answer stands.
        (e: unknown) => {
          const stands = useStepWarnings.getState().of === key || (e instanceof ApiError && e.status === 429);
          if (!older && !stands) useStepWarnings.setState(NO_WARNINGS);
        },
      );
    }, PAUSE_MS);
    return () => {
      older = true;
      clearTimeout(pause);
    };
  }, [workflowId, key, asked]);

  useEffect(() => () => useStepWarnings.setState(NO_WARNINGS), []);
}
