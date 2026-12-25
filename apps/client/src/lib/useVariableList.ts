"use client";

import { useCallback, useEffect, useState } from "react";
import { listVariables, type Variable } from "@/api/variables";

const byName = (a: Variable, b: Variable) => (a.name < b.name ? -1 : 1);

/** The active workspace's variables, by name. */
export interface VariableList {
  /** Null until they have loaded. */
  variables: Variable[] | null;
  error: string | null;
  load: () => Promise<void>;
  change: (to: (all: Variable[]) => Variable[]) => void;
}

export function useVariableList(): VariableList {
  const [variables, setVariables] = useState<Variable[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    () =>
      listVariables()
        .then((all) => {
          setVariables(all);
          setError(null);
        })
        .catch((e: unknown) => setError(e instanceof Error ? e.message : "Couldn't load the variables")),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);
  const change = useCallback((to: (all: Variable[]) => Variable[]) => setVariables((all) => to(all ?? []).sort(byName)), []);
  return { variables, error, load, change };
}
