"use client";

import { useEffect, useState, type ReactNode } from "react";
import * as api from "@/api/client";
import type { DiffEntry, DiffResponse } from "@/api/client";
import { hasValue, kindAt } from "@/lib/changedValue";
import { scheduleChangeInWords } from "@/lib/schedule";
import { fieldInWords, pathsSharingAName, typeInWords } from "@/lib/stepType";
import ChangedValue from "./ChangedValue";
import FieldPath from "./FieldPath";
import { SaratiLoader } from "./SaratiLogo";
import StepId from "./StepId";

interface DiffViewProps {
  workflowId: string;
  fromVersion: number;
  toVersion: number;
  /** Identifies the from side outright; wins over fromVersion/fromBranch (invariant #1). */
  fromVersionId?: string | null;
  /** Identifies the to side outright; wins over toVersion/toBranch (invariant #1). */
  toVersionId?: string | null;
  /** Cross-branch compare: resolve fromVersion on this branch (api.getVersionDiff opts.fromBranch). */
  fromBranch?: string;
  /** Cross-branch compare: resolve toVersion on this branch (api.getVersionDiff opts.toBranch). */
  toBranch?: string;
  /** What else to say of the change, under it. */
  below?: (diff: DiffResponse) => ReactNode;
}

const CHANGED = { label: "changed", bg: "var(--orchestr-warning-tint)", text: "var(--orchestr-warning)" };
const OPERATIONS: Record<string, { label: string; bg: string; text: string }> = {
  add_node: { label: "added", bg: "var(--orchestr-success-tint)", text: "var(--orchestr-success)" },
  remove_node: { label: "removed", bg: "var(--orchestr-danger-tint)", text: "var(--orchestr-danger)" },
  rename_node: { label: "renamed", bg: "var(--orchestr-accent-tint)", text: "var(--orchestr-ink)" },
  add_edge: { label: "connection added", bg: "var(--orchestr-success-tint)", text: "var(--orchestr-success)" },
  remove_edge: { label: "connection removed", bg: "var(--orchestr-danger-tint)", text: "var(--orchestr-danger)" },
};

function OperationLabel({ op }: { op: string }) {
  const style = OPERATIONS[op] ?? CHANGED;
  return (
    <span
      className="text-[9px] py-[2px] px-2 rounded font-semibold uppercase"
      style={{ background: style.bg, color: style.text }}
    >
      {style.label}
    </span>
  );
}

/** Both sides of one change; a side with no value shows none, and a key gone from inside a value says so. */
function ChangedPair({ entry }: { entry: DiffEntry }) {
  const [before, after] = [entry.old_value, entry.new_value].map((value) => typeInWords(entry.path, value));
  const kind = kindAt(entry.path);
  const [hadValue, isSet] = [hasValue(before, kind), hasValue(after, kind)];
  return (
    <>
      {hadValue && <ChangedValue before={before} after={after} side="before" kind={kind} />}
      {hadValue && " "}
      {isSet && <ChangedValue before={before} after={after} side="after" kind={kind} />}
      {kind === "part" && !isSet && <span style={{ color: "var(--orchestr-ink-subtle)" }}>removed</span>}
    </>
  );
}

const isConnection = (e: DiffEntry) => e.operation === "add_edge" || e.operation === "remove_edge";

const endsOf = (connection: DiffEntry): string[] => {
  const { source_node_id: from, target_node_id: to } = (connection.new_value ?? connection.old_value) as Record<string, string>;
  return [from, to];
};

/** What an entry is about. Two steps can share a name, so a step goes by its id and a connection by its ends. */
function subjectOf(entry: DiffEntry): string {
  if (isConnection(entry)) return JSON.stringify([...endsOf(entry), entry.target_name]);
  return JSON.stringify([entry.operation === "modify_settings" ? "settings" : "step", entry.target_id]);
}

/** What says which step a card is about where its name doesn't. */
function idBeside(entry: DiffEntry): string | null {
  if (!entry.name_shared) return null;
  return isConnection(entry) ? endsOf(entry).join(" → ") : entry.target_id;
}

/** A step's schedule before and after as one change in words, where both can be said and don't read the same. */
function withScheduleInWords(changes: DiffEntry[]): DiffEntry[] {
  const at = (path: string) => changes.find((e) => e.operation === "modify_node" && e.path === `parameters.${path}`);
  const [cron, interval, timezone] = [at("cron"), at("interval_minutes"), at("timezone")];
  const said = cron ?? interval;
  if (!said) return changes;
  const [before, after] = (["old_value", "new_value"] as const).map((side) =>
    scheduleChangeInWords(cron?.[side], interval?.[side], timezone && (timezone[side] ?? "UTC")),
  );
  if (before === undefined || after === undefined || before === after) return changes;
  const rest = changes.filter((e) => e !== cron && e !== interval && e !== timezone);
  return [{ ...said, path: "Schedule", old_value: before, new_value: after }, ...rest];
}

function FieldChanges({ entries }: { entries: DiffEntry[] }) {
  const nameOf = (entry: DiffEntry, path: string) => fieldInWords(path, entry.old_value, entry.new_value);
  const shared = pathsSharingAName(entries.flatMap((entry) => (entry.path ? [{ path: entry.path, name: nameOf(entry, entry.path) }] : [])));
  return entries.map((entry, i) => (
    <div key={i} className="py-1 text-[11px]">
      {entry.path && (
        <span className="mr-2 font-mono" style={{ color: "var(--orchestr-ink-subtle)" }} title={entry.path}>
          {nameOf(entry, entry.path)}
          {shared.has(entry.path) && <FieldPath path={entry.path} />}
        </span>
      )}
      <ChangedPair entry={entry} />
    </div>
  ));
}

export default function DiffView({
  workflowId,
  fromVersion,
  toVersion,
  fromVersionId,
  toVersionId,
  fromBranch,
  toBranch,
  below,
}: DiffViewProps) {
  const [diff, setDiff] = useState<DiffResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Keyed on what actually identifies each side, so an id change refetches and a shadowed number doesn't.
  const currentKey = `${workflowId}:${fromVersionId || fromVersion}:${toVersionId || toVersion}:${fromBranch ?? ""}:${toBranch ?? ""}`;
  const [lastKey, setLastKey] = useState(currentKey);

  if (currentKey !== lastKey) {
    setLastKey(currentKey);
    setLoading(true);
    setError(null);
  }

  useEffect(() => {
    let cancelled = false;
    api
      .getVersionDiff(workflowId, fromVersion, toVersion, { fromVersionId, toVersionId, fromBranch, toBranch })
      .then((res) => !cancelled && setDiff(res))
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : "Failed to load diff"))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [workflowId, fromVersion, toVersion, fromVersionId, toVersionId, fromBranch, toBranch]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <SaratiLoader size={32} />
      </div>
    );
  }

  if (error) {
    return <div className="text-[12px] text-[var(--orchestr-danger)] py-4">{error}</div>;
  }

  if (!diff || diff.entries.length === 0) {
    return (
      <div className="text-[12px] py-4 text-center" style={{ color: "var(--orchestr-ink-subtle)" }}>
        No changes
      </div>
    );
  }

  // A node move renders as a quiet "moved" line, never a coordinate blob.
  const isMove = (e: DiffEntry) =>
    e.operation === "modify_node" && (e.path === "position" || Boolean(e.path?.startsWith("position.")));
  const grouped = new Map<string, { name: string; id: string | null; moves: DiffEntry[]; changes: DiffEntry[] }>();
  for (const entry of diff.entries) {
    const key = subjectOf(entry);
    if (!grouped.has(key)) {
      grouped.set(key, { name: entry.target_name || entry.target_id, id: idBeside(entry), moves: [], changes: [] });
    }
    grouped.get(key)![isMove(entry) ? "moves" : "changes"].push(entry);
  }
  for (const group of grouped.values()) group.changes = withScheduleInWords(group.changes);
  // A move folds into its node's card, so it only counts when it is all that changed.
  const changeCount = [...grouped.values()].reduce((n, g) => n + (g.changes.length || 1), 0);

  // Label each side with the branch the SERVER resolved, not the prop: a branch's first version is
  // compared against its fork point, which lives on the parent branch.
  const fromResolved = diff.from_branch ?? fromBranch;
  const toResolved = diff.to_branch ?? toBranch;
  const crossBranch = Boolean(fromResolved && toResolved && fromResolved !== toResolved);
  const fromLabel = crossBranch ? fromResolved : fromBranch;
  const toLabel = crossBranch ? toResolved : toBranch;

  return (
    <div>
      <div
        className="text-[11px] mb-3 py-1.5 px-3 rounded-lg"
        style={{ color: "var(--orchestr-ink-muted)", background: "var(--orchestr-surface-card)" }}
      >
        {changeCount} change{changeCount === 1 ? "" : "s"} &mdash; {fromLabel ? `${fromLabel} ` : ""}v
        {diff.from_version} &rarr; {toLabel ? `${toLabel} ` : ""}v{diff.to_version}
      </div>

      <div className="space-y-2">
        {[...grouped].map(([key, { name, id, moves, changes }]) =>
          changes.length === 0 ? (
            <div key={key} className="py-1 px-3 text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
              moved {name}
              {id && (
                <>
                  {" "}
                  <StepId id={id} />
                </>
              )}
            </div>
          ) : (
            <div
              key={key}
              className="rounded-lg overflow-hidden"
              style={{
                background: "var(--orchestr-surface-card)",
                border: "1px solid var(--orchestr-line)",
              }}
            >
              <div
                className="flex items-center gap-2 py-2 px-3"
                style={changes.every(isConnection) ? undefined : { borderBottom: "1px solid var(--orchestr-line)" }}
              >
                <span className="text-[12px] font-semibold" style={{ color: "var(--orchestr-ink)" }}>
                  {name}
                </span>
                {id && <StepId id={id} />}
                {[...new Set(changes.map((e) => e.operation))].map((op) => (
                  <OperationLabel key={op} op={op} />
                ))}
              </div>

              {/* A connection's name, its two steps, is all there is to it. */}
              <div className="py-1.5 px-3 empty:hidden">
                <FieldChanges entries={changes.filter((e) => !isConnection(e))} />
                {moves.length > 0 && (
                  <div className="py-1 text-[11px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
                    moved
                  </div>
                )}
              </div>
            </div>
          ),
        )}
      </div>
      {below?.(diff)}
    </div>
  );
}
