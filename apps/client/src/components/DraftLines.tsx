"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { draftIdOf, type StoredDraft } from "@/lib/drafts";
import { timeAgo } from "@/lib/format";
import { UNTITLED_WORKFLOW } from "@/store/useWorkflow";

const SHOWN = 3;

const nameOf = (draft: StoredDraft) => draft.name || (typeof draft.ir.name === "string" && draft.ir.name) || UNTITLED_WORKFLOW;

/** A line for each workflow never saved: pressing it goes on with it, its bin deletes it once asked. Focus goes to `returnFocusTo` when none is left. */
export default function DraftLines({
  drafts,
  onRemove,
  returnFocusTo,
}: {
  drafts: StoredDraft[];
  onRemove: (draft: StoredDraft) => void;
  returnFocusTo: () => HTMLElement | null;
}) {
  const [all, setAll] = useState(false);
  const [asked, setAsked] = useState<StoredDraft | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const bin = useRef<HTMLButtonElement>(null);
  const shown = all ? drafts : drafts.slice(0, SHOWN);
  const more = drafts.length - shown.length;

  return (
    <>
      <ul ref={list} aria-label="Drafts" className="list-none m-0 p-0 flex flex-col items-start min-w-0 max-w-full">
        {shown.map((draft) => (
          <li key={draft.key} className="flex items-center gap-1 min-w-0 max-w-full">
            <Link
              href={`/workflows/compose?draft=${encodeURIComponent(draftIdOf(draft))}`}
              className="-ml-2 px-2 h-11 sm:h-8 min-w-0 flex items-center gap-2.5 rounded-lg text-[14px] no-underline text-[var(--orchestr-ink-muted)] hover:text-[var(--orchestr-ink)] hover:bg-[var(--orchestr-accent-tint)] transition-colors"
            >
              <Pencil size={14} className="shrink-0" aria-hidden="true" />
              <span className="truncate">{nameOf(draft)}</span>{" "}
              <span className="shrink-0 text-[12.5px]" style={{ color: "var(--orchestr-ink-subtle)" }}>
                {`Draft, ${timeAgo(draft.savedAt)}`}
              </span>
            </Link>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Delete the draft “${nameOf(draft)}”`}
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
        {more > 0 && (
          <li>
            <Button variant="ghost" size="sm" className="-ml-2" onClick={() => setAll(true)}>
              {more === 1 ? "1 older draft" : `${more} older drafts`}
            </Button>
          </li>
        )}
      </ul>
      <ConfirmDialog
        open={asked !== null}
        title="Delete this draft?"
        message="It's only in this browser and can't be brought back."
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
