"use client";

import { useState } from "react";
import { ApiError } from "@/api/client";
import type { EnvironmentReadiness, MissingVariable, SlotRefusal } from "@/api/environments";
import { useReadiness } from "@/lib/useReadiness";

/** What keeps a version from going live in `environment`: the accounts and the variables it lacks, or, where the service named no steps, its own sentence about the variables. */
export interface ReleaseBlock {
  environment: string;
  accounts: SlotRefusal | null;
  variables: MissingVariable[];
  said?: string;
}

const isEnvironmentRefusal = (e: ApiError) => e.code === "variables_not_set" || Boolean(e.code?.startsWith("environment_slots_"));

const refusalAs = (e: ApiError, environment: string): ReleaseBlock =>
  e.code === "variables_not_set"
    ? { environment, accounts: null, variables: [], said: e.message }
    : { environment, accounts: e.body as SlotRefusal, variables: [] };

function answerAs({ environment, refusal, variables_missing }: EnvironmentReadiness): ReleaseBlock | null {
  return refusal || variables_missing.length > 0
    ? { environment: environment.name, accounts: refusal, variables: variables_missing }
    : null;
}

/** What a dialog that releases a version says before the press: its button is held while the environment is asked about and while something is missing there, and never by a question that got no answer, since the service decides then. */
export function useReleaseCheck(
  workflowId: string,
  { environment, versionId, skip }: { environment: { id?: string; name: string }; versionId?: string; skip?: boolean },
): {
  checking: boolean;
  held: boolean;
  blocked: ReleaseBlock | null;
  /** Whether `e` refuses the release for what the environment lacks; `blocked` says it then, until the next answer. */
  refusedBy: (e: unknown) => boolean;
} {
  const { answer: last, error, overdue, check } = useReadiness(workflowId, { environmentId: environment.id, versionId, skip });
  const [refused, setRefused] = useState<{ error: ApiError; after: EnvironmentReadiness | null } | null>(null);
  const answer = last && versionId && last.version_id !== versionId ? null : last;
  const missing = answer && answerAs(answer);
  const unanswered = skip || error !== null || overdue;
  const checking = !unanswered && answer === null;
  return {
    checking,
    held: checking || (!unanswered && missing !== null),
    blocked: refused && refused.after === last ? refusalAs(refused.error, environment.name) : missing,
    refusedBy: (e) => {
      if (!(e instanceof ApiError) || !isEnvironmentRefusal(e)) return false;
      setRefused({ error: e, after: last });
      if (!skip) void check();
      return true;
    },
  };
}
