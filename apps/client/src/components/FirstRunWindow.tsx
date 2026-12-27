"use client";

import { useCallback, useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";
import type { NodeParamSchema } from "@/api/client";
import type { TemplateSentence, TemplateSetupNote } from "@/api/templates";
import ConnectAppButton from "@/components/ConnectAppButton";
import { FIELD_CLASS, FIELD_STYLE, SelectField, useListOptions } from "@/components/ListField";
import MakeSheet, { SheetMade } from "@/components/MakeSheet";
import NodeIcon from "@/components/NodeIcon";
import { catalogEntryFor } from "@/components/NodeCatalogPanel";
import { FieldNote, FieldSelect, StepField } from "@/components/StepField";
import { Sentence, stepIn, useStep, type StepNode } from "@/components/TemplateSentence";
import { Button } from "@/components/ui/button";
import { appDisplayName } from "@/lib/connections";
import { nextAsk, sameList, type Ask, type FirstRun } from "@/lib/firstRun";
import { fieldName, sentenced } from "@/lib/format";
import type { RunStart } from "@/lib/runStart";
import { usePlaceHeld } from "@/lib/usePlaceHeld";
import { isEmpty, isLiveList } from "@/lib/workflow-validation";
import { refusalFor, useStepAccounts, useUnconnectedApps } from "@/store/useStepAccounts";
import { makeSheet, sheetKey, useMadeSheets } from "@/store/useMadeSheets";
import { sampleScopeOf, useWorkflow } from "@/store/useWorkflow";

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

// What the service says in place of a reason, for a field that can be typed in.
const NO_REASON = "Type a value";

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
  const scope = useWorkflow(sampleScopeOf);
  const sheets = useMadeSheets();
  // One made for another account isn't this one's to choose.
  const madeFor = (nodeId: string) => sheets[sheetKey(scope, nodeId, field, connectionId)];
  const made = sharing.map(({ id }) => madeFor(id)).filter((sheet) => sheet?.is === "made");
  // One made a moment ago may not be in the app's own list yet.
  const listed = list.state === "ready" ? list.options : [];
  const options = [...made.filter(({ id }) => !listed.some((option) => option.value === id)).map(({ id, title }) => ({ label: title, value: id })), ...listed];
  const offered = isEmpty(value) ? options.map((option) => option.value) : [];
  const start = sharing.map((other) => other.parameters?.[field]).find((v) => !isEmpty(v) && offered.some((option) => option === v));
  useEffect(() => {
    if (start !== undefined) write(step, start);
  }, [start, step, write]);
  const pick = (picked: unknown) => {
    const { workflowJson } = useWorkflow.getState();
    // Those below that still hold what was picked here go along, so one sheet isn't read and another written.
    const below = isEmpty(value) ? [] : sharing.slice(sharing.findIndex((other) => other.id === step.id) + 1);
    for (const { id } of [step, ...below]) {
      const now = stepIn(workflowJson, id);
      if (now && now.parameters?.[field] === value) write(now, picked);
    }
  };
  const make = async () => {
    const id = blank.make && (await makeSheet(sheetKey(scope, step.id, field, connectionId), blank.make, connectionId));
    // By now the window may be closed, and another workflow open.
    if (id && sampleScopeOf(useWorkflow.getState()) === scope) pick(id);
  };
  // Its account was changed since, most likely.
  const elsewhere = !isEmpty(value) && (list.state === "ready" || list.state === "empty") && !options.some((option) => String(option.value) === String(value));
  const chosen = made.find(({ id }) => id === value);
  const isMade = chosen !== undefined;
  useEffect(() => {
    // The button that made it is gone, and the focus with it.
    if (isMade && document.activeElement === document.body) box.current?.querySelector("select")?.focus();
  }, [isMade]);
  const reason = list.state === "failed" && list.reason !== NO_REASON ? list.reason : null;
  const again = () => {
    if (asking) return;
    pressed.current = true;
    if (list.state === "failed") void reloadAccounts();
    reload();
  };

  return (
    <div ref={box}>
      {/* There while the list loads too: a button that came in above it would take a press meant for the list. */}
      {blank.make && (isEmpty(value) || elsewhere) && (
        <MakeSheet make={blank.make} sheet={madeFor(step.id)} sheetKey={sheetKey(scope, step.id, field, connectionId)} onMake={() => void make()} />
      )}
      <StepField name={label} required className="mt-2">
        {list.state === "loading" && options.length === 0 && (
          <FieldSelect disabled className={FIELD_CLASS} style={FIELD_STYLE}>
            <option>Loading…</option>
          </FieldSelect>
        )}
        {options.length > 0 && (
          <SelectField
            options={options}
            value={value}
            multiple={false}
            placeholder={list.state === "ready" ? list.placeholder : undefined}
            onChange={pick}
          />
        )}
        {options.length === 0 && (list.state === "empty" || list.state === "failed") && (
          <p role="status" className="text-[11px] leading-snug m-0 px-2 py-1.5 rounded-lg" style={{ ...FIELD_STYLE, color: "var(--orchestr-ink-muted)" }}>
            {list.state === "empty" ? (
              <>
                {`No ${label.toLowerCase()} found. `}
                <AddOne app={app} />
                {", then come back here. "}
              </>
            ) : (
              `Couldn't load the list. ${reason ? `${sentenced(reason)} ` : ""}`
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
        {chosen && blank.make ? (
          <SheetMade sheet={chosen} columns={blank.make.columns} />
        ) : (
          <FieldNote className="text-[11px] leading-snug m-0 mt-1" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {blank.note}
          </FieldNote>
        )}
        {elsewhere && (
          <FieldNote role="status" className="text-[11px] leading-snug m-0 mt-1" style={{ color: "var(--orchestr-warning)" }}>
            {`This account's list doesn't have this one. ${options.length > 0 ? "Pick another, unless you typed it yourself." : "Go on only if you typed it yourself."}`}
          </FieldNote>
        )}
      </StepField>
    </div>
  );
}

/** One of the template's blanks, once it is its turn; filled, it stays, so another can be picked. Nothing for one an earlier step fills, or that isn't picked from a list. */
function Blank({ blank, blanks, asked, onOpenStep }: { blank: TemplateSetupNote; blanks: TemplateSetupNote[]; asked: boolean; onOpenStep: (nodeId: string) => void }) {
  const step = useStep(blank.node_id);
  const nodeType = step?.node_type;
  const { steps } = useStepAccounts();
  const [spec, setSpec] = useState<NodeParamSchema>();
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

/** A button whose place takes no press for a moment once another stands there. */
function Held({ children }: { children: ReactNode }) {
  const at = useRef<HTMLDivElement>(null);
  usePlaceHeld(at);
  return <div ref={at}>{children}</div>;
}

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
        // A dialog opened from here stands elsewhere in the page, and keeps its own Escape.
        if (e.key !== "Escape" || !dialog.current?.contains(e.target as Node)) return;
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
          <Held key={toConnect}>
            <ConnectAppButton app={toConnect} appName={appDisplayName(toConnect)} variant="ai" size="sm" />
          </Held>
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
