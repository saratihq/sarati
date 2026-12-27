"use client";

import { useRef, type ReactNode, type Ref } from "react";
import ComposerBar from "./ComposerBar";
import ComposerOpener, { BESIDE_OPENER } from "./ComposerOpener";
import ComposerPanelHeader from "./ComposerPanelHeader";
import { useComposerCovers } from "@/lib/composerCovers";
import { focusContainer } from "@/lib/focusReturn";

/** The row below the editor's bar: the canvas, and the composer beside it or, where both don't fit, over it. */
export default function ComposerCanvas({
  here = true,
  open,
  onOpenChange,
  workflowId,
  draftId,
  saveBlocked,
  aboveField,
  canvasRef,
  children,
}: {
  /** Whether this instance has a composer; without one the canvas has the row to itself. */
  here?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workflowId?: string;
  /** Without a `workflowId`: the unsaved workflow's chat. */
  draftId?: string;
  saveBlocked?: string | null;
  /** What the canvas offers while the composer is over it, above its field. */
  aboveField?: ReactNode;
  canvasRef?: Ref<HTMLElement>;
  children: ReactNode;
}) {
  const covers = useComposerCovers();
  const covering = here && open && covers;
  const card = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const width = covers ? "100%" : 452;

  // The control that was used is out of reach by the next frame.
  const show = () => {
    onOpenChange(true);
    requestAnimationFrame(() => card.current && focusContainer(card.current));
  };
  const close = () => {
    onOpenChange(false);
    requestAnimationFrame(() => opener.current?.focus());
  };

  return (
    <div className="relative flex-1 min-h-0 flex">
      {/* Width-animated, never unmounted — collapsing must not drop the composer stream or thread. */}
      <aside
        className={`flex flex-col min-h-0 overflow-hidden ${covers ? "absolute inset-y-0 left-0 z-40" : "shrink-0 transition-[width] duration-200 ease-out motion-reduce:transition-none"}`}
        style={{ width: here && open ? width : 0, background: covers ? "var(--orchestr-surface)" : undefined }}
        aria-label="Composer"
        hidden={!here}
        inert={!open}
      >
        {/* A detached card, inset just enough that the header stays anchored to the opener. */}
        <div className="flex-1 min-h-0 flex flex-col p-1.5" style={{ width }}>
          <div
            ref={card}
            className="flex-1 min-h-0 flex flex-col rounded-2xl overflow-hidden"
            style={{
              background: "var(--orchestr-surface-card, var(--orchestr-surface))",
              border: "1px solid var(--orchestr-line)",
              boxShadow: "0 10px 34px rgba(0,0,0,0.30)",
            }}
          >
            <ComposerPanelHeader onClose={close} />
            <div className="flex-1 min-h-0 flex flex-col">
              <ComposerBar
                panel
                workflowId={workflowId}
                draftId={draftId}
                saveBlocked={saveBlocked}
                aboveField={covers ? aboveField : undefined}
              />
            </div>
          </div>
        </div>
      </aside>
      {here && <ComposerOpener ref={opener} open={open} onOpen={show} />}
      <main
        ref={canvasRef}
        inert={covering}
        className={`flex-1 min-w-0 px-2 pb-2 flex flex-col ${here ? BESIDE_OPENER : "pt-4"}`}
      >
        {children}
      </main>
    </div>
  );
}
