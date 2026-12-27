"use client";

import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import Link from "next/link";
import { Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { draftIdOf, nameOfDraft, type NewWorkflowDraft } from "@/lib/drafts";
import { timeAgo } from "@/lib/format";
import { getIrNodes } from "@/lib/irGraph";

const SHOWN = 3;

/** What tells it from another draft of the same name: its age and its size. */
function whichDraft({ savedAt, ir }: NewWorkflowDraft): string {
  const steps = getIrNodes(ir).length;
  return `Draft from ${timeAgo(savedAt)}, ${steps} ${steps === 1 ? "step" : "steps"}.`;
}

const addressOf = (draft: NewWorkflowDraft): string =>
  `/workflows/compose?${new URLSearchParams(draft.copy ? { copy: draft.copy } : { draft: draftIdOf(draft) })}`;

/** A line for each workflow never saved: pressing it goes on with it, its bin deletes it once asked. Focus goes to `returnFocusTo` when none is left. */
export default function DraftLines({
  drafts,
  onRemove,
  returnFocusTo,
}: {
  drafts: NewWorkflowDraft[];
  onRemove: (draft: NewWorkflowDraft) => void;
  returnFocusTo: () => HTMLElement | null;
}) {
  const [all, setAll] = useState(false);
  const [asked, setAsked] = useState<NewWorkflowDraft | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const bin = useRef<HTMLButtonElement>(null);
  // One line for a single older draft would take the room of the draft itself.
  const folds = !all && drafts.length > SHOWN + 1;
  const shown = folds ? drafts.slice(0, SHOWN) : drafts;

  const showAll = () => {
    flushSync(() => setAll(true));
    list.current?.querySelectorAll("a")[SHOWN]?.focus();
  };

  return (
    <>
      <ul ref={list} aria-label="Drafts" className="list-none m-0 p-0 flex flex-col items-start min-w-0 max-w-full">
        {shown.map((draft) => (
          <li key={draft.key} className="flex items-center gap-1 min-w-0 max-w-full">
            <Link
              href={addressOf(draft)}
              className="-ml-2 px-2 h-11 sm:h-8 min-w-0 flex items-center gap-2.5 rounded-lg text-[14px] no-underline text-[var(--orchestr-ink-muted)] hover:text-[var(--orchestr-ink)] hover:bg-[var(--orchestr-accent-tint)] transition-colors"
            >
              <Pencil size={14} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{nameOfDraft(draft)}</span>{" "}
              <span className="shrink-0 text-[12.5px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
                {`Draft, ${timeAgo(draft.savedAt)}`}
              </span>
            </Link>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Delete the draft “${nameOfDraft(draft)}”`}
              title="Delete this draft"
              onClick={(e) => {
                bin.current = e.currentTarget;
                setAsked(draft);
              }}
            >
              <Trash2 size={14} />
            </Button>
          </li>
        ))}
        {folds && (
          <li>
            <Button variant="ghost" size="sm" className="-ml-2" onClick={showAll}>
              {drafts.length - SHOWN} older drafts
            </Button>
          </li>
        )}
      </ul>
      <ConfirmDialog
        open={asked !== null}
        title={asked ? `Delete “${nameOfDraft(asked)}”?` : undefined}
        message={asked && `${whichDraft(asked)} It's only in this browser and can't be brought back.`}
        destructive
        confirmLabel="Delete"
        returnFocusTo={() => (bin.current?.isConnected ? bin.current : (list.current?.querySelector("a") ?? returnFocusTo()))}
        onConfirm={() => {
          if (asked) onRemove(asked);
          setAsked(null);
        }}
        onCancel={() => setAsked(null)}
      />
    </>
  );
}
