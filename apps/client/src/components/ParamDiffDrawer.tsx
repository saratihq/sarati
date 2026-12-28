"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { X, Target, ChevronDown, ChevronRight } from "lucide-react";
import { DIFF_COLORS } from "@/lib/constants";
import { kindAt } from "@/lib/changedValue";
import type { NodeDiffDetail, NodeParamChange } from "@/lib/diffHelpers";
import { focusContainer, rememberOpener } from "@/lib/focusReturn";
import { useDialogKeys } from "@/lib/useDialogKeys";
import { fieldInWords, pathsSharingAName, stepTypeLabel, typeInWords } from "@/lib/stepType";
import ChangedValue from "./ChangedValue";
import FieldPath from "./FieldPath";
import NodeIcon from "./NodeIcon";
import StepId from "./StepId";
import { Button } from "@/components/ui/button";

interface ParamDiffDrawerProps {
  detail: NodeDiffDetail | null;
  /** Used to render the head node's icon — drawer only opens for modified nodes. */
  nodeType?: string;
  onClose: () => void;
  /** Pan/zoom both canvases to center the node. */
  onJumpToNode?: () => void;
}

const SECTION_ORDER: NodeParamChange["section"][] = ["name", "type", "parameters", "credentials", "position", "other"];

const SECTION_LABEL: Record<NodeParamChange["section"], string> = {
  name: "Name",
  type: "Type",
  parameters: "Parameters",
  credentials: "Credentials",
  position: "Position",
  other: "Other",
};

// Diff-status hues come from the shared DIFF_COLORS palette; only drawer-local
// tones are declared here.
const COLORS = {
  add: DIFF_COLORS.added,
  remove: DIFF_COLORS.removed,
  modify: DIFF_COLORS.modifiedNew,
  muted: "var(--orchestr-ink-muted)",
  divider: "var(--orchestr-line)",
};

const nameOf = (change: NodeParamChange) => fieldInWords(change.path, change.oldValue, change.newValue);

function ChangeRow({ change, nameShared }: { change: NodeParamChange; nameShared: boolean }) {
  const accent = change.kind === "added" ? COLORS.add : change.kind === "removed" ? COLORS.remove : COLORS.modify;
  const [before, after] = [change.oldValue, change.newValue].map((value) => typeInWords(change.path, value));
  const kind = kindAt(change.path);
  const symbol = change.kind === "added" ? "+" : change.kind === "removed" ? "−" : "~";
  return (
    <div className="pl-3 py-2" style={{ borderLeft: `2px solid ${accent}` }}>
      <div className="flex items-center gap-2 mb-1">
        <span className="text-[10px] font-semibold" style={{ color: accent }}>
          {symbol}
        </span>
        <span className="font-mono text-[11px]" style={{ color: "var(--orchestr-ink)" }} title={change.path}>
          {nameOf(change)}
          {nameShared && <FieldPath path={change.path} />}
        </span>
        {kind === "part" && change.kind === "removed" && (
          <span className="text-[11px]" style={{ color: COLORS.muted }}>
            removed
          </span>
        )}
      </div>
      <div className="space-y-1">
        {change.kind !== "added" && <ChangedValue before={before} after={after} side="before" kind={kind} block />}
        {change.kind !== "removed" && <ChangedValue before={before} after={after} side="after" kind={kind} block />}
      </div>
    </div>
  );
}

function Section({
  label,
  changes,
  shared,
  defaultOpen,
}: {
  label: string;
  changes: NodeParamChange[];
  /** The paths whose field's name another change of the step has too. */
  shared: Set<string>;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  if (changes.length === 0) return null;
  return (
    <div className="py-2" style={{ borderTop: `1px solid ${COLORS.divider}` }}>
      <button
        type="button"
        className="w-full flex items-center justify-between px-4 py-2"
        onClick={() => setOpen(!open)}
      >
        <span
          className="flex items-center gap-1 text-[11px] uppercase tracking-wider font-semibold"
          style={{ color: COLORS.muted }}
        >
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          {label}
        </span>
        <span className="text-[10px]" style={{ color: COLORS.muted }}>
          {changes.length} {changes.length === 1 ? "change" : "changes"}
        </span>
      </button>
      {open && (
        <div className="px-4 pb-1 space-y-2">
          {changes.map((c, i) => (
            <ChangeRow key={`${c.path}-${i}`} change={c} nameShared={shared.has(c.path)} />
          ))}
        </div>
      )}
    </div>
  );
}

export default function ParamDiffDrawer({ detail, ...props }: ParamDiffDrawerProps) {
  // Its body mounts as it opens, when what has the focus is what opened it.
  return detail && <Drawer detail={detail} {...props} />;
}

function Drawer({ detail, nodeType, onClose, onJumpToNode }: ParamDiffDrawerProps & { detail: NodeDiffDetail }) {
  const panel = useRef<HTMLElement>(null);
  const [focusOpener] = useState(rememberOpener);
  useDialogKeys(panel, onClose);
  useEffect(() => {
    if (panel.current) focusContainer(panel.current);
    return () => focusOpener();
  }, [focusOpener]);

  const grouped = useMemo(() => {
    const map = new Map<NodeParamChange["section"], NodeParamChange[]>();
    for (const change of detail.changes) {
      if (!map.has(change.section)) map.set(change.section, []);
      map.get(change.section)!.push(change);
    }
    return map;
  }, [detail]);

  const shared = useMemo(() => pathsSharingAName(detail.changes.map((c) => ({ path: c.path, name: nameOf(c) }))), [detail]);

  // Summary counters at the top of the drawer.
  const counts = useMemo(() => {
    let added = 0;
    let removed = 0;
    let modified = 0;
    for (const c of detail.changes) {
      if (c.kind === "added") added++;
      else if (c.kind === "removed") removed++;
      else modified++;
    }
    return { added, removed, modified };
  }, [detail]);

  return (
    <>
      {/* Backdrop — dims canvas but keeps it visible so the reviewer doesn't
          lose spatial context while reading the drawer. */}
      <div
        className="fixed inset-0 z-[300] transition-opacity"
        style={{ background: "rgba(0,0,0,0.45)" }}
        onClick={onClose}
        aria-hidden
      />
      {/* Drawer panel */}
      <aside
        ref={panel}
        className="fixed top-0 right-0 z-[300] flex flex-col"
        style={{
          outlineOffset: -2,
          width: "min(420px, 100vw)",
          height: "100vh",
          background: "var(--orchestr-surface-card)",
          borderLeft: `1px solid ${COLORS.divider}`,
          boxShadow: "-20px 0 50px rgba(0,0,0,0.4)",
        }}
        role="dialog"
        aria-modal="true"
        aria-label={`Diff for ${detail.name}`}
      >
        {/* Header — sticky */}
        <div className="px-4 py-4" style={{ borderBottom: `1px solid ${COLORS.divider}` }}>
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3 min-w-0 flex-1">
              {nodeType && <NodeIcon nodeType={nodeType} size={22} />}
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-semibold leading-tight" style={{ color: "var(--orchestr-ink)" }}>
                  {detail.oldName ? (
                    <span>
                      <span style={{ color: COLORS.remove, textDecoration: "line-through" }}>{detail.oldName}</span>
                      <span style={{ color: COLORS.muted, margin: "0 6px" }}>→</span>
                      <span style={{ color: COLORS.add }}>{detail.name}</span>
                    </span>
                  ) : (
                    detail.name
                  )}
                </div>
                {(nodeType || detail.nameShared) && (
                  <div className="text-[11px] mt-0.5" style={{ color: COLORS.muted }}>
                    {nodeType && stepTypeLabel(nodeType)} {detail.nameShared && <StepId id={detail.key} />}
                  </div>
                )}
              </div>
            </div>
            <div className="flex items-center gap-1">
              {onJumpToNode && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={onJumpToNode}
                  title="Jump to step on canvas"
                  aria-label="Jump to step on canvas"
                >
                  <Target size={14} />
                </Button>
              )}
              <button
                type="button"
                className="p-1.5 rounded"
                onMouseEnter={(e) => (e.currentTarget.style.background = "var(--orchestr-accent-tint)")}
                onMouseLeave={(e) => (e.currentTarget.style.background = "transparent")}
                onClick={onClose}
                title="Close"
              >
                <X size={16} style={{ color: COLORS.muted }} />
              </button>
            </div>
          </div>

          {/* Counters — "position only" reads when the sole change is a
              positional shift (moves no longer have their own status). */}
          <div className="flex items-center gap-3 mt-3 text-[10px]">
            {counts.added + counts.removed + counts.modified === 0 && detail.positionDelta ? (
              <span style={{ color: COLORS.muted }}>position only</span>
            ) : (
              <>
                <span style={{ color: COLORS.modify }}>~{counts.modified} changed</span>
                <span style={{ color: COLORS.add }}>+{counts.added} added</span>
                <span style={{ color: COLORS.remove }}>−{counts.removed} removed</span>
              </>
            )}
            {detail.positionDelta && (
              <span style={{ color: COLORS.muted, marginLeft: "auto" }}>
                Δ {Math.round(detail.positionDelta.dx)}, {Math.round(detail.positionDelta.dy)}
              </span>
            )}
          </div>
        </div>

        {/* Body — scrollable */}
        <div className="flex-1 overflow-y-auto">
          {SECTION_ORDER.map((section) => {
            const changes = grouped.get(section) ?? [];
            if (changes.length === 0) return null;
            // Parameters expand by default. Position collapses unless it's the only change.
            const defaultOpen = section === "parameters" || section === "name" || section === "type";
            return <Section key={section} label={SECTION_LABEL[section]} changes={changes} shared={shared} defaultOpen={defaultOpen} />;
          })}

          {detail.changes.length === 0 && (
            <div className="px-4 py-8 text-center text-[12px]" style={{ color: COLORS.muted }}>
              Nothing changed in this step's settings.
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
