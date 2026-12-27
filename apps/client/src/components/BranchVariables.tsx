"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { DiffResponse } from "@/api/client";
import type { EnvironmentSummary } from "@/api/environments";
import { listVariables, type Variable } from "@/api/variables";
import VariablesTable from "@/components/VariablesTable";
import { codeStepsUnchecked } from "@/lib/codeSteps";
import { onComeBack } from "@/lib/onComeBack";
import { VARIABLES_PAGE } from "@/lib/settingsRoutes";
import { valueIn } from "@/lib/variableValue";

const TITLE = "Variables this branch starts to use";

/** What the feed knows of where a workflow lives: its workspace, that one's environments, and those it has a version live in. */
export interface WorkflowPlace {
  orgId: string | null;
  environments: EnvironmentSummary[] | null;
  liveIn: ReadonlySet<string>;
}

const itIsSet = (names: string[]) => (names.length === 1 ? "it is set" : "they are set");

const inWords = (names: string[]) => new Intl.ListFormat("en").format(names);

/** Where the branch can't go live as things stand: production and wherever else the workflow is live, each with the variables it has no value for, and what to do about it. */
function whatIsMissing(names: string[], variables: Variable[], { environments, liveIn }: WorkflowPlace): { why: string; todo: string }[] {
  const unknown = names.filter((name) => !variables.some((variable) => variable.name === name));
  const lacking = (environments ?? [])
    .filter((env) => env.is_prod || liveIn.has(env.name))
    .map((env) => ({ env, unset: variables.filter((variable) => valueIn(variable, env) === null).map(({ name }) => name) }))
    .filter(({ unset }) => unset.length > 0);
  return [
    ...unknown.map((name) => ({
      why: `This workspace has no variable ${name}, so this can't go live until there is one.`,
      todo: "Add it in Variables",
    })),
    ...lacking.map(({ env, unset }) => ({
      why: `${env.name} has no value for ${inWords(unset)}, so this can't go live there until ${itIsSet(unset)}.`,
      todo: unset.length === 1 ? "Set it in Variables" : "Set them in Variables",
    })),
  ];
}

/** The variables a branch starts to read, with the values their workspace has: the names alone where those can't be read. */
function StartsToUse({ added, place }: { added: NonNullable<DiffResponse["variables_added"]>; place: WorkflowPlace }) {
  const { orgId, environments } = place;
  const [held, setHeld] = useState<Variable[] | "failed" | null>(null);

  // Set on another page, so coming back asks again.
  useEffect(() => {
    if (!orgId) return;
    let asked = 0;
    const ask = () => {
      const mine = ++asked;
      listVariables(orgId)
        .then((all) => {
          if (mine === asked) setHeld(all);
        })
        .catch(() => {
          if (mine === asked) setHeld((last) => last ?? "failed");
        });
    };
    ask();
    const stop = onComeBack(ask);
    return () => {
      asked = -1;
      stop();
    };
  }, [orgId]);

  const names = [...new Set(added.map(({ name }) => name))].sort();
  const variables = Array.isArray(held) && environments ? held.filter(({ name }) => names.includes(name)) : null;
  return (
    <>
      <h4 className="text-[11px] font-semibold m-0 mb-1.5" style={{ color: "var(--orchestr-ink-muted)" }}>
        {TITLE}
      </h4>
      {variables && variables.length > 0 ? (
        <VariablesTable label={TITLE} environments={environments!} variables={variables} />
      ) : (
        <p className="m-0 font-mono text-[12px] wrap-anywhere" style={{ color: "var(--orchestr-ink)" }}>
          {names.join(", ")}
        </p>
      )}
      {held === "failed" && (
        <p className="text-[11px] mt-1.5 mb-0" style={{ color: "var(--orchestr-ink-subtle)" }}>
          Couldn&apos;t load their values.
        </p>
      )}
      {variables &&
        whatIsMissing(names, variables, place).map(({ why, todo }) => (
          <p key={why} className="text-[11px] mt-1.5 mb-0 wrap-anywhere" style={{ color: "var(--orchestr-warning)" }}>
            {why}{" "}
            <Link
              href={VARIABLES_PAGE}
              target="_blank"
              className="font-medium underline underline-offset-2 whitespace-nowrap"
              style={{ color: "inherit" }}
            >
              {todo}
            </Link>
          </p>
        ))}
    </>
  );
}

/** What a review says of variables under its changes: the ones the branch starts to use, and its Code steps that read some nobody can name. */
export default function BranchVariables({ diff, place }: { diff: Pick<DiffResponse, "variables_added" | "code_steps_with_variables">; place: WorkflowPlace }) {
  const { variables_added: added = [], code_steps_with_variables: codeSteps = [] } = diff;
  const unchecked = codeStepsUnchecked(codeSteps);
  if (added.length === 0 && !unchecked) return null;
  return (
    <div className="mt-3">
      {added.length > 0 && <StartsToUse added={added} place={place} />}
      {unchecked && (
        <p className="text-[11px] mt-1.5 mb-0 wrap-anywhere" style={{ color: "var(--orchestr-warning)" }}>
          {unchecked}
        </p>
      )}
    </div>
  );
}
