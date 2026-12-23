"use client";

import { useRef, useState, type ReactNode, type TouchEvent } from "react";

/** How far a finger moves before it drags rather than taps, in px. */
const DRAG = 10;

/** Holds a canvas on a page that scrolls: one finger scrolls the page and says that two move the canvas. A mouse and a trackpad act on the canvas as anywhere else. */
export default function TwoFingerCanvas({ children }: { children: ReactNode }) {
  const [oneFingerDrags, setOneFingerDrags] = useState(false);
  const start = useRef<{ x: number; y: number } | null>(null);

  const handleTouchStart = (e: TouchEvent) => {
    setOneFingerDrags(false);
    const alone = e.touches.length === 1;
    start.current = alone ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
    // React Flow would drag the canvas with it and hold the page still.
    if (alone) e.stopPropagation();
  };
  const handleTouchMove = (e: TouchEvent) => {
    if (!start.current) return;
    const { clientX, clientY } = e.touches[0];
    if (Math.hypot(clientX - start.current.x, clientY - start.current.y) > DRAG) setOneFingerDrags(true);
  };
  const handleTouchEnd = () => {
    start.current = null;
    setOneFingerDrags(false);
  };

  return (
    <div
      data-testid="two-finger-canvas"
      className="two-finger-canvas relative h-full"
      onTouchStartCapture={handleTouchStart}
      onTouchMoveCapture={handleTouchMove}
      onTouchEndCapture={handleTouchEnd}
      onTouchCancelCapture={handleTouchEnd}
    >
      {children}
      <div
        aria-hidden
        className={`pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4 transition-opacity ${oneFingerDrags ? "opacity-100 duration-150" : "opacity-0 duration-500 delay-700"}`}
      >
        <span
          className="rounded-lg px-3 py-2 text-[13px] text-center"
          style={{
            background: "var(--orchestr-surface-raised)",
            border: "1px solid var(--orchestr-line-strong)",
            color: "var(--orchestr-ink)",
          }}
        >
          Use two fingers to move the canvas
        </span>
      </div>
    </div>
  );
}
