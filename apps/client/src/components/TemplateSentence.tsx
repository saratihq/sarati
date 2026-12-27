"use client";

import { useEffect, useState } from "react";
import * as api from "@/api/client";
import type { TemplateSentence } from "@/api/templates";
import { catalogEntryFor } from "@/components/NodeCatalogPanel";
import { LIST_FIELD_KINDS } from "@/lib/constants";
import { placeIn, typedIn, unnamedPlace } from "@/lib/firstRun";
import { sheetPage } from "@/lib/sheetPage";
import { useStepAccounts } from "@/store/useStepAccounts";
import { useWorkflow } from "@/store/useWorkflow";

export interface StepNode {
  id: string;
  name?: string;
  node_type?: string;
  parameters?: Record<string, unknown>;
}

/** The step of that id in `doc`. */
export const stepIn = (doc: Record<string, unknown> | null, nodeId: string | undefined): StepNode | undefined =>
  (doc?.nodes as StepNode[] | undefined)?.find((n) => n.id === nodeId);

/** The step of that id on the canvas. */
export function useStep(nodeId: string | undefined): StepNode | undefined {
  return useWorkflow((s) => stepIn(s.workflowJson, nodeId));
}

/** What `value` in a step's field is called: by the list that field offers its account, else as it was typed. */
async function nameIn(nodeType: string, field: string, value: unknown, connectionId: string | null): Promise<string | null> {
  const typed = typedIn(value);
  if (typed === null) return null;
  const kind = (await catalogEntryFor(nodeType))?.parameters?.[field]?.type ?? "";
  if (!LIST_FIELD_KINDS.has(kind.toUpperCase())) return placeIn(typed);
  const { options } = await api.loadNodeTypeOptions(nodeType, { prop: field, ...(connectionId ? { connection_id: connectionId } : {}) });
  return options.find((option) => option.value === value)?.label ?? null;
}

/** A template's sentence, with where it writes in place of `{where}`: by name once that is known, in the template's words until then. `ran` is what a run ran, for one that tells of that rather than of the canvas; a Google Sheet it wrote to is then a link to it. */
export function Sentence({ sentence, nodeId, ran }: { sentence: TemplateSentence; nodeId?: string; ran?: Record<string, unknown> }) {
  const { says, where } = sentence;
  const at = where?.node_id ?? nodeId;
  const onCanvas = useStep(at);
  const step = ran ? stepIn(ran, at) : onCanvas;
  const { steps } = useStepAccounts(where !== undefined);
  const connectionId = step ? (steps[step.id]?.connection_id ?? null) : null;
  const nodeType = step?.node_type;
  const value = where ? step?.parameters?.[where.field] : undefined;
  const field = where?.field;
  const [found, setFound] = useState<{ value: unknown; name: string | null }>();
  useEffect(() => {
    if (!nodeType || !field) return;
    let left = false;
    nameIn(nodeType, field, value, connectionId)
      .catch(() => null)
      .then((name) => {
        if (!left) setFound({ value, name });
      });
    return () => {
      left = true;
    };
  }, [nodeType, field, value, connectionId]);

  if (!where) return says;
  const name = found?.value === value ? found?.name : null;
  const [before, after] = says.split("{where}");
  const place = name ? <strong className="font-semibold" style={{ color: "var(--orchestr-ink)" }}>{name}</strong> : unnamedPlace(value, where.unnamed);
  const page = ran && nodeType?.startsWith("sheets.") && field === "spreadsheetId" ? sheetPage(value) : null;
  return (
    <>
      {before}
      {page ? (
        <a href={page} target="_blank" rel="noreferrer noopener" className="underline underline-offset-2" style={{ color: "var(--orchestr-ink)" }}>
          {place}
        </a>
      ) : (
        place
      )}
      {after}
    </>
  );
}
