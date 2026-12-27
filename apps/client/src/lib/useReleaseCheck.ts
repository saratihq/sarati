"use client";

import { useState } from "react";
import { ApiError, type AccountToSet, type Connection } from "@/api/client";
import type { AccountGap, EnvironmentReadiness, MissingVariable, StepSaid, VersionAccount } from "@/api/environments";
import { useReadiness } from "@/lib/useReadiness";

/** What there is to say before a version goes live in `environment`: what its accounts and variables lack that the dialog can't set itself, or right after a press the service refused its own sentence; and the Code steps nobody could check. */
export interface ReleaseFindings {
  environment: string;
  accounts: AccountGap[];
  variables: MissingVariable[];
  said: { words: string; about: "accounts" | "variables" | "changed" } | null;
  codeSteps: StepSaid[];
}

/** One app of the version, and the account of yours the release sets for it; null where one is set already, or none is chosen. */
export interface ReleaseAccount extends VersionAccount {
  picked: Connection | null;
  /** The steps and triggers the account that is set can't run, by name. */
  unserved: string[];
  /** Why it can't, by the service's name for it. */
  unfit: string | null;
}

/** What the environment runs the version's apps as once it is released. */
export interface ReleaseAccounts {
  rows: ReleaseAccount[];
  mayAssign: boolean;
  /** Other people's workflows run on them too. */
  shared: boolean;
  pick: (app: string, connectionId: string) => void;
  /** An account was connected for `app`: it is picked once it is known to serve. */
  connected: (app: string, connectionId: string) => void;
}

const NOTHING = { accounts: [], variables: [], said: null, codeSteps: [] };
// What refuses an account the window offered: the next answer says how things stand now.
const OUTDATED = new Set(["environment_account_changed", "environment_account_in_use", "environment_account_works"]);

const isEnvironmentRefusal = (e: ApiError) =>
  e.code === "variables_not_set" || OUTDATED.has(e.code ?? "") || Boolean(e.code?.startsWith("environment_slots_"));

function aboutOf({ code }: ApiError): NonNullable<ReleaseFindings["said"]>["about"] {
  if (OUTDATED.has(code ?? "")) return "changed";
  return code === "variables_not_set" ? "variables" : "accounts";
}

/** `found` with the service's own sentence, which stands for what it says is missing, or where a row says it by now, that it came about meanwhile. */
function withRefusal(found: ReleaseFindings, e: ApiError, rows: ReleaseAccount[]): ReleaseFindings {
  const about = aboutOf(e);
  const words = e.code === "environment_account_in_use" && rows.some(inUse) ? "This changed while the window was open, so nothing went live." : e.message;
  return { ...found, ...(about === "changed" ? {} : { accounts: [], variables: [] }), said: { words, about } };
}

/** Whether the environment runs the version's `app` as it is set there now. */
export const runsAsSet = ({ slot, why }: VersionAccount): boolean => slot !== null && why === null;

/** Whether the account that is set works, but can't run the version, and no release may take it from the other workflows that run on it. */
export const inUse = ({ slot, why, other_workflows }: VersionAccount): boolean => slot?.status === "active" && why !== null && other_workflows > 0;

/** Whether the dialog can't help with an app: nothing of yours serves it, and a sign-in wouldn't make one that does. */
export const setElsewhere = (row: ReleaseAccount): boolean => !runsAsSet(row) && !inUse(row) && row.choices.length === 0 && row.own_credentials;

function answerAs(answer: EnvironmentReadiness, rows: ReleaseAccount[]): ReleaseFindings {
  const elsewhere = new Set(answer.may_assign ? rows.filter(setElsewhere).map((row) => row.app) : []);
  return {
    environment: answer.environment.name,
    accounts: answer.accounts_missing.filter((gap) => elsewhere.has(gap.app)),
    variables: answer.variables_missing,
    said: null,
    codeSteps: answer.code_steps_with_variables,
  };
}

function rowOf(account: VersionAccount, picked: string | undefined, refusal: EnvironmentReadiness["refusal"]): ReleaseAccount {
  const mine = (id: string | null | undefined) => account.choices.find((choice) => choice.id === id);
  const refused = [...(refusal?.triggers ?? []), ...(refusal?.steps ?? [])].filter(({ app }) => app === account.app);
  return {
    ...account,
    picked: runsAsSet(account) ? null : (mine(picked) ?? mine(account.chosen) ?? null),
    unserved: refused.map(({ node_name }) => node_name),
    unfit: refused[0]?.reason ?? null,
  };
}

/** What a dialog that releases a version says and asks before the press: its button is held while the environment is asked about and while something is missing there, and never by a question that got no answer, since the service decides then. */
export function useReleaseCheck(
  workflowId: string,
  { environment, versionId, skip }: { environment: { id?: string; name: string }; versionId?: string; skip?: boolean },
): {
  checking: boolean;
  held: boolean;
  findings: ReleaseFindings;
  accounts: ReleaseAccounts;
  /** What the release sends along for the environment to run as. */
  toSet: AccountToSet[];
  /** Whether `e` refuses the release for what the environment lacks or was set to meanwhile; `findings` say it then, until the next answer, and a change until the next refusal. */
  refusedBy: (e: unknown) => boolean;
} {
  const { answer: last, error, overdue, check } = useReadiness(workflowId, { environmentId: environment.id, versionId, skip });
  const [refused, setRefused] = useState<{ error: ApiError; after: EnvironmentReadiness | null } | null>(null);
  const [picks, setPicks] = useState<Readonly<Record<string, string>>>({});
  const answer = last && versionId && last.version_id !== versionId ? null : last;
  const rows = answer ? answer.accounts.map((account) => rowOf(account, picks[account.app], answer.refusal)) : [];
  const found: ReleaseFindings = answer ? answerAs(answer, rows) : { ...NOTHING, environment: environment.name };
  const lacks = found.variables.length > 0 || rows.some((row) => !runsAsSet(row) && row.picked === null);
  const unanswered = skip || error !== null || overdue;
  const checking = !unanswered && answer === null;
  const pick = (app: string, connectionId: string) => setPicks((prev) => ({ ...prev, [app]: connectionId }));
  const changed = OUTDATED.has(refused?.error.code ?? "");
  return {
    checking,
    held: checking || (!unanswered && lacks),
    findings: refused && (changed || refused.after === last) ? withRefusal(found, refused.error, rows) : found,
    accounts: {
      rows,
      mayAssign: answer?.may_assign ?? false,
      shared: answer?.shared ?? false,
      pick,
      connected: (app, connectionId) => {
        pick(app, connectionId);
        void check();
      },
    },
    toSet: rows.flatMap(({ app, slot, picked }) =>
      picked ? [{ app, connection_id: picked.id, replaces: slot?.connection_id ?? null }] : [],
    ),
    refusedBy: (e) => {
      if (!(e instanceof ApiError) || !isEnvironmentRefusal(e)) return false;
      setRefused({ error: e, after: last });
      if (!skip) void check();
      return true;
    },
  };
}
