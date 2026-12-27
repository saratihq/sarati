"use client";

import { useCallback, useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import * as api from "@/api/client";
import type { TemplateSentence, TemplateSetupNote } from "@/api/templates";
import ConnectAppButton from "@/components/ConnectAppButton";
import { FIELD_CLASS, FIELD_STYLE, SelectField, useListOptions } from "@/components/ListField";
import NodeIcon from "@/components/NodeIcon";
import { catalogEntryFor } from "@/components/NodeCatalogPanel";
import { FieldNote, FieldSelect, StepField } from "@/components/StepField";
import { Button } from "@/components/ui/button";
import { appDisplayName } from "@/lib/connections";
import { LIST_FIELD_KINDS } from "@/lib/constants";
import { nextAsk, placeIn, sameList, typedIn, unnamedPlace, type Ask, type FirstRun } from "@/lib/firstRun";
import { fieldName } from "@/lib/format";
import type { RunStart } from "@/lib/runStart";
import { usePlaceHeld } from "@/lib/usePlaceHeld";
import { isEmpty, isLiveList } from "@/lib/workflow-validation";
import { refusalFor, useStepAccounts, useUnconnectedApps } from "@/store/useStepAccounts";
import { useWorkflow } from "@/store/useWorkflow";

interface StepNode {
  id: string;
  name?: string;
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

/** Calls `back` whenever the person returns to this tab or this browser window. */
function useOnReturn(back: () => void): void {
  useEffect(() => {
    const seen = () => {
      if (document.visibilityState === "visible") back();
    };
    window.addEventListener("focus", seen);
    document.addEventListener("visibilitychange", seen);
    return () => {
      window.removeEventListener("focus", seen);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [back]);
}

const IN_TEXT = { className: "underline underline-offset-2", style: { color: "var(--orchestr-ink)" } };

function TextButton(props: ComponentProps<"button">) {
  return <button type="button" {...IN_TEXT} className={`bg-transparent border-none p-0 cursor-pointer ${IN_TEXT.className}`} {...props} />;
}

/** Where an app keeps what its lists are made of. */
const PAGES = new Map([["sheets", "https://docs.google.com/spreadsheets/"]]);

/** "Add one in Sheets", which opens the app where we know its address. */
function AddOne({ app }: { app: string }) {
  const page = PAGES.get(app);
  const words = `Add one in ${appDisplayName(app)}`;
  if (!page) return words;
  return (
    <a {...IN_TEXT} href={page} target="_blank" rel="noreferrer noopener">
      {words}
    </a>
  );
}

/** The list one of the template's blanks is picked from, written into its step as its own settings would, with what the template says to put there. A list a step above it also has starts with what was picked there. */
function BlankList({ step, blank, blanks, label, app, connectionId, onOpenStep }: { step: StepNode; blank: TemplateSetupNote; blanks: TemplateSetupNote[]; label: string; app: string; connectionId: string | undefined; onOpenStep: (nodeId: string) => void }) {
  const updateIrNode = useWorkflow((s) => s.updateIrNode);
  const { steps, reload: reloadAccounts } = useStepAccounts();
  const nodes = useWorkflow((s) => s.workflowJson?.nodes as StepNode[]);
  const list = useListOptions(step.node_type ?? "", blank.field, connectionId);
  const { asking, reload } = list;
  const box = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  // What it is picked from is often made only now, in the app's own tab.
  useOnReturn(useCallback(() => !asking && reload(), [asking, reload]));
  useEffect(() => {
    // The button that asked again is gone, and the focus with it.
    if (list.state === "ready" && pressed.current) box.current?.querySelector("select")?.focus();
    pressed.current = false;
  }, [list.state]);
  const { field } = blank;
  const value = step.parameters?.[field];
  const write = useCallback(
    ({ id, parameters }: StepNode, picked: unknown) => updateIrNode(id, { parameters: { ...parameters, [field]: picked } }),
    [updateIrNode, field],
  );
  const sharing = sameList(blank, nodes, steps, blanks);
  const offered = list.state === "ready" && isEmpty(value) ? list.options.map((option) => option.value) : [];
  const start = sharing.map((other) => other.parameters?.[field]).find((v) => !isEmpty(v) && offered.some((option) => option === v));
  useEffect(() => {
    if (start !== undefined) write(step, start);
  }, [start, step, write]);
  const pick = (picked: unknown) => {
    // Those below that still hold what was picked here go along, so one sheet isn't read and another written.
    const below = sharing.slice(sharing.findIndex((other) => other.id === step.id) + 1);
    for (const each of [step, ...below.filter((other) => !isEmpty(value) && other.parameters?.[field] === value)]) write(each, picked);
  };
  const again = () => {
    if (asking) return;
    pressed.current = true;
    if (list.state === "failed") void reloadAccounts();
    reload();
  };

  return (
    <div ref={box}>
      <StepField name={label} required className="mt-2">
        {list.state === "loading" && (
          <FieldSelect disabled className={FIELD_CLASS} style={FIELD_STYLE}>
            <option>Loading…</option>
          </FieldSelect>
        )}
        {list.state === "ready" && (
          <SelectField
            options={list.options}
            value={value}
            multiple={false}
            placeholder={list.placeholder}
            onChange={pick}
          />
        )}
        {(list.state === "empty" || list.state === "failed") && (
          <p role="status" className="text-[11px] leading-snug m-0 px-2 py-1.5 rounded-lg" style={{ ...FIELD_STYLE, color: "var(--orchestr-ink-muted)" }}>
            {list.state === "empty" ? (
              <>
                {`No ${label.toLowerCase()} found. `}
                <AddOne app={app} />
                {", then come back here. "}
              </>
            ) : (
              "Couldn't load the list. "
            )}
            <TextButton onClick={again} aria-disabled={asking || undefined}>
              {list.state === "empty" ? "Look again" : "Try again"}
            </TextButton>
            {list.state === "failed" && (
              <>
                {" or "}
                <TextButton onClick={() => onOpenStep(step.id)}>open the step</TextButton>
              </>
            )}
          </p>
        )}
        <FieldNote className="text-[11px] leading-snug m-0 mt-1" style={{ color: "var(--orchestr-ink-subtle)" }}>
          {blank.note}
        </FieldNote>
      </StepField>
    </div>
  );
}

/** One of the template's blanks, once it is its turn; filled, it stays, so another can be picked. Nothing for one an earlier step fills, or that isn't picked from a list. */
function Blank({ blank, blanks, asked, onOpenStep }: { blank: TemplateSetupNote; blanks: TemplateSetupNote[]; asked: boolean; onOpenStep: (nodeId: string) => void }) {
  const step = useStep(blank.node_id);
  const nodeType = step?.node_type;
  const { steps } = useStepAccounts();
  const [spec, setSpec] = useState<api.NodeParamSchema>();
  useEffect(() => {
    if (!nodeType) return;
    let left = false;
    void catalogEntryFor(nodeType).then((entry) => {
      if (!left) setSpec(entry?.parameters?.[blank.field]);
    });
    return () => {
      left = true;
    };
  }, [nodeType, blank.field]);
  if (!step || !isLiveList(spec)) return null;
  const value = step.parameters?.[blank.field];
  const account = steps[step.id];
  const picked = !isEmpty(value) && !String(value).includes("{{") && !!account?.connection_id;
  if (!asked && !picked) return null;
  return (
    <BlankList
      step={step}
      blank={blank}
      blanks={blanks}
      label={fieldName(blank.field, spec)}
      app={account?.app ?? nodeType!.split(".")[0]!}
      connectionId={account?.connection_id ?? undefined}
      onOpenStep={onOpenStep}
    />
  );
}

function Effect({ icon, children, blanks }: { icon?: string; children: ReactNode; blanks?: ReactNode }) {
  return (
    <li className="flex items-start gap-2.5 text-[12px] leading-[18px]" style={{ color: "var(--orchestr-ink)" }}>
      <span className="shrink-0 w-[18px] h-[18px] flex items-center justify-center">{icon && <NodeIcon nodeType={icon} size={15} />}</span>
      <div className="min-w-0 flex-1 break-words">
        {children}
        {blanks}
      </div>
    </li>
  );
}

/** One line of the list: what the template says of a step, or its name where it says nothing, over the blanks it has. */
function StepEffect({ nodeId, line, blanks }: { nodeId: string; line?: FirstRun["does"][number]; blanks: ReactNode }) {
  const step = useStep(nodeId);
  return (
    <Effect icon={step?.node_type} blanks={blanks}>
      {line ? <Sentence sentence={line} nodeId={nodeId} /> : step?.name || nodeId}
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

/** What stands above the buttons while something is asked for. */
function said(ask: Ask, unconnected: string[], nameOf: (nodeId: string) => string): string | null {
  if (ask.is === "connect") return notConnected(unconnected);
  return ask.is === "account" ? refusalFor(ask.step, nameOf(ask.step.node_id)) : null;
}

/** What the first real Run of a workflow from a template will do, before it does it. What that still needs it asks for one thing at a time, in the order of the steps: an app to connect, or a blank of the template to fill. Only "Run now" runs. It takes the focus itself, so no key held down on Run starts it. */
export default function FirstRunWindow({
  firstRun,
  startsWith,
  blocked,
  onRun,
  onCancel,
  onOpenStep,
}: {
  firstRun: FirstRun;
  startsWith: RunStart["is"] | undefined;
  blocked: boolean;
  onRun: () => void;
  onCancel: () => void;
  onOpenStep: (nodeId: string) => void;
}) {
  const title = useId();
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => dialog.current?.focus({ preventScroll: true }), []);
  usePlaceHeld(dialog);
  const { does, later, blanks, addedSteps } = firstRun;
  const begins = beginning(firstRun, startsWith);
  const { apps, pending } = useUnconnectedApps();
  const { steps } = useStepAccounts();
  const doc = useWorkflow((s) => s.workflowJson);
  const ask = pending ? null : nextAsk(doc, steps, blanks);
  const toConnect = ask?.is === "connect" ? ask.app : undefined;
  // The button that connected an app goes, and the focus with it.
  useEffect(() => {
    if (document.activeElement === document.body) dialog.current?.focus({ preventScroll: true });
  }, [toConnect]);
  const nameOf = (nodeId: string) => (doc?.nodes as StepNode[]).find((n) => n.id === nodeId)?.name || nodeId;
  const last = ask ? said(ask, apps, nameOf) : later;
  const blanksOf = (nodeId: string) =>
    blanks
      .filter((blank) => blank.node_id === nodeId)
      .map((blank) => <Blank key={blank.field} blank={blank} blanks={blanks} asked={ask?.is === "blank" && ask.blank === blank} onOpenStep={onOpenStep} />);
  // Steps the template leaves a blank in and says nothing else of.
  const unsaid = [...new Set(blanks.map((blank) => blank.node_id))].filter((id) => !does.some((line) => line.node_id === id));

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
        {unsaid.map((id) => (
          <StepEffect key={id} nodeId={id} blanks={blanksOf(id)} />
        ))}
        {does.map((line, i) => (
          <StepEffect
            key={`${line.node_id}:${line.says}`}
            nodeId={line.node_id}
            line={line}
            blanks={does.findIndex((other) => other.node_id === line.node_id) === i && blanksOf(line.node_id)}
          />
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
        ) : ask?.is === "account" ? (
          <Button variant="ai" size="sm" onClick={() => onOpenStep(ask.step.node_id)}>
            Open the step
          </Button>
        ) : (
          <Button variant="ai" size="sm" onClick={onRun} disabled={blocked || pending || ask !== null} focusableWhenDisabled={pending}>
            Run now
          </Button>
        )}
      </div>
    </div>
  );
}
