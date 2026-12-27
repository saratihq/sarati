"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import * as api from "@/api/client";
import type { TemplateSentence } from "@/api/templates";
import ConnectAppButton from "@/components/ConnectAppButton";
import NodeIcon from "@/components/NodeIcon";
import { catalogEntryFor } from "@/components/NodeCatalogPanel";
import { Button } from "@/components/ui/button";
import { appDisplayName } from "@/lib/connections";
import { LIST_FIELD_KINDS } from "@/lib/constants";
import { placeIn, typedIn, unnamedPlace, type FirstRun } from "@/lib/firstRun";
import type { RunStart } from "@/lib/runStart";
import { usePlaceHeld } from "@/lib/usePlaceHeld";
import { useStepAccounts, useUnconnectedApps } from "@/store/useStepAccounts";
import { useWorkflow } from "@/store/useWorkflow";

interface StepNode {
  id: string;
  node_type?: string;
  parameters?: Record<string, unknown>;
}

function useStep(nodeId: string | undefined): StepNode | undefined {
  return useWorkflow((s) => (s.workflowJson?.nodes as StepNode[] | undefined)?.find((n) => n.id === nodeId));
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

/** A template's sentence, with where it writes in place of `{where}`: by name once that is known, in the template's words until then. */
function Sentence({ sentence, nodeId }: { sentence: TemplateSentence; nodeId?: string }) {
  const { says, where } = sentence;
  const step = useStep(where?.node_id ?? nodeId);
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
  return (
    <>
      {before}
      {name ? <strong className="font-semibold" style={{ color: "var(--orchestr-ink)" }}>{name}</strong> : unnamedPlace(value, where.unnamed)}
      {after}
    </>
  );
}

function Effect({ icon, children }: { icon?: string; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2.5 text-[12px] leading-[18px]" style={{ color: "var(--orchestr-ink)" }}>
      <span className="shrink-0 w-[18px] h-[18px] flex items-center justify-center">{icon && <NodeIcon nodeType={icon} size={15} />}</span>
      <span className="min-w-0 break-words">{children}</span>
    </li>
  );
}

function StepEffect({ line }: { line: FirstRun["does"][number] }) {
  const step = useStep(line.node_id);
  return (
    <Effect icon={step?.node_type}>
      <Sentence sentence={line} nodeId={line.node_id} />
    </Effect>
  );
}

/** How the run begins: as the template says it, unless it starts with something else than the template's example. */
function beginning({ begins }: FirstRun, startsWith: RunStart["is"] | undefined): TemplateSentence | undefined {
  if (startsWith === "sample") return { says: "Starts with the sample you gave the trigger." };
  return begins ?? (startsWith === "empty" ? { says: "Starts with an empty event." } : undefined);
}

const notConnected = (apps: string[]) =>
  `${new Intl.ListFormat("en").format(apps.map(appDisplayName))} ${apps.length === 1 ? "isn't" : "aren't"} connected yet.`;

const RULE = { borderTop: "1px solid var(--orchestr-line)" };

/** What the first real Run of a workflow from a template will do, before it does it; its button connects the apps still missing, one by one, before it runs. It takes the focus itself, so no key held down on Run starts it. */
export default function FirstRunWindow({
  firstRun,
  startsWith,
  blocked,
  onRun,
  onCancel,
}: {
  firstRun: FirstRun;
  startsWith: RunStart["is"] | undefined;
  blocked: boolean;
  onRun: () => void;
  onCancel: () => void;
}) {
  const title = useId();
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => dialog.current?.focus({ preventScroll: true }), []);
  usePlaceHeld(dialog);
  const { does, later, addedSteps } = firstRun;
  const begins = beginning(firstRun, startsWith);
  const { apps, pending } = useUnconnectedApps();
  const toConnect = apps[0];
  // The button that connected the last app goes, and the focus with it.
  useEffect(() => {
    if (document.activeElement === document.body) dialog.current?.focus({ preventScroll: true });
  }, [toConnect]);
  const last = apps.length > 0 ? notConnected(apps) : later;

  return (
    <div
      ref={dialog}
      role="dialog"
      aria-labelledby={title}
      tabIndex={-1}
      className="outline-none"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        onCancel();
      }}
    >
      <h3 id={title} className="text-[13px] font-semibold m-0" style={{ color: "var(--orchestr-ink)" }}>
        Run once, for real
      </h3>
      {begins && (
        <p className="text-[12px] leading-snug m-0 mt-1 break-words" style={{ color: "var(--orchestr-ink-muted)" }}>
          <Sentence sentence={begins} />
        </p>
      )}
      <ul className="list-none m-0 mt-3 py-3 px-0 flex flex-col gap-2" style={RULE}>
        {does.map((line) => (
          <StepEffect key={`${line.node_id}:${line.says}`} line={line} />
        ))}
        {addedSteps && <Effect>Also runs the steps you added</Effect>}
      </ul>
      {last && (
        <p className="text-[11px] leading-snug m-0 pt-3" style={{ ...RULE, color: "var(--orchestr-ink-subtle)" }}>
          {last}
        </p>
      )}
      <div className="flex justify-end gap-2 mt-3">
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        {toConnect ? (
          <ConnectAppButton app={toConnect} appName={appDisplayName(toConnect)} variant="ai" size="sm" />
        ) : (
          <Button variant="ai" size="sm" onClick={onRun} disabled={blocked || pending} focusableWhenDisabled={pending}>
            Run now
          </Button>
        )}
      </div>
    </div>
  );
}
