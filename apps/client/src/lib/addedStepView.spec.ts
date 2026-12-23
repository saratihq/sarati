import { describe, expect, it } from "vitest";
import { addedStepView, FRAME } from "@/lib/addedStepView";
import { NODE_WIDTH } from "@/components/WorkflowNode";

const row = (count: number) => Array.from({ length: count }, (_, i) => ({ position: { x: i * 300, y: 300 } }));
const column = (count: number) => Array.from({ length: count }, (_, i) => ({ position: { x: 0, y: i * 170 } }));
const CANVAS = { width: 1352, height: 600, covered: 300 };
const AS_IS = { x: 0, y: 0, zoom: 1 };

const viewOfLast = (steps: ReturnType<typeof row>, canvas = CANVAS, now = AS_IS) => addedStepView(steps, steps.slice(-1), canvas, now);
/** Where the card of `step` stands on the canvas in `view`. */
const placeOf = ({ position }: ReturnType<typeof row>[number], view: typeof AS_IS) => ({
  left: position.x * view.zoom + view.x,
  right: (position.x + NODE_WIDTH) * view.zoom + view.x,
  top: position.y * view.zoom + view.y,
});

describe("the view once a step is added", () => {
  it("stays while the step is seen whole beside the panel", () => {
    expect(viewOfLast(row(3))).toBeNull();
  });

  it("holds every step left of the panel, when the new one is under it", () => {
    const steps = row(4);
    const view = viewOfLast(steps)!;

    expect(placeOf(steps[0]!, view).left).toBeGreaterThan(0);
    expect(placeOf(steps.at(-1)!, view).right).toBeLessThan(CANVAS.width - CANVAS.covered);
  });

  it.each([
    ["row", row(20)],
    ["column", column(30)],
  ])("holds the new step alone at the end of a %s too long for the smallest zoom", (_, steps) => {
    const view = viewOfLast(steps)!;
    const { left, right, top } = placeOf(steps.at(-1)!, view);

    expect(view.zoom).toBe(FRAME.maxZoom);
    expect(left).toBeGreaterThan(0);
    expect(right).toBeLessThan(CANVAS.width - CANVAS.covered);
    expect(top).toBeGreaterThan(0);
    expect(top).toBeLessThan(CANVAS.height);
  });

  it("uses the whole width with no panel open, or one that leaves no room for a card", () => {
    const open = viewOfLast(row(6), { ...CANVAS, covered: 0 });

    expect(open!.zoom).toBeGreaterThan(viewOfLast(row(6))!.zoom);
    expect(viewOfLast(row(6), { ...CANVAS, covered: CANVAS.width - 12 })).toEqual(open);
  });

  it.each([
    ["left of the canvas", { x: -700, y: 0, zoom: 1 }],
    ["above it", { x: 0, y: -400, zoom: 1 }],
    ["below it", { x: 0, y: 300, zoom: 1 }],
  ])("moves for a step that stands %s", (_, now) => {
    expect(viewOfLast(row(3), CANVAS, now)).not.toBeNull();
  });
});
