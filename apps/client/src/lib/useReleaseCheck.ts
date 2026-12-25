"use client";

import { useState } from "react";
import { ApiError } from "@/api/client";
import type { AccountGap, EnvironmentReadiness, MissingVariable, StepSaid } from "@/api/environments";
import { useReadiness } from "@/lib/useReadiness";

/** What there is to say before a version goes live in `environment`: the accounts and the variables that lacks, or right after a press the service refused its own sentence about them; and the Code steps nobody could check. */
export interface ReleaseFindings {
  environment: string;
  accounts: AccountGap[];
  variables: MissingVariable[];
  said: { words: string; about: "accounts" | "variables" } | null;
  codeSteps: StepSaid[];
}

const NOTHING = { accounts: [], variables: [], said: null, codeSteps: [] };

const isEnvironmentRefusal = (e: ApiError) => e.code === "variables_not_set" || Boolean(e.code?.startsWith("environment_slots_"));

const refusalAs = (e: ApiError): Pick<ReleaseFindings, "accounts" | "variables" | "said"> => ({
  accounts: [],
  variables: [],
  said: { words: e.message, about: e.code === "variables_not_set" ? "variables" : "accounts" },
});

const answerAs = (answer: EnvironmentReadiness): ReleaseFindings => ({
  environment: answer.environment.name,
  accounts: answer.accounts_missing,
  variables: answer.variables_missing,
  said: null,
  codeSteps: answer.code_steps_with_variables,
});

/** What a dialog that releases a version says before the press: its button is held while the environment is asked about and while something is missing there, and never by a question that got no answer, since the service decides then. */
export function useReleaseCheck(
  workflowId: string,
  { environment, versionId, skip }: { environment: { id?: string; name: string }; versionId?: string; skip?: boolean },
): {
  checking: boolean;
  held: boolean;
  findings: ReleaseFindings;
  /** Whether `e` refuses the release for what the environment lacks; `findings` say it then, until the next answer. */
  refusedBy: (e: unknown) => boolean;
} {
  const { answer: last, error, overdue, check } = useReadiness(workflowId, { environmentId: environment.id, versionId, skip });
  const [refused, setRefused] = useState<{ error: ApiError; after: EnvironmentReadiness | null } | null>(null);
  const answer = last && versionId && last.version_id !== versionId ? null : last;
  const found = answer ? answerAs(answer) : { ...NOTHING, environment: environment.name };
  const lacks = found.accounts.length > 0 || found.variables.length > 0;
  const unanswered = skip || error !== null || overdue;
  const checking = !unanswered && answer === null;
  return {
    checking,
    held: checking || (!unanswered && lacks),
    findings: refused && refused.after === last ? { ...found, ...refusalAs(refused.error) } : found,
    refusedBy: (e) => {
      if (!(e instanceof ApiError) || !isEnvironmentRefusal(e)) return false;
      setRefused({ error: e, after: last });
      if (!skip) void check();
      return true;
    },
  };
}
