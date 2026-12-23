import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import PreviewPanel from "@/components/PreviewPanel";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  patchWorkflowLayout: vi.fn(),
}));

const patchLayout = vi.mocked(api.patchWorkflowLayout);

// What React Flow measures with and jsdom has not: a size for each step, so it lays the canvas out for real.
class Sized implements ResizeObserver {
  constructor(private readonly report: ResizeObserverCallback) {}
  observe(target: Element): void {
    this.report([{ target, contentRect: new DOMRect(0, 0, 1200, 800) } as unknown as ResizeObserverEntry], this);
  }
  unobserve(): void {}
  disconnect(): void {}
}
Object.defineProperties(HTMLElement.prototype, {
  offsetWidth: { configurable: true, get: () => 200 },
  offsetHeight: { configurable: true, get: () => 60 },
});

// CodeMirror measures text through Range rects, which jsdom does not lay out.
Range.prototype.getClientRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

const steps = () =>
  (useWorkflow.getState().workflowJson as { nodes: { id: string; position: { x: number; y: number } }[] }).nodes;
const at = (id: string) => {
  const { x, y } = steps().find((n) => n.id === id)!.position;
  return [x, y];
};
const step = (id: string) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;
const selected = () => Array.from(document.querySelectorAll<HTMLElement>(".react-flow__node.selected"), (el) => el.dataset.id);
const wire = (id: string) => screen.getByRole("group", { name: `Edge from ${id.replace("-", " to ")}` });
const wires = () => (useWorkflow.getState().workflowJson as { edges: { id: string }[] }).edges.map((e) => e.id);
const settings = () => screen.queryByRole("region", { name: "Step settings" });

async function openEditor(wires: [from: string, to: string][] = []): Promise<void> {
  const edges = wires.map(([from, to]) => ({
    id: `${from}-${to}`,
    source_node_id: from,
    target_node_id: to,
    source_output: "main",
    target_input: "main",
  }));
  if (edges.length > 0) {
    const doc = { ...useWorkflow.getState().workflowJson, edges };
    useWorkflow.setState({ workflowJson: doc, workflowIr: structuredClone(doc), lastGeneratedJson: structuredClone(doc) });
  }
  render(<PreviewPanel bare />);
  await waitFor(() => expect(step("shape").style.visibility).not.toBe("hidden"));
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", Sized);
  vi.stubGlobal("DOMMatrixReadOnly", class { m22 = 1; });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ detail: "Not Found" }), { status: 404 })));
  patchLayout.mockResolvedValue({ updated: 2 });
  useWorkflow.getState().reset();
  const doc = {
    version: "1",
    name: "Moves",
    nodes: ["fetch", "shape", "file"].map((id, i) => ({
      id,
      name: id,
      node_type: "orchestr:code",
      type_version: 1,
      parameters: { code: "return steps;" },
      position: { x: i * 300, y: 0 },
      metadata: {},
    })),
    edges: [],
  };
  useWorkflow.setState({
    workflowId: "wf-1",
    editorMode: "deployed",
    workflowJson: doc,
    workflowIr: structuredClone(doc),
    lastGeneratedJson: structuredClone(doc),
  });
});

// The drag follows the pointer on its event's `view`, which jsdom refuses to be given at construction here.
function pointer(target: EventTarget, type: string, clientY: number): void {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 310, clientY });
  Object.defineProperty(event, "view", { value: window });
  act(() => void target.dispatchEvent(event));
}

function selectTwo(): void {
  fireEvent.click(step("fetch"));
  fireEvent.keyDown(document, { key: "Control", code: "ControlLeft", ctrlKey: true });
  fireEvent.click(step("shape"), { ctrlKey: true });
  fireEvent.keyUp(document, { key: "Control", code: "ControlLeft" });
}

describe("moving steps on the canvas", () => {
  it("dragging one of several selected steps stores where all of them came to rest", async () => {
    await openEditor();
    selectTwo();
    // Away from every edge of the canvas, where a drag also pans it.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1200, 800));
    pointer(step("shape"), "mousedown", 300);
    for (const y of [310, 350, 400]) pointer(document, "mousemove", y);
    pointer(document, "mouseup", 400);

    const [, down] = at("shape");
    expect(down).toBeGreaterThan(0);
    expect([at("fetch"), at("file")]).toEqual([[0, down], [600, 0]]);
    await waitFor(() => expect(patchLayout).toHaveBeenCalled(), { timeout: 2000 });
    expect(patchLayout.mock.calls).toEqual([["wf-1", "main", { fetch: { x: 0, y: down }, shape: { x: 300, y: down } }]]);
  });

  it("an arrow key moves every selected step, and stores them all", async () => {
    await openEditor();
    selectTwo();
    act(() => step("shape").focus());
    fireEvent.keyDown(step("shape"), { key: "ArrowDown" });
    fireEvent.keyDown(step("shape"), { key: "ArrowDown" });

    expect([at("fetch"), at("shape"), at("file")]).toEqual([[0, 10], [300, 10], [600, 0]]);
    await waitFor(() => expect(patchLayout).toHaveBeenCalled(), { timeout: 2000 });
    expect(patchLayout.mock.calls).toEqual([["wf-1", "main", { fetch: { x: 0, y: 10 }, shape: { x: 300, y: 10 } }]]);
  });
});

describe("a step the keyboard reaches", () => {
  const tabTo = async (id: string) => {
    for (let i = 0; i < 20 && document.activeElement !== step(id); i++) await userEvent.tab();
    expect(step(id)).toHaveFocus();
  };

  it("is moved by the arrow keys straight away, with no other step", async () => {
    await openEditor();
    fireEvent.click(step("fetch"));
    await tabTo("shape");
    expect(selected()).toEqual(["fetch"]);
    await userEvent.keyboard("{ArrowDown}");

    expect(selected()).toEqual(["shape"]);
    await waitFor(() => expect(patchLayout).toHaveBeenCalled(), { timeout: 2000 });
    expect(patchLayout.mock.calls).toEqual([["wf-1", "main", { shape: { x: 300, y: 5 } }]]);
  });

  it.each(["Delete", "Backspace"])("is removed by %s straight away, and no other step with it", async (key) => {
    await openEditor();
    fireEvent.click(step("fetch"));
    await tabTo("shape");
    await userEvent.keyboard(`{${key}}`);

    expect(steps().map((n) => n.id)).toEqual(["fetch", "file"]);
  });

  // Delete is heard on the whole page, so a step still selected would go from wherever it is pressed.
  it.each(["Delete", "Backspace"])("is not removed by %s once the keyboard has gone past it", async (key) => {
    await openEditor([["fetch", "shape"]]);
    await tabTo("fetch");
    act(() => screen.getByRole("button", { name: /Add step/ }).focus());
    await userEvent.keyboard(`{${key}}`);

    expect(steps().map((n) => n.id)).toEqual(["fetch", "shape", "file"]);
    expect(wires()).toEqual(["fetch-shape"]);
  });

  it.each([
    ["Ctrl", "Control", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"],
    ["Cmd on a Mac", "Meta", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"],
  ])("is added to the ones selected by %s and Enter, and they move together", async (_, key, machine) => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(machine);
    await openEditor();
    await tabTo("fetch");
    await userEvent.keyboard(`{${key}>}{Enter}{/${key}}`);
    await tabTo("shape");
    await userEvent.keyboard(`{${key}>}{Enter}{/${key}}`);
    expect(selected()).toEqual(["fetch", "shape"]);
    await userEvent.keyboard("{ArrowDown}");

    await waitFor(() => expect(patchLayout).toHaveBeenCalled(), { timeout: 2000 });
    expect(patchLayout.mock.calls).toEqual([["wf-1", "main", { fetch: { x: 0, y: 5 }, shape: { x: 300, y: 5 } }]]);
  });

  it("is moved and removed by them after its settings were opened and closed", async () => {
    await openEditor();
    await tabTo("shape");
    await userEvent.keyboard("{Enter}");
    expect(settings()).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(step("shape")).toHaveFocus());
    await userEvent.keyboard("{ArrowDown}");

    await waitFor(() => expect(patchLayout).toHaveBeenCalled(), { timeout: 2000 });
    expect(patchLayout.mock.calls).toEqual([["wf-1", "main", { shape: { x: 300, y: 5 } }]]);
    await userEvent.keyboard("{Delete}");
    expect(steps().map((n) => n.id)).toEqual(["fetch", "file"]);
  });

  it("keeps the steps selected with it", async () => {
    await openEditor();
    selectTwo();
    await tabTo("shape");

    expect(selected()).toEqual(["fetch", "shape"]);
    await userEvent.keyboard("{Enter}");
    expect(settings()).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(step("shape")).toHaveFocus());
    expect(selected()).toEqual(["fetch", "shape"]);
  });
});

describe("steps just pasted", () => {
  const ids = () => steps().map((n) => n.id);
  const keys = (text: string) => userEvent.keyboard(text);
  const copy = async (id: string, alsoSelected?: "two") => {
    if (alsoSelected) selectTwo();
    else fireEvent.click(step(id));
    act(() => step(id).focus());
    await keys("{Control>}c{/Control}");
  };
  const paste = "{Control>}v{/Control}";

  it.each(["Delete", "Backspace"])("go with %s, and what was copied stays", async (key) => {
    await openEditor([["fetch", "shape"]]);
    await copy("shape");
    await keys(paste);
    expect(ids()).toEqual(["fetch", "shape", "file", "shape_2"]);
    await waitFor(() => expect(step("shape_2")).toHaveFocus());
    await keys(`{${key}}`);
    expect(ids()).toEqual(["fetch", "shape", "file"]);
    expect(wires()).toEqual(["fetch-shape"]);
  });

  it("go with a Delete that comes before they are measured, when they can't have the focus yet", async () => {
    let measuring = true;
    vi.stubGlobal("ResizeObserver", class extends Sized {
      observe(target: Element): void {
        if (measuring) super.observe(target);
      }
    });
    await openEditor();
    await copy("shape");
    measuring = false;
    await keys(paste);
    expect(selected()).toEqual(["shape_2"]);
    expect(step("shape_2")).not.toHaveFocus();
    await keys("{Delete}");
    expect(ids()).toEqual(["fetch", "shape", "file"]);
  });

  it("go one paste at a time: Delete after two takes the second", async () => {
    await openEditor();
    await copy("shape");
    await keys(paste + paste);
    await waitFor(() => expect(step("shape_3")).toHaveFocus());
    await keys("{Delete}");
    expect(ids()).toEqual(["fetch", "shape", "file", "shape_2"]);
  });

  it("take the focus from the page too, so the arrow keys reach them", async () => {
    await openEditor();
    await copy("shape");
    act(() => step("shape").blur());
    await keys(paste);
    await waitFor(() => expect(step("shape_2")).toHaveFocus());
  });

  it("move and go together, wire included, where two were copied", async () => {
    await openEditor([["fetch", "shape"]]);
    await copy("shape", "two");
    await keys(paste);
    await waitFor(() => expect(step("fetch_2")).toHaveFocus());
    const [fetchAt, shapeAt] = [at("fetch_2"), at("shape_2")];
    await keys("{ArrowDown}");
    expect([at("fetch"), at("shape")]).toEqual([[0, 0], [300, 0]]);
    expect([at("fetch_2"), at("shape_2")]).toEqual([[fetchAt[0], fetchAt[1] + 5], [shapeAt[0], shapeAt[1] + 5]]);

    await keys("{Delete}");
    expect(ids()).toEqual(["fetch", "shape", "file"]);
    expect(wires()).toEqual(["fetch-shape"]);
  });

  it("leave nothing for Delete to take once they are undone", async () => {
    useWorkflow.getState().startFromTemplate(useWorkflow.getState().workflowJson!, "any");
    await openEditor();
    await copy("shape");
    await keys(paste);
    await waitFor(() => expect(useWorkflow.getState().history.past).not.toHaveLength(0));
    await keys("{Control>}z{/Control}");
    expect(ids()).toEqual(["fetch", "shape", "file"]);
    await keys("{Delete}");
    expect(ids()).toEqual(["fetch", "shape", "file"]);
  });

  it("leave the focus where it is in the settings", async () => {
    await openEditor();
    await copy("shape");
    const close = await screen.findByRole("button", { name: /^Close/ });
    act(() => close.focus());
    await keys(paste);
    await waitFor(() => expect(selected()).toEqual(["shape_2"]));
    expect(close).toHaveFocus();
  });
});

describe("a wire the keyboard reaches", () => {
  const onto = async (id: string) => {
    for (let i = 0; i < 20 && document.activeElement !== wire(id); i++) await userEvent.tab({ shift: true });
    expect(wire(id)).toHaveFocus();
  };

  it.each([
    ["Tab", ""],
    ["an arrow key", "{ArrowDown}"],
    ["Enter and Escape", "{Enter}{Escape}"],
  ])("is what Delete removes, not the step left selected by %s", async (_, before) => {
    await openEditor([["fetch", "shape"], ["shape", "file"]]);
    act(() => step("fetch").focus());
    if (before) await userEvent.keyboard(before);
    await onto("shape-file");
    await userEvent.keyboard("{Delete}");

    expect(steps().map((n) => n.id)).toEqual(["fetch", "shape", "file"]);
    expect(wires()).toEqual(["fetch-shape"]);
  });

  it("is removed with the other wires selected with it", async () => {
    await openEditor([["fetch", "shape"], ["shape", "file"], ["fetch", "file"]]);
    act(() => step("fetch").focus());
    await onto("shape-file");
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await onto("fetch-shape");
    await userEvent.keyboard("{Control>}{Enter}{/Control}{Backspace}");

    expect(wires()).toEqual(["fetch-file"]);
    expect(steps()).toHaveLength(3);
  });

  it("is let go of by an arrow key, which has nothing to move there", async () => {
    await openEditor([["fetch", "shape"]]);
    act(() => step("fetch").focus());
    await onto("fetch-shape");
    await userEvent.keyboard("{ArrowDown}");

    expect(wire("fetch-shape")).not.toHaveClass("selected");
    expect([at("fetch"), at("shape")]).toEqual([[0, 0], [300, 0]]);
  });
});

describe("an edit on the canvas", () => {
  // A hidden step takes no focus, and drops the focus it has.
  it("never hides the steps it leaves alone while it redraws them", async () => {
    await openEditor();
    const seen: (string | null)[] = [];
    const watch = new MutationObserver((records) => seen.push(...records.map((r) => r.oldValue)));
    watch.observe(step("file"), { attributes: true, attributeFilter: ["style"], attributeOldValue: true });
    act(() => useWorkflow.getState().updateIrNode("fetch", { name: "Fetch orders" }));
    act(() => useWorkflow.getState().updateNodePositions({ shape: { x: 300, y: 40 } }));
    await waitFor(() => expect(step("shape").style.transform).toBe("translate(300px,40px)"));
    watch.disconnect();

    expect(seen.filter((style) => style?.includes("hidden"))).toEqual([]);
    expect(step("file").style.visibility).toBe("visible");
  });
});

describe("a step's settings by keyboard", () => {
  it.each([["Enter", "{Enter}"], ["Space", " "]])("%s opens them with focus inside, and Escape goes back to the step", async (_, key) => {
    await openEditor();
    act(() => step("shape").focus());
    await userEvent.keyboard(key);

    expect(settings()).toHaveFocus();
    expect(screen.getByRole("textbox", { name: "Step title" })).toHaveValue("shape");
    await userEvent.tab();
    expect(screen.getByRole("textbox", { name: "Step title" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");

    expect(settings()).toBeNull();
    await waitFor(() => expect(step("shape")).toHaveFocus());
  });

  it("Close goes back to the step, and the Enter that pressed it, still held, does not open it again", async () => {
    await openEditor();
    act(() => step("shape").focus());
    await userEvent.keyboard("{Enter}");
    act(() => screen.getByRole("button", { name: "Close inspector" }).focus());
    await userEvent.keyboard("{Enter}");

    await waitFor(() => expect(step("shape")).toHaveFocus());
    fireEvent.keyDown(step("shape"), { key: "Enter", repeat: true });
    expect(settings()).toBeNull();
  });

  it("Escape with focus still on a clicked step closes them and lets go of the step", async () => {
    await openEditor();
    fireEvent.click(step("shape"));
    act(() => step("shape").focus());
    expect(settings()).toBeInTheDocument();
    expect(step("shape")).toHaveFocus();
    await userEvent.keyboard("{Escape}");

    expect(settings()).toBeNull();
    await waitFor(() => expect(step("shape")).not.toHaveFocus());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(document.body).toHaveFocus();
    expect(selected()).toEqual([]);
  });

  it("Escape from a field of a clicked step's settings lets go of the step too", async () => {
    await openEditor();
    fireEvent.click(step("shape"));
    act(() => step("shape").focus());
    await userEvent.click(screen.getByRole("textbox", { name: "Step title" }));
    await userEvent.keyboard("{Escape}");

    expect(settings()).toBeNull();
    await waitFor(() => expect(selected()).toEqual([]));
    expect(step("shape")).not.toHaveFocus();
  });

  it("typing in a field stays in it: no key there opens, removes or moves a step", async () => {
    await openEditor();
    act(() => step("shape").focus());
    await userEvent.keyboard("{Enter}{Tab}{End} two{Enter}{Backspace}{ArrowLeft}{Delete}");

    expect(screen.getByRole("textbox", { name: "Step title" })).toHaveFocus();
    expect(steps().map((n) => n.id)).toEqual(["fetch", "shape", "file"]);
    expect(at("shape")).toEqual([300, 0]);
  });

  it("Delete with focus on the panel leaves the step it shows", async () => {
    await openEditor();
    act(() => step("shape").focus());
    await userEvent.keyboard("{Enter}");
    expect(settings()).toHaveFocus();
    await userEvent.keyboard("{Delete}{Backspace}");

    expect(steps().map((n) => n.id)).toEqual(["fetch", "shape", "file"]);
  });

  it("a shortcut's Enter opens nothing", async () => {
    await openEditor();
    act(() => step("shape").focus());
    fireEvent.keyDown(step("shape"), { key: "Enter", metaKey: true });

    expect(settings()).toBeNull();
  });
});
