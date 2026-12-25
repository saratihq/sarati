"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Braces, Plus } from "lucide-react";
import { listVariables, type Variable } from "@/api/variables";
import { SaratiLoader } from "@/components/SaratiLogo";
import { Button } from "@/components/ui/button";
import { RetryRegion } from "@/components/ui/retry-region";
import { useLandOn } from "@/lib/useLandOn";
import { toast } from "@/lib/toast";
import type { ValuePlace } from "@/lib/variableValue";
import { activeOrgOf, useOrgs } from "@/store/useOrgs";
import VariableDialog from "./VariableDialog";
import VariablesTable, { editButtonId } from "./VariablesTable";

const byName = (a: Variable, b: Variable) => (a.name < b.name ? -1 : 1);

/** The workspace's variables: one name, a value of its own in each environment and under Default. */
export default function VariablesSettings({
  environments,
  canManage,
  lands,
  onStale,
}: {
  environments: ValuePlace[];
  canManage: boolean;
  /** Scrolls here when the address names it. */
  lands: boolean;
  /** An environment a value was to be changed in is gone. */
  onStale: () => void;
}) {
  const org = useOrgs(activeOrgOf);
  const [variables, setVariables] = useState<Variable[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Variable | "new" | null>(null);
  const newButton = useRef<HTMLButtonElement>(null);
  useLandOn("variables", lands && (variables !== null || loadError !== null));

  const load = useCallback(
    () =>
      listVariables()
        .then((all) => {
          setVariables(all);
          setLoadError(null);
        })
        .catch((e: unknown) => setLoadError(e instanceof Error ? e.message : "Couldn't load the variables")),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const edited = editing === "new" ? null : editing;
  const settle = (done: string, change: (all: Variable[]) => Variable[]) => {
    setVariables((all) => change(all ?? []).sort(byName));
    setEditing(null);
    toast.success(done);
  };

  return (
    <section id="variables" aria-label="Variables" className="mb-10 scroll-mt-7">
      <h2 className="text-xs text-[var(--orchestr-ink-muted)] font-semibold uppercase tracking-wider mb-1.5 flex items-center gap-1.5">
        <Braces size={13} /> Variables
      </h2>
      <p className="text-[11px] m-0 mb-4" style={{ color: "var(--orchestr-ink-subtle)" }}>
        One name, a different value in each environment, like the Slack channel. Write{" "}
        <code className="font-mono" style={{ color: "var(--orchestr-ink-muted)" }}>
          {"{{$vars.channel}}"}
        </code>{" "}
        in a step.
      </p>
      <RetryRegion error={loadError} onRetry={load}>
        {variables === null ? (
          <div className="flex items-center justify-center py-8">
            <SaratiLoader size={28} />
          </div>
        ) : (
          <>
            {variables.length > 0 ? (
              <VariablesTable
                label="Variables"
                environments={environments}
                variables={variables}
                onEdit={canManage ? setEditing : undefined}
              />
            ) : (
              <p
                className="m-0 rounded-xl py-3 px-4 text-[12px]"
                style={{ background: "var(--orchestr-surface-card)", border: "1px solid var(--orchestr-line)", color: "var(--orchestr-ink-muted)" }}
              >
                {canManage ? "No variables yet." : "No variables yet. An owner or admin adds them."}
              </p>
            )}
            {canManage && (
              <Button ref={newButton} variant="ghost" size="sm" className="mt-3" onClick={() => setEditing("new")}>
                <Plus size={12} /> New variable
              </Button>
            )}
          </>
        )}
      </RetryRegion>
      {editing && (
        <VariableDialog
          variable={edited}
          environments={environments}
          workspace={org?.is_personal ? null : (org?.name ?? "this workspace")}
          onClose={() => setEditing(null)}
          onSaved={(saved) =>
            settle(edited ? `Saved ${saved.name}` : `Added ${saved.name}`, (all) => [...all.filter((v) => v.name !== saved.name), saved])
          }
          onDeleted={(name) => settle(`Deleted ${name}`, (all) => all.filter((v) => v.name !== name))}
          onStale={() => {
            void load();
            onStale();
          }}
          returnFocusTo={() => (edited && document.getElementById(editButtonId(edited.name))) || newButton.current}
        />
      )}
    </section>
  );
}
