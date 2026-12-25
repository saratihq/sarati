"use client";

import { useEffect, useState } from "react";
import type { DiffResponse } from "@/api/client";
import type { EnvironmentSummary } from "@/api/environments";
import { listVariables, type Variable } from "@/api/variables";
import VariablesTable from "@/components/VariablesTable";
import { valueIn } from "@/lib/variableValue";

const TITLE = "Variables this branch starts to use";

/** What the feed knows of where a workflow lives: its workspace, that one's environments, and those it has a version live in. */
export interface WorkflowPlace {
  orgId: string | null;
  environments: EnvironmentSummary[] | null;
  liveIn: ReadonlySet<string>;
}

const itIsSet = (names: string[]) => (names.length === 1 ? "it is set" : "they are set");

/** Where the branch can't go live as things stand: production and wherever else the workflow is live, each with the variables it has no value for. */
function whatIsMissing(names: string[], variables: Variable[], { environments, liveIn }: WorkflowPlace): string[] {
  const unknown = names.filter((name) => !variables.some((variable) => variable.name === name));
  const lacking = (environments ?? [])
    .filter((env) => env.is_prod || liveIn.has(env.name))
    .map((env) => ({ env, unset: variables.filter((variable) => valueIn(variable, env) === null).map(({ name }) => name) }))
    .filter(({ unset }) => unset.length > 0);
  return [
    ...unknown.map((name) => `This workspace has no variable ${name}, so this can't go live until there is one.`),
    ...lacking.map(({ env, unset }) => `${env.name} has no value for ${unset.join(", ")}, so this can't go live there until ${itIsSet(unset)}.`),
  ];
}

/** The variables a branch's steps read and its target's don't, with the values their workspace has: the names alone where those can't be read. */
export default function BranchVariables({ added, place }: { added: NonNullable<DiffResponse["variables_added"]>; place: WorkflowPlace }) {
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
    window.addEventListener("focus", ask);
    return () => {
      asked = -1;
      window.removeEventListener("focus", ask);
    };
  }, [orgId]);

  const names = [...new Set(added.map(({ name }) => name))].sort();
  const variables = Array.isArray(held) && environments ? held.filter(({ name }) => names.includes(name)) : null;
  return (
    <div className="mt-3">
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
        whatIsMissing(names, variables, place).map((line) => (
          <p key={line} className="text-[11px] mt-1.5 mb-0 wrap-anywhere" style={{ color: "var(--orchestr-warning)" }}>
            {line}
          </p>
        ))}
    </div>
  );
}
