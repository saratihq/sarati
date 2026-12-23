import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FlowCanvas from "@/components/FlowCanvas";
import { FRAME, READABLE_ZOOM } from "@/lib/addedStepView";
import type { UnifiedEdge, UnifiedNode } from "@/lib/diffHelpers";

const step = (key: string, name: string, over: Partial<UnifiedNode> = {}): UnifiedNode => ({
  key,
  name,
  position: { x: 0, y: 0 },
  type: "gmail.send_message",
  parameters: {},
  status: "unchanged",
  isGhost: false,
  ...over,
});

const wire = (port: number, portType = "main", over: Partial<UnifiedEdge> = {}): UnifiedEdge => ({
  key: `${portType} ${port}`,
  source: "from",
  target: "mail",
  port,
  portType,
  status: "unchanged",
  isGhost: false,
  ...over,
});

// jsdom lays nothing out, so each output gets a height of its own to tell the start of a wire by.
const HEIGHT_OF: Record<string, number> = { p0: 10, p1: 20, p2: 30, err: 40, tool: 50 };

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly tell: ResizeObserverCallback) {}
      observe(target: Element) {
        this.tell([{ target, contentRect: { width: 100, height: 100 } } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("DOMMatrixReadOnly", class { m22 = 1; });
  for (const side of ["offsetWidth", "offsetHeight"] as const) {
    vi.spyOn(HTMLElement.prototype, side, "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("react-flow__handle") ? 0 : 100;
    });
  }
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return { x: 0, left: 0, y: 0, top: HEIGHT_OF[this.getAttribute("data-handleid") ?? ""] ?? 0, width: 0, height: 0 } as DOMRect;
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("FlowCanvas showing one side of a comparison", () => {
  it("draws a card for every step, two of one name included", () => {
    render(<FlowCanvas preparsedNodes={[step("start", "Start"), step("mail_1", "Send email"), step("mail_2", "Send email")]} preparsedEdges={[]} />);
    expect(screen.getAllByText("Send email")).toHaveLength(2);
    expect(screen.getByText("Start")).toBeInTheDocument();
  });

  /** Where each wire leaves its card: the output's name, or `plain`. */
  const drawnFrom = (container: HTMLElement) =>
    Object.fromEntries(
      [...container.querySelectorAll(".react-flow__edge")].map((g) => {
        const path = g.querySelector(".react-flow__edge-path")?.getAttribute("d") ?? "";
        const height = Number(/^M\S+?[ ,](\S+)/.exec(path)?.[1]);
        return [g.getAttribute("data-id"), Object.keys(HEIGHT_OF).find((name) => HEIGHT_OF[name] === height) ?? "plain"];
      }),
    );
  const canvas = (from: UnifiedNode, edges: UnifiedEdge[]) => (
    <FlowCanvas preparsedNodes={[from, step("mail", "Send email")]} preparsedEdges={edges} />
  );
  const router = (type: string, parameters: Record<string, unknown> = {}) => step("from", "Route", { type, parameters });
  const cases = (count: number) => router("orchestr:switch", { cases: Array.from({ length: count }, () => ({})) });

  it.each([
    ["an If's two", router("orchestr:if"), [wire(0), wire(1)], { "main 0": "p0", "main 1": "p1" }],
    ["a step's normal and error one", step("from", "Post"), [wire(0), wire(0, "error")], { "main 0": "plain", "error 0": "err" }],
    ["an agent's tools", router("orchestr:agent"), [wire(0), wire(0, "tool")], { "main 0": "plain", "tool 0": "tool" }],
    ["a Switch's cases", cases(2), [wire(0), wire(1), wire(2)], { "main 0": "p0", "main 1": "p1", "main 2": "p2" }],
    ["an output the step has lost", cases(1), [wire(2, "main", { status: "removed", isGhost: true })], { "main 2": "p1" }],
    ["a tool of a step that is no agent any more", step("from", "Post"), [wire(0, "tool")], { "tool 0": "plain" }],
    ["a trigger's only one", router("orchestr:webhook"), [wire(0, "error")], { "error 0": "plain" }],
    ["a placeholder", step("from", "Route", { type: "orchestr:if", isGhost: true }), [wire(1), wire(0, "error")], { "main 1": "plain", "error 0": "plain" }],
  ])("draws every wire from the output it belongs to: %s", async (_, from, edges, expected) => {
    const { container } = render(canvas(from, edges));
    await waitFor(() => expect(drawnFrom(container)).toEqual(expected));
  });

  it.each([
    ["one a run follows", cases(2), wire(2), "solid"],
    ["one of a case the Switch has lost", cases(0), wire(1), "faint"],
    ["one of the last case a Switch lost", cases(2), wire(3), "faint"],
    ["one added on an output the Switch doesn't have", cases(0), wire(1, "main", { status: "added" }), "faint"],
    ["one of a third way of an If", router("orchestr:if"), wire(2), "faint"],
    ["one of a tool of a step that is no agent any more", step("from", "Post"), wire(0, "tool"), "faint"],
    ["one of an error of a trigger", router("orchestr:webhook"), wire(0, "error"), "faint"],
    ["one of any other step, which has a single output whatever its number", step("from", "Post"), wire(2), "solid"],
    ["one of a loop past its second, which runs after it", router("orchestr:loop"), wire(2), "solid"],
    ["an agent's tool", router("orchestr:agent"), wire(0, "tool"), "solid"],
    ["one the other side alone has", router("orchestr:if"), wire(0, "main", { status: "removed", isGhost: true }), "faint"],
  ])("draws a wire no run of this version follows faint, dashed and without an arrow: %s", async (_, from, edge, expected) => {
    const { container } = render(canvas(from, [edge]));
    const line = await waitFor(() => {
      const path = container.querySelector<SVGPathElement>(".react-flow__edge-path");
      expect(path).not.toBeNull();
      return path!;
    });
    const looks = { faint: line.style.stroke.endsWith("0.4)"), dashed: line.style.strokeDasharray !== "", arrow: line.hasAttribute("marker-end") };
    expect(looks).toEqual(expected === "faint" ? { faint: true, dashed: true, arrow: false } : { faint: false, dashed: false, arrow: true });
  });

  it("finds the outputs of a step again when the version chosen next has it where this one has a placeholder", async () => {
    const { container, rerender } = render(canvas({ ...router("orchestr:if"), isGhost: true }, [wire(1)]));
    await waitFor(() => expect(drawnFrom(container)).toEqual({ "main 1": "plain" }));
    rerender(canvas(router("orchestr:if"), [wire(1)]));
    await waitFor(() => expect(drawnFrom(container)).toEqual({ "main 1": "p1" }));
  });
});

describe("FlowCanvas when it opens", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("react-flow__renderer") ? 390 : 100;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("react-flow__renderer") ? 560 : 56;
    });
  });

  const steps = Array.from({ length: 6 }, (_, i) => step(`s${i}`, `Step ${i}`, { position: { x: 80 + i * 300, y: 200 } }));
  const open = async (width: number, props: Partial<ComponentProps<typeof FlowCanvas>> = {}) => {
    vi.stubGlobal("innerWidth", width);
    const { container, rerender } = render(<FlowCanvas preparsedNodes={steps} preparsedEdges={[]} {...props} />);
    const zoom = () => Number(/scale\(([\d.]+)\)/.exec(container.querySelector<HTMLElement>(".react-flow__viewport")!.style.transform)?.[1]);
    await waitFor(() => expect(zoom()).not.toBe(1));
    return { container, rerender, zoom };
  };

  it("shows the first steps at a size that can be read on a phone, and all of them on the button for that", async () => {
    const { container, zoom } = await open(390);
    expect(zoom()).toBe(READABLE_ZOOM);

    fireEvent.click(container.querySelector(".react-flow__controls-fitview")!);
    await waitFor(() => expect(zoom()).toBe(FRAME.minZoom));
  });

  it("shows the step it is given on a phone, and goes back to it for nobody", async () => {
    const { container, rerender } = await open(390, { opensOn: steps[3] });
    const left = () => Number(/translate\(([-\d.]+)px/.exec(container.querySelector<HTMLElement>(".react-flow__viewport")!.style.transform)![1]);
    const onFourth = 16 - steps[3]!.position.x * READABLE_ZOOM;
    expect(left()).toBeCloseTo(onFourth);

    rerender(<FlowCanvas preparsedNodes={steps} preparsedEdges={[]} opensOn={steps[5]} />);
    expect(left()).toBeCloseTo(onFourth);
  });

  it("frames a workflow small enough to read whole on a phone", async () => {
    expect((await open(390, { preparsedNodes: steps.slice(0, 1) })).zoom()).toBe(FRAME.maxZoom);
  });

  it("goes to a step added on a phone, at a size that can be read", async () => {
    const holding = (count: number) => ({
      nodes: steps.slice(0, count).map((s) => ({ id: s.key, name: s.name, node_type: "orchestr:code", position: s.position, parameters: {} })),
      edges: [],
    });
    const canvas = (count: number) => ({ preparsedNodes: undefined, preparsedEdges: undefined, editable: true, workflowIr: holding(count) });
    const { rerender, zoom } = await open(390, canvas(2));
    expect(zoom()).toBe(READABLE_ZOOM);

    rerender(<FlowCanvas {...canvas(3)} />);
    await waitFor(() => expect(zoom()).toBe(FRAME.maxZoom));
  });

  it("leaves a wider screen to React Flow, which frames every step", async () => {
    expect((await open(768)).zoom()).not.toBe(READABLE_ZOOM);
  });

  it("leaves a view it is handed as it is", async () => {
    expect((await open(390, { syncedViewport: { x: 5, y: 6, zoom: 0.4 } })).zoom()).toBe(0.4);
  });
});
