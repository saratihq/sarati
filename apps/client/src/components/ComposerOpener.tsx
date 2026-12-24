"use client";

import type { Ref } from "react";
import { Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Top padding of the canvas beside the opener: on a phone the opener has a row of its own above the toolbar. */
export const BESIDE_OPENER = "pt-14 sm:pt-4";

/**
 * THE composer opener — its `✨ Composer` cluster (position, icon 14, gap 8, semibold) must stay
 * pixel-aligned with ComposerPanelHeader's, so opening crossfades as one continuous title.
 * Its parent is the positioned row the panel opens in, under whatever stands below the bar.
 */
export default function ComposerOpener({
  open,
  onOpen,
  ref,
}: {
  open: boolean;
  onOpen: () => void;
  ref?: Ref<HTMLButtonElement>;
}) {
  // Faded, not unmounted, while open (200ms matches the panel's slide) and inert: no pointer/focus/AT.
  return (
    <div
      className="absolute z-30 transition-opacity duration-200 ease-out motion-reduce:transition-none"
      style={{ left: 13, top: 16, opacity: open ? 0 : 1, pointerEvents: open ? "none" : "auto" }}
      aria-hidden={open}
    >
      <Button
        ref={ref}
        variant="secondary"
        size="sm"
        aria-label="Show composer panel"
        onClick={onOpen}
        data-testid="composer-panel-toggle"
        tabIndex={open ? -1 : undefined}
        style={{ gap: 8, fontWeight: 600, boxShadow: "0 1px 2px rgba(0,0,0,0.4), 0 6px 16px rgba(0,0,0,0.28)" }}
      >
        {/* The `size-` class is required: it opts out of the Button base's 16px svg override. */}
        <Sparkles className="size-3.5" style={{ color: "var(--orchestr-ai)" }} />
        Composer
      </Button>
    </div>
  );
}
