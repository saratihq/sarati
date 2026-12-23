import { getViewportForBounds, type Viewport } from "@xyflow/react";
import { NODE_WIDTH } from "@/components/WorkflowNode";

/** How far a canvas zooms to frame its steps, and the margin around them, as React Flow counts it. */
export const FRAME = { minZoom: 0.3, maxZoom: 0.9, padding: 0.22 };
// An estimate: an added step isn't measured yet.
const CARD_HEIGHT = 56;

interface Placed {
  position: { x: number; y: number };
}

function boundsOf(steps: Placed[]) {
  const xs = steps.map((s) => s.position.x);
  const ys = steps.map((s) => s.position.y);
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, width: Math.max(...xs) + NODE_WIDTH - x, height: Math.max(...ys) + CARD_HEIGHT - y };
}

/** The view in which the steps `added` are seen beside a panel that covers `covered` px of the canvas's right: null when they are now, else that of every step, or of the added ones alone where all don't fit. */
export function addedStepView(
  steps: Placed[],
  added: Placed[],
  canvas: { width: number; height: number; covered: number },
  now: Viewport,
): Viewport | null {
  const covered = canvas.width - canvas.covered < NODE_WIDTH ? 0 : canvas.covered;
  const room = canvas.width - covered;
  const { x, y, width, height } = boundsOf(added);
  const isSeenIn = (view: Viewport) =>
    x * view.zoom + view.x >= 0 &&
    y * view.zoom + view.y >= 0 &&
    (x + width) * view.zoom + view.x <= room &&
    (y + height) * view.zoom + view.y <= canvas.height;
  if (isSeenIn(now)) return null;

  const side = Math.floor((room - room / (1 + FRAME.padding)) / 2);
  const padding = { y: FRAME.padding, left: `${side}px`, right: `${covered + side}px` } as const;
  const framing = (shown: Placed[]) =>
    getViewportForBounds(boundsOf(shown), canvas.width, canvas.height, FRAME.minZoom, FRAME.maxZoom, padding);
  const whole = framing(steps);
  return isSeenIn(whole) ? whole : framing(added);
}
