"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getEnvironmentReadiness, listEnvironments, type EnvironmentReadiness } from "@/api/environments";

/** How long an answer may take before nobody waits for it any more. */
export const READINESS_WAIT_MS = 5_000;

export interface Readiness {
  /** The last answer that came back; a later check that fails keeps it. */
  answer: EnvironmentReadiness | null;
  /** Why the last check gave no answer. */
  error: string | null;
  /** The last check has taken {@link READINESS_WAIT_MS}; its answer still counts when it comes. */
  overdue: boolean;
}

const NOT_ASKED: Readiness = { answer: null, error: null, overdue: false };

async function productionId(): Promise<string> {
  const { environments } = await listEnvironments();
  const production = environments.find((env) => env.is_prod);
  if (!production) throw new Error("This workspace has no production environment.");
  return production.id;
}

/** Whether an environment has what a version needs to go live there: production unless `environmentId` names another, the version Publish would release unless `versionId` does. Asked again when `head` moves and whenever this tab gets focus back, as accounts and variables are set on another page. */
export function useReadiness(
  workflowId: string,
  { environmentId, versionId, head, skip = false }: { environmentId?: string; versionId?: string; head?: string | null; skip?: boolean } = {},
): Readiness & { check: () => Promise<void> } {
  const [readiness, setReadiness] = useState(NOT_ASKED);
  const asked = useRef(0);

  const check = useCallback(async () => {
    const ask = ++asked.current;
    const tell = (next: Partial<Readiness>) => {
      if (ask === asked.current) setReadiness((prev) => ({ ...prev, ...next }));
    };
    const late = setTimeout(() => tell({ overdue: true }), READINESS_WAIT_MS);
    try {
      const answer = await getEnvironmentReadiness(workflowId, environmentId ?? (await productionId()), versionId);
      tell({ answer, error: null, overdue: false });
    } catch (e) {
      tell({ error: e instanceof Error ? e.message : "Couldn't check the environment." });
    } finally {
      clearTimeout(late);
    }
  }, [workflowId, environmentId, versionId]);

  useEffect(() => {
    if (skip) return;
    void check();
    const recheck = () => void check();
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, [check, head, skip]);

  return { ...readiness, check };
}
