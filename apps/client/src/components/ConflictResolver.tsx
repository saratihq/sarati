"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "framer-motion";
import { AlertTriangle, Check, GitMerge, Pencil, Trash2, X } from "lucide-react";
import type { ConflictInfo, MergeResolution, MergeResultResponse, RefusedChoice, StepLeftAlone } from "@/api/client";
import { ApiError } from "@/api/client";
import { DialogActions } from "@/components/ui/dialog-actions";
import { hasValue, kindAt, readableJson, type ValueKind } from "@/lib/changedValue";
import { rememberOpener } from "@/lib/focusReturn";
import { stepNameProblem } from "@/lib/stepName";
import { fieldInWords, pathsSharingAName, typeInWords } from "@/lib/stepType";
import { useDialogKeys } from "@/lib/useDialogKeys";
import FieldPath from "./FieldPath";
import StepId from "./StepId";

// The in-app three-way merge conflict resolver, one decision per card. Endpoint-agnostic: the caller's
// `onResolve` re-POSTs its own merge endpoint, so nothing merges until "Complete merge" succeeds.

interface ConflictResolverProps {
  conflicts: ConflictInfo[];
  stepsLeftAlone?: StepLeftAlone[];
  sourceBranch: string;
  targetBranch: string;
  /** Re-POST the merge endpoint with the resolutions; resolves with the outcome. */
  onResolve: (resolutions: MergeResolution[]) => Promise<MergeResultResponse>;
  /** Called on a successful merge (parent toasts, closes, and refetches). */
  onMerged: (result: MergeResultResponse) => void;
  /** Cancel / escape — no merge happened. */
  onCancel: () => void;
}

interface Decision {
  /** Undefined until the user picks. */
  choice?: MergeResolution["choice"];
  /** JSON editor buffer for the "Edit" option. */
  customText: string;
  /** Per-card message: invalid JSON, or an illegal-choice 400 attributed to this node. */
  error: string | null;
}

function fieldLabel({ field_path: path, ancestor_value, source_value, target_value }: ConflictInfo): string {
  return path ? fieldInWords(path, ancestor_value, source_value, target_value) : "value";
}

/** The conflicts whose field has the same name as another field in conflict on the same step. */
function sharingTheirName(conflicts: ConflictInfo[]): Set<ConflictInfo> {
  const onStep = (id: string) => conflicts.flatMap((c) => (c.node_id === id && c.field_path ? [{ path: c.field_path, name: fieldLabel(c) }] : []));
  const shared = new Map([...new Set(conflicts.map((c) => c.node_id))].map((id) => [id, pathsSharingAName(onStep(id))]));
  return new Set(conflicts.filter((c) => c.field_path && shared.get(c.node_id)!.has(c.field_path)));
}

// Round-tripping through JSON is what keeps the custom value's type.
function serialize(val: unknown): string {
  return val === undefined ? "" : JSON.stringify(val, null, 2);
}

// null when the buffer holds a value its place can take; also decides whether the conflict counts as resolved.
function customError({ field_path }: ConflictInfo, text: string): string | null {
  try {
    const value: unknown = JSON.parse(text);
    return field_path === "name" ? stepNameProblem(value) : null;
  } catch {
    return 'Not valid JSON — wrap text in quotes, e.g. "hello".';
  }
}

/** The place in `conflicts` of the one a refusal is about, or -1 when it is about the whole merge. */
function refusedConflict(e: unknown, conflicts: ConflictInfo[]): number {
  const about = e instanceof ApiError ? (e.body as RefusedChoice | undefined)?.conflict : undefined;
  return about ? conflicts.findIndex((c) => c.node_id === about.node_id && c.field_path === about.field_path) : -1;
}

const NO_STEPS: StepLeftAlone[] = [];

/** For each deletion, the steps that accepting it leaves with nothing before them, given what is picked on the others. */
function namesLeftAlone(steps: StepLeftAlone[], conflicts: ConflictInfo[], decisions: Decision[]): Map<string, string[]> {
  // A step's own choice, not one on a field of it.
  const choiceOn = new Map(conflicts.flatMap((c, i) => (c.field_path === null ? [[c.node_id, decisions[i].choice]] : [])));
  const isDeleted = (id: string) => choiceOn.get(id) === "delete";
  const isOtherPicked = ({ node_id, side }: { node_id: string; side: string }) => {
    const choice = choiceOn.get(node_id);
    return choice !== undefined && choice !== side && choice !== "custom";
  };
  const names = new Map<string, string[]>();
  for (const step of steps) {
    if (isDeleted(step.node_id) || !step.unless_picked.every(isOtherPicked)) continue;
    const others = step.from.filter((id) => !isDeleted(id));
    if (others.length > 1) continue;
    const name = `"${step.node_name}"${step.name_shared ? ` (${step.node_id})` : ""}`;
    for (const id of others.length === 1 ? others : step.from) {
      const said = names.get(id);
      if (said) said.push(name);
      else names.set(id, [name]);
    }
  }
  return names;
}

function ValueBlock({
  val,
  tone,
  kind,
  absent = "not there",
}: {
  val: unknown;
  tone: "neutral" | "source" | "target";
  kind: ValueKind;
  /** How a side reads that has no such key inside the value. */
  absent?: string;
}) {
  const isAbsent = kind === "part" && val === undefined;
  const empty = !hasValue(val, kind) || val === "";
  const bg =
    tone === "source"
      ? "var(--orchestr-success-tint)"
      : tone === "target"
        ? "var(--orchestr-ai-tint)"
        : "var(--orchestr-accent-tint)";
  const text = empty ? "var(--orchestr-ink-subtle)" : "var(--orchestr-ink)";
  return (
    <pre
      className="mt-1.5 max-h-40 overflow-auto rounded-lg px-2.5 py-1.5 text-[11px] leading-relaxed font-mono whitespace-pre-wrap break-words m-0"
      style={{ background: bg, color: text }}
    >
      {isAbsent ? absent : val === "" ? "(empty)" : readableJson(val, kind)}
    </pre>
  );
}

// One selectable option row with radio semantics and the value shown inline.
function OptionRow({
  selected,
  onSelect,
  label,
  hint,
  children,
}: {
  selected: boolean;
  onSelect: () => void;
  label: string;
  hint?: string;
  children?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className="w-full text-left rounded-xl p-2.5 transition-colors cursor-pointer"
      style={{
        background: selected ? "var(--orchestr-accent-tint)" : "transparent",
        border: `1px solid ${selected ? "var(--orchestr-line-strong)" : "var(--orchestr-line)"}`,
      }}
    >
      <span className="flex items-center gap-2">
        <span
          aria-hidden
          className="flex items-center justify-center rounded-full shrink-0"
          style={{
            width: 15,
            height: 15,
            border: `1.5px solid ${selected ? "var(--orchestr-ink)" : "var(--orchestr-ink-subtle)"}`,
            background: selected ? "var(--orchestr-ink)" : "transparent",
          }}
        >
          {selected && <Check size={10} style={{ color: "var(--orchestr-surface)" }} strokeWidth={3} />}
        </span>
        <span className="text-[12px] font-semibold" style={{ color: "var(--orchestr-ink)" }}>
          {label}
        </span>
        {hint && (
          <span className="text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
            {hint}
          </span>
        )}
      </span>
      {children}
    </button>
  );
}

/** Why the merge refused a card's choice, brought into view when it appears. */
function WhyRefused({ reason }: { reason: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: "center" });
  }, []);
  return (
    <div ref={ref} role="alert" className="text-[11px] mt-2 flex items-center gap-1.5" style={{ color: "var(--orchestr-danger)" }}>
      <AlertTriangle size={12} className="shrink-0" /> <span className="min-w-0 break-words">{reason}</span>
    </div>
  );
}

function ConflictCard({
  conflict,
  index,
  sourceBranch,
  targetBranch,
  decision,
  leftAlone,
  nameShared,
  onChange,
}: {
  conflict: ConflictInfo;
  index: number;
  sourceBranch: string;
  targetBranch: string;
  decision: Decision;
  /** The steps a deletion would leave with nothing before them. */
  leftAlone: string[];
  /** Another conflict on this step is about a field of the same name. */
  nameShared: boolean;
  onChange: (next: Decision) => void;
}) {
  const set = (choice: MergeResolution["choice"]) => onChange({ ...decision, choice, error: null });
  const liveError = conflict.kind === "field" && decision.choice === "custom" ? customError(conflict, decision.customText) : null;
  const settled = Boolean(decision.choice) && !liveError;
  const spokenName = conflict.name_shared ? `${conflict.node_name} (${conflict.node_id})` : conflict.node_name;

  const cardStyle = {
    background: "var(--orchestr-surface-card)",
    border: "1px solid var(--orchestr-line)",
  } as const;

  const header = (
    <div className="flex items-start gap-2">
      <span
        className="text-[10px] font-semibold rounded-full shrink-0 flex items-center justify-center"
        style={{
          width: 18,
          height: 18,
          background: settled ? "var(--orchestr-success-tint)" : "var(--orchestr-warning-tint)",
          color: settled ? "var(--orchestr-success)" : "var(--orchestr-warning)",
        }}
      >
        {settled ? <Check size={11} strokeWidth={3} /> : index + 1}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-1.5 min-w-0">
          <span className="text-[13px] font-semibold truncate" style={{ color: "var(--orchestr-ink)" }}>
            {conflict.node_name}
          </span>
          {conflict.name_shared && <StepId id={conflict.node_id} />}
        </div>
        {conflict.kind === "field" ? (
          <div className="text-[11px]" style={{ color: "var(--orchestr-ink-muted)" }}>
            <span style={{ color: "var(--orchestr-ink)" }}>{fieldLabel(conflict)}</span>
            {conflict.field_path && (nameShared || conflict.field_path.includes(".")) && conflict.field_path !== fieldLabel(conflict) && (
              <FieldPath path={conflict.field_path} />
            )}
          </div>
        ) : (
          <div className="text-[11px]" style={{ color: "var(--orchestr-ink-muted)" }}>
            edited or connected on one branch, deleted on the other
          </div>
        )}
      </div>
    </div>
  );

  if (conflict.kind === "edit_delete") {
    // deleted_on tells us which side removed the node; the other side edited it.
    const editedOn = conflict.deleted_on === "source" ? targetBranch : sourceBranch;
    const deletedOn = conflict.deleted_on === "source" ? sourceBranch : targetBranch;
    return (
      <div className="rounded-xl p-3.5" style={cardStyle}>
        {header}
        <p className="text-[12px] mt-2.5 mb-3 leading-relaxed" style={{ color: "var(--orchestr-ink-muted)" }}>
          <span className="font-semibold" style={{ color: "var(--orchestr-ink)" }}>
            {conflict.node_name}
          </span>{" "}
          was edited or connected to something on{" "}
          <span style={{ color: "var(--orchestr-ink)" }}>{editedOn}</span> and deleted on{" "}
          <span style={{ color: "var(--orchestr-ink)" }}>{deletedOn}</span>. Keep the edited step, or accept the
          deletion?
        </p>
        <div role="radiogroup" aria-label={`Resolve ${spokenName}`} className="space-y-1.5">
          <OptionRow selected={decision.choice === "keep"} onSelect={() => set("keep")} label="Keep the edited step">
            <span className="flex items-center gap-1.5 mt-1.5 text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
              <Pencil size={11} className="shrink-0" /> The step stays, with its edits and connections.
            </span>
          </OptionRow>
          <OptionRow
            selected={decision.choice === "delete"}
            onSelect={() => set("delete")}
            label="Accept the deletion"
          >
            <span className="flex items-center gap-1.5 mt-1.5 text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
              <Trash2 size={11} className="shrink-0" />
              <span className="min-w-0 break-words">
                The step goes, with its connections.
                {leftAlone.length > 0 &&
                  ` ${new Intl.ListFormat("en").format(leftAlone)} then ${leftAlone.length === 1 ? "has nothing before it and runs" : "have nothing before them and run"} on every start.`}
              </span>
            </span>
          </OptionRow>
        </div>
        {decision.error && <WhyRefused reason={decision.error} />}
      </div>
    );
  }

  // field conflict
  const kind = kindAt(conflict.field_path);
  const absent = conflict.ancestor_value === undefined ? "not there" : "removed";
  const editing = decision.choice === "custom";
  return (
    <div className="rounded-xl p-3.5" style={cardStyle}>
      {header}
      <div className="mt-2.5 text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
        Originally
        <ValueBlock val={typeInWords(conflict.field_path, conflict.ancestor_value)} tone="neutral" kind={kind} />
      </div>
      <div role="radiogroup" aria-label={`Resolve ${spokenName} · ${fieldLabel(conflict)}${nameShared ? ` (${conflict.field_path})` : ""}`} className="space-y-1.5 mt-2.5">
        <OptionRow
          selected={decision.choice === "source"}
          onSelect={() => set("source")}
          label="Use theirs"
          hint={sourceBranch}
        >
          <ValueBlock val={typeInWords(conflict.field_path, conflict.source_value)} tone="source" kind={kind} absent={absent} />
        </OptionRow>
        <OptionRow
          selected={decision.choice === "target"}
          onSelect={() => set("target")}
          label="Use current"
          hint={targetBranch}
        >
          <ValueBlock val={typeInWords(conflict.field_path, conflict.target_value)} tone="target" kind={kind} absent={absent} />
        </OptionRow>
        <OptionRow selected={editing} onSelect={() => set("custom")} label="Edit" hint="write a custom value">
          {editing && (
            <div className="mt-2" onClick={(e) => e.stopPropagation()}>
              <textarea
                value={decision.customText}
                autoFocus
                spellCheck={false}
                onChange={(e) => onChange({ ...decision, customText: e.target.value, error: null })}
                rows={Math.min(8, Math.max(2, decision.customText.split("\n").length))}
                className="w-full rounded-lg px-2.5 py-2 text-[11px] font-mono leading-relaxed outline-none resize-y"
                style={{
                  background: "var(--orchestr-surface)",
                  border: `1px solid ${liveError ? "var(--orchestr-danger)" : "var(--orchestr-line-strong)"}`,
                  color: "var(--orchestr-ink)",
                }}
                aria-label="Custom value (JSON)"
                aria-invalid={Boolean(liveError)}
              />
              {liveError ? (
                <div className="text-[10px] mt-1 flex items-center gap-1" style={{ color: "var(--orchestr-danger)" }}>
                  <AlertTriangle size={11} className="shrink-0" /> {liveError}
                </div>
              ) : (
                <div className="text-[10px] mt-1" style={{ color: "var(--orchestr-ink-subtle)" }}>
                  JSON — strings in quotes, e.g. <span className="font-mono">&quot;hello&quot;</span> or{" "}
                  <span className="font-mono">{"{ \"key\": 1 }"}</span>
                </div>
              )}
            </div>
          )}
        </OptionRow>
      </div>
      {decision.error && <WhyRefused reason={decision.error} />}
    </div>
  );
}

export default function ConflictResolver({
  conflicts,
  stepsLeftAlone = NO_STEPS,
  sourceBranch,
  targetBranch,
  onResolve,
  onMerged,
  onCancel,
}: ConflictResolverProps) {
  const [decisions, setDecisions] = useState<Decision[]>(() =>
    // Each "Edit" buffer starts from a side's value rather than a blank box.
    conflicts.map((c) => ({
      choice: undefined,
      customText: serialize(c.source_value === undefined ? c.target_value : c.source_value),
      error: null,
    })),
  );
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const [focusOpener] = useState(rememberOpener);
  useEffect(() => {
    panelRef.current?.focus();
    return () => focusOpener();
  }, [focusOpener]);

  // Escape cancels (nothing merged) unless a merge is already in flight.
  useDialogKeys(panelRef, () => !submitting && onCancel());

  const setDecision = (i: number, next: Decision) =>
    setDecisions((prev) => prev.map((d, idx) => (idx === i ? next : d)));

  // A conflict is resolved once it has a choice, and for a custom value once nothing is wrong with it.
  const resolvedCount = useMemo(
    () =>
      decisions.filter((d, i) => {
        if (!d.choice) return false;
        if (conflicts[i].kind === "field" && d.choice === "custom") return !customError(conflicts[i], d.customText);
        return true;
      }).length,
    [decisions, conflicts],
  );
  const allResolved = resolvedCount === conflicts.length;
  const namesakes = useMemo(() => sharingTheirName(conflicts), [conflicts]);
  const leftAlone = useMemo(() => namesLeftAlone(stepsLeftAlone, conflicts, decisions), [stepsLeftAlone, conflicts, decisions]);

  const complete = async () => {
    setFormError(null);
    // One resolution per conflict; the guards below back up the `allResolved` gate on the button.
    const resolutions: MergeResolution[] = [];
    for (let i = 0; i < conflicts.length; i++) {
      const c = conflicts[i];
      const d = decisions[i];
      if (!d.choice) return;
      if (c.kind === "field" && d.choice === "custom") {
        if (customError(c, d.customText)) return;
        resolutions.push({ node_id: c.node_id, field_path: c.field_path, choice: "custom", value: JSON.parse(d.customText) });
      } else {
        resolutions.push({ node_id: c.node_id, field_path: c.field_path, choice: d.choice });
      }
    }

    setSubmitting(true);
    setDecisions((all) => all.map((d) => ({ ...d, error: null })));
    try {
      const result = await onResolve(resolutions);
      if (result.status === "merged") {
        onMerged(result);
      } else {
        setFormError("The merge still reports conflicts. Reopen the merge and try again.");
      }
    } catch (e) {
      const msg = e instanceof ApiError || e instanceof Error ? e.message : "Couldn't complete the merge.";
      const offending = refusedConflict(e, conflicts);
      if (offending >= 0) {
        setDecisions((all) => all.map((d, i) => (i === offending ? { ...d, error: msg } : d)));
      } else {
        setFormError(msg);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[300] flex items-center justify-center p-4"
      style={{ background: "rgba(0,0,0,0.6)", backdropFilter: "blur(4px)" }}
      onClick={() => !submitting && onCancel()}
    >
      <motion.div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="conflict-resolver-title"
        initial={{ opacity: 0, scale: 0.97 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.15 }}
        onClick={(e) => e.stopPropagation()}
        className="rounded-2xl w-full max-w-[600px] max-h-[86vh] flex flex-col outline-none"
        style={{
          background: "var(--orchestr-surface-raised)",
          border: "1px solid var(--orchestr-line-strong)",
          boxShadow: "0 16px 48px rgba(0,0,0,0.6)",
        }}
      >
        {/* Header */}
        <div className="flex items-start gap-3 p-5 pb-4" style={{ borderBottom: "1px solid var(--orchestr-line)" }}>
          <span
            className="flex items-center justify-center rounded-xl shrink-0"
            style={{ width: 34, height: 34, background: "var(--orchestr-warning-tint)" }}
          >
            <GitMerge size={17} style={{ color: "var(--orchestr-warning)" }} />
          </span>
          <div className="flex-1 min-w-0">
            <h2 id="conflict-resolver-title" className="text-[15px] font-semibold m-0" style={{ color: "var(--orchestr-ink)" }}>
              Resolve merge conflicts
            </h2>
            <p className="text-[12px] mt-0.5 m-0" style={{ color: "var(--orchestr-ink-muted)" }}>
              <span style={{ color: "var(--orchestr-ink)" }}>{sourceBranch}</span> →{" "}
              <span style={{ color: "var(--orchestr-ink)" }}>{targetBranch}</span> · {conflicts.length} change
              {conflicts.length === 1 ? " differs" : "s differ"} on both sides. Nothing has merged yet.
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            aria-label="Cancel merge"
            className="shrink-0 rounded-lg p-1 cursor-pointer bg-transparent border-none hover:bg-[var(--orchestr-accent-tint)] disabled:opacity-40"
            style={{ color: "var(--orchestr-ink-muted)" }}
          >
            <X size={16} />
          </button>
        </div>

        {/* Conflict cards */}
        <div className="overflow-y-auto px-5 py-4 space-y-2.5">
          {conflicts.map((c, i) => (
            <ConflictCard
              key={`${c.node_id}:${c.field_path ?? "deleted"}`}
              conflict={c}
              index={i}
              sourceBranch={sourceBranch}
              targetBranch={targetBranch}
              decision={decisions[i]}
              leftAlone={leftAlone.get(c.node_id) ?? []}
              nameShared={namesakes.has(c)}
              onChange={(next) => setDecision(i, next)}
            />
          ))}
        </div>

        {/* Footer */}
        <div className="p-4 px-5" style={{ borderTop: "1px solid var(--orchestr-line)" }}>
          {formError && (
            <div
              role="alert"
              className="text-[12px] mb-3 py-2 px-3 rounded-lg flex items-center gap-2"
              style={{ background: "var(--orchestr-danger-tint)", color: "var(--orchestr-danger)" }}
            >
              <AlertTriangle size={13} className="shrink-0" />
              <span>{formError}</span>
            </div>
          )}
          <div className="flex items-center gap-3">
            <span
              className="text-[12px]"
              style={{ color: allResolved ? "var(--orchestr-success)" : "var(--orchestr-ink-muted)" }}
            >
              {allResolved && <Check size={12} className="inline mr-1" strokeWidth={3} />}
              {resolvedCount} of {conflicts.length} resolved
            </span>
            <DialogActions
              className="ml-auto"
              confirmLabel={submitting ? "Merging…" : "Complete merge"}
              confirmIcon={<GitMerge size={13} />}
              confirmDisabled={!allResolved}
              confirmTitle={allResolved ? undefined : "Choose how to resolve every conflict first"}
              onConfirm={() => void complete()}
              onCancel={onCancel}
              busy={submitting}
            />
          </div>
        </div>
      </motion.div>
    </div>
  );
}
