import { getViewportForBounds, type Viewport } from "@xyflow/react";
import { NODE_WIDTH } from "@/components/WorkflowNode";

/** How far a canvas zooms to frame its steps, and the margin around them, as React Flow counts it. */
export const FRAME = { minZoom: 0.3, maxZoom: 0.9, padding: 0.22 };
/** The smallest zoom at which a step's name, 13px on its card, can be read. */
export const READABLE_ZOOM = 0.85;
/** How far from the canvas's left edge the first step stands where only the first ones are shown, in px. */
const EDGE = 16;
// An estimate: an added step isn't measured yet.
const CARD_HEIGHT = 56;

export interface Placed {
  position: { x: number; y: number };
}

function boundsOf(steps: Placed[]) {
  const xs = steps.map((s) => s.position.x);
  const ys = steps.map((s) => s.position.y);
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, width: Math.max(...xs) + NODE_WIDTH - x, height: Math.max(...ys) + CARD_HEIGHT - y };
}

/** Whether the screen is a phone's, on which a workflow framed whole is too small to read. */
export const isNarrowScreen = () => typeof window !== "undefined" && window.innerWidth < 768;

/** The view of the first of `steps` and what stands right of it, at a size that can be read. */
export function firstStepsView(steps: Placed[], canvas: { width: number; height: number }): Viewport {
  const { x, y } = steps.map((s) => s.position).reduce((a, b) => (b.x < a.x || (b.x === a.x && b.y < a.y) ? b : a));
  return { x: EDGE - x * READABLE_ZOOM, y: canvas.height / 2 - (y + CARD_HEIGHT / 2) * READABLE_ZOOM, zoom: READABLE_ZOOM };
}

/** The view a phone's canvas opens on, from the step `from` on or else the first: null when every step can be read with all of them framed, or there is none. */
export function openingView(steps: Placed[], canvas: { width: number; height: number }, from?: Placed): Viewport | null {
  if (steps.length === 0) return null;
  const all = getViewportForBounds(boundsOf(steps), canvas.width, canvas.height, FRAME.minZoom, FRAME.maxZoom, FRAME.padding);
  return all.zoom < READABLE_ZOOM ? firstStepsView(from ? [from] : steps, canvas) : null;
}

/** The view in which the steps `added` are seen beside a panel that covers `covered` px of the canvas's right: null when they are now, else that of every step, or of the added ones alone where all don't fit. */
export function addedStepView(
  steps: Placed[],
  added: Placed[],
  canvas: { width: number; height: number; covered: number; narrow: boolean },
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
  const framing = (shown: Placed[]) => {
    const all = getViewportForBounds(boundsOf(shown), canvas.width, canvas.height, FRAME.minZoom, FRAME.maxZoom, padding);
    return canvas.narrow && all.zoom < READABLE_ZOOM ? firstStepsView(shown, canvas) : all;
  };
  const whole = framing(steps);
  return isSeenIn(whole) ? whole : framing(added);
}
