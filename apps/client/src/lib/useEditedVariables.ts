"use client";

import { useEffect } from "react";
import { listVariables } from "@/api/variables";
import { onComeBack } from "@/lib/onComeBack";
import { useStepVariables } from "@/store/useStepVariables";

const nobodyKnows = () => useStepVariables.setState({ variables: null });

/** Keeps {@link useStepVariables} at the variables of workspace `orgId`, or of the active one where it is undefined; at none while it is null. */
export function useEditedVariables(orgId: string | null | undefined): void {
  useEffect(() => {
    if (orgId === null) return;
    let asked = 0;
    const ask = () => {
      const mine = ++asked;
      listVariables(orgId).then(
        (variables) => {
          if (mine === asked) useStepVariables.setState({ variables });
        },
        // What was read before still holds more than nothing does.
        () => {},
      );
    };
    ask();
    // They are set on another page.
    const stop = onComeBack(ask);
    return () => {
      asked = -1;
      stop();
      nobodyKnows();
    };
  }, [orgId]);
}
