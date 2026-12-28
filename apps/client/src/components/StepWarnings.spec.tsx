import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReactFlowProvider, type NodeProps } from "@xyflow/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SaveWarning } from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { WarningsInHeader } from "@/components/StepWarnings";
import WorkflowNode from "@/components/WorkflowNode";
import { NO_WARNINGS, tellWarnings, useStepWarnings } from "@/store/useStepWarnings";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: async () => null }));

const FAILS = 'If "Get price" fails, "Is it dear" fails too.';
const WAITS = '"Send mail" waits for "Tell Ana", also when nothing fails.';
const missing: SaveWarning = { code: "reads_failed_step", message: FAILS, node_id: "dear" };
const waits: SaveWarning = { code: "waits_when_nothing_fails", message: WAITS, node_id: "mail" };
const unread: SaveWarning = { code: "broken_reference", message: "It uses {{gone.x}}.", node_id: "dear" };

const step = (id: string, name: string) => ({ id, name, node_type: "text.concat", type_version: 1, parameters: {}, position: { x: 0, y: 0 }, metadata: {} });
const nodes = [step("price", "Get price"), step("dear", "Is it dear"), step("mail", "Send mail"), step("log", "Write it all down in the log")];

beforeEach(() => {
  useStepWarnings.setState(NO_WARNINGS);
  const doc = { version: "1", name: "Flour", nodes, edges: [] };
  useWorkflow.setState({ workflowJson: doc, workflowIr: doc });
});

describe("the header's line about warnings", () => {
  const line = () => screen.queryByRole("button");

  it.each([
    ["one", [missing], "1 warning: Is it dear"],
    ["two at one step", [missing, unread], "2 warnings: Is it dear"],
    ["one each at two, in the document's order", [waits, missing], "2 warnings: Is it dear, Send mail"],
    ["more than two steps", [waits, missing, { ...missing, node_id: "log" }], "3 warnings"],
    ["a long step name", [{ ...missing, node_id: "log" }], "1 warning: Write it all down i…"],
  ])("says %s", (_, warnings, text) => {
    render(<WarningsInHeader onOpen={() => {}} />);
    act(() => tellWarnings("doc", warnings));
    expect(line()).toHaveAccessibleName(text);
  });

  it("is not there without any, nor for a step that was deleted since", () => {
    render(<WarningsInHeader onOpen={() => {}} />);
    expect(line()).toBeNull();
    act(() => tellWarnings("doc", [{ ...missing, node_id: "deleted" }]));
    expect(line()).toBeNull();
  });

  it("opens the first step with one, and says on hover what they are", async () => {
    const onOpen = vi.fn();
    act(() => tellWarnings("doc", [waits, missing]));
    render(<WarningsInHeader onOpen={onOpen} />);
    expect(line()!.title).toBe(`${WAITS}\n${FAILS}`);
    await userEvent.click(line()!);
    expect(onOpen.mock.calls).toEqual([["dear"]]);
  });

  it("keeps a long list on hover short", () => {
    act(() => tellWarnings("doc", [...Array.from({ length: 7 }, () => missing), { code: "and_more", message: "And 40 more." }]));
    render(<WarningsInHeader onOpen={() => {}} />);
    expect(line()).toHaveTextContent("47 warnings: Is it dear");
    expect(line()!.title.split("\n")).toEqual([...Array(5).fill(FAILS), "And 42 more."]);
  });
});

describe("a step with a warning", () => {
  const card = (inDiffMode = false) => {
    const data = { label: "Is it dear", color: "", category: "action", nodeType: "text.concat", parameters: {}, staticEntrance: true, inDiffMode };
    return (
      <ReactFlowProvider>
        <WorkflowNode {...({ id: "dear", data, selected: false } as unknown as NodeProps)} />
      </ReactFlowProvider>
    );
  };

  it("has a label under its card, whose press reaches the card", async () => {
    const onCard = vi.fn();
    render(<div onClick={onCard}>{card()}</div>);
    expect(screen.queryByTestId("node-warning")).toBeNull();
    act(() => tellWarnings("doc", [missing, unread, waits]));
    const label = screen.getByTestId("node-warning");
    expect(label).toHaveTextContent(/^Value may be missing \+1$/);
    expect(label.title).toBe(`${FAILS}\nIt uses {{gone.x}}.`);
    await userEvent.click(label);
    expect(onCard).toHaveBeenCalledOnce();
  });

  it("has none in a comparison of two versions", () => {
    tellWarnings("doc", [missing]);
    render(card(true));
    expect(screen.queryByTestId("node-warning")).toBeNull();
  });

  it("says each whole on top of its settings, and nothing of another step's", async () => {
    tellWarnings("doc", [missing, waits, unread]);
    render(<IrNodeInspector nodeId="dear" onClose={() => {}} />);
    const list = await screen.findByRole("list", { name: "Warnings" });
    expect([...list.children].map((item) => item.textContent)).toEqual([FAILS, "It uses {{gone.x}}."]);
  });

  describe("while a field of it is typed in", () => {
    const field = () => screen.getByRole("textbox", { name: "Items" });
    const list = () => screen.queryByRole("list", { name: "Warnings" });
    const comes = () => act(() => tellWarnings("doc", [missing]));
    const nextTask = () => act(() => new Promise((done) => setTimeout(done)));
    beforeEach(async () => {
      useWorkflow.setState({ workflowJson: { version: "1", name: "Flour", nodes: [{ ...step("dear", "Is it dear"), node_type: "orchestr:loop", parameters: { mode: "each", items: "" } }], edges: [] } });
      render(<IrNodeInspector nodeId="dear" onClose={() => {}} />);
      act(() => field().focus());
      comes();
    });

    it("comes once the field is left, not before, and then goes in the same way", () => {
      expect(list()).toBeNull();
      act(() => field().blur());
      expect(list()).toHaveTextContent(FAILS);

      act(() => field().focus());
      act(() => tellWarnings("doc", []));
      expect(list()).toHaveTextContent(FAILS);
      act(() => field().blur());
      expect(list()).toBeNull();
    });

    it("waits for the click that left the field, so that what is pressed stays under the pointer", async () => {
      fireEvent.pointerDown(document.body);
      act(() => field().blur());
      expect(list()).toBeNull();
      fireEvent.pointerUp(document.body);
      expect(list()).toBeNull();
      await nextTask();
      expect(list()).toHaveTextContent(FAILS);
    });
  });
});
