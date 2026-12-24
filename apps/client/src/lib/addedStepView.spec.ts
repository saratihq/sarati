import { afterEach, describe, expect, it, vi } from "vitest";
import { addedStepView, firstStepsView, FRAME, isNarrowScreen, openingView, READABLE_ZOOM } from "@/lib/addedStepView";
import { NODE_WIDTH } from "@/components/WorkflowNode";

const row = (count: number) => Array.from({ length: count }, (_, i) => ({ position: { x: i * 300, y: 300 } }));
const column = (count: number) => Array.from({ length: count }, (_, i) => ({ position: { x: 0, y: i * 170 } }));
const CANVAS = { width: 1352, height: 600, covered: 300, narrow: false };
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

const PHONE = { width: 390, height: 560, covered: 0, narrow: true };

describe("the view on a phone", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [767, true],
    [768, false],
  ])("is for a screen narrower than 768px: %i", (width, isNarrow) => {
    vi.stubGlobal("innerWidth", width);
    expect(isNarrowScreen()).toBe(isNarrow);
  });

  it("shows the first step whole at the left and part of the second, halfway down, at a size that can be read", () => {
    const [second, first, third] = [row(3)[1]!, row(3)[0]!, row(3)[2]!];
    const view = firstStepsView([second, first, third], PHONE);

    expect(view.zoom).toBe(READABLE_ZOOM);
    expect(placeOf(first, view).left).toBe(16);
    expect(placeOf(first, view).right).toBeLessThan(PHONE.width);
    expect(placeOf(second, view).left).toBeLessThan(PHONE.width - 60);
    expect(placeOf(first, view).top + (56 * view.zoom) / 2).toBe(PHONE.height / 2);
  });

  it.each([
    ["a row of two", row(2), true],
    ["a row of six", row(6), true],
    ["a single step", row(1), false],
    ["three under each other", column(3), false],
    ["no step yet", row(0), false],
  ])("opens on the first steps only where all of them would be too small: %s", (_, steps, onFirst) => {
    expect(openingView(steps, PHONE)).toEqual(onFirst ? firstStepsView(steps, PHONE) : null);
  });

  it("opens on the step it is given, where all of them would be too small", () => {
    const steps = row(6);
    expect(openingView(steps, PHONE, steps[3])).toEqual(firstStepsView([steps[3]!], PHONE));
    expect(openingView(row(1), PHONE, steps[0])).toBeNull();
  });

  it("takes the topmost of the steps that stand at the very left as the first", () => {
    const [top, below] = column(2);
    expect(firstStepsView([below!, top!], PHONE)).toEqual(firstStepsView([top!], PHONE));
  });

  it("goes to a step added out of sight, and never back to all of them at a size too small to read", () => {
    const steps = row(3);
    const view = viewOfLast(steps, PHONE, firstStepsView(steps, PHONE))!;
    const { left, right } = placeOf(steps.at(-1)!, view);

    expect(view.zoom).toBeGreaterThanOrEqual(READABLE_ZOOM);
    expect(left).toBeGreaterThan(0);
    expect(right).toBeLessThan(PHONE.width);
  });

  it("holds every step while their names can be read so", () => {
    const steps = column(3);
    const view = viewOfLast(steps, PHONE, { x: 0, y: -900, zoom: 1 })!;

    expect(view.zoom).toBeGreaterThanOrEqual(READABLE_ZOOM);
    expect(placeOf(steps[0]!, view).top).toBeGreaterThan(0);
    expect(placeOf(steps.at(-1)!, view).top).toBeLessThan(PHONE.height);
  });

  it("starts at the first of many steps added at once", () => {
    const steps = row(6);
    expect(addedStepView(steps, steps, PHONE, { x: 900, y: 0, zoom: 1 })).toEqual(firstStepsView(steps, PHONE));
  });
});
