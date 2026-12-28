import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import EditorRunButton from "@/components/EditorRunButton";
import { useStepSamples } from "@/store/useStepSamples";
import { sampleScopeOf, useWorkflow } from "@/store/useWorkflow";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  runWorkflowIr: vi.fn(),
  getRun: vi.fn(),
}));
vi.mock("@/lib/workflow-validation", () => ({ useMissingRequired: () => [] }));

const runWorkflowIr = vi.mocked(api.runWorkflowIr);
const getRun = vi.mocked(api.getRun);
const EVENT = { email: "ana@example.com" };
const EMPTY = "Started with an empty event. Paste a sample in the trigger to run with one.";

const open = (triggerType: string, steps: { id: string; name: string; node_type: string }[] = []) => {
  const nodes = [{ id: "start", name: "Start", node_type: triggerType, metadata: { trigger: true } }, ...steps];
  const onOpenStep = vi.fn();
  useWorkflow.setState({ workflowJson: { name: "Orders", nodes, edges: [] }, workflowId: "wf-1" });
  render(<EditorRunButton onOpenStep={onOpenStep} />);
  return onOpenStep;
};
const scope = () => sampleScopeOf(useWorkflow.getState());
const press = (name: string) => userEvent.click(screen.getByRole("button", { name }));
const sent = () => runWorkflowIr.mock.calls.map(([, start]) => start);
const said = () => screen.queryByText(/^Started with/)?.textContent;

beforeEach(() => {
  useStepSamples.getState().clear();
  runWorkflowIr.mockReset().mockResolvedValue({ run_id: "r", status: "completed", outputs: {} } as unknown as api.RunIrResult);
  getRun.mockReset();
});

describe("what Run and Dry run start with", () => {
  it.each(["orchestr:webhook", "orchestr:chat", "orchestr:tool_trigger", "gmail.gmail_new_email_received"])(
    "is the sample given to the trigger, and they say so: %s",
    async (type) => {
      open(type);
      act(() => useStepSamples.getState().setSample(scope(), "trigger", EVENT));
      expect(screen.getByRole("button", { name: "Run" })).toHaveAttribute("title", "Starts with your sample");
      await press("Run");
      expect(said()).toBe("Started with your sample.");
      await press("Dry run");
      expect(said()).toBe("Started with your sample.");
      expect(sent()).toEqual([EVENT, EVENT]);
    },
  );

  it("is an empty event without one, and they lead to the trigger", async () => {
    const onOpenStep = open("orchestr:webhook");
    expect(screen.getByRole("button", { name: "Run" })).toHaveAttribute("title", "Starts with an empty event");
    await press("Run");
    expect(said()).toBe(EMPTY);
    await press("the trigger");
    expect(onOpenStep).toHaveBeenCalledExactlyOnceWith("start");
    expect(sent()).toEqual([{}]);
  });

  it("is never the event of the person's last run by itself, which can be a customer's", async () => {
    open("orchestr:webhook");
    act(() => useStepSamples.getState().seedBackground(scope(), { trigger: EVENT }));
    await press("Run");
    await press("Dry run");
    expect(said()).toBe(EMPTY);
    expect(sent()).toEqual([{}, {}]);
  });

  it("is no longer the sample once that is cleared, nor one of another workflow", async () => {
    open("orchestr:webhook");
    act(() => useStepSamples.getState().setSample(scope(), "trigger", EVENT));
    act(() => useStepSamples.getState().clearSample("trigger"));
    act(() => useStepSamples.getState().seedBackground(scope(), { trigger: EVENT }));
    await press("Run");
    act(() => useStepSamples.getState().setSample("wf-2", "trigger", EVENT));
    await press("Run");
    expect(sent()).toEqual([{}, {}]);
  });

  it.each(["orchestr:trigger", "orchestr:schedule"])("is nothing where nothing is received, and nothing is said of it: %s", async (type) => {
    open(type);
    act(() => useStepSamples.getState().setSample(scope(), "trigger", EVENT));
    expect(screen.getByRole("button", { name: "Run" })).not.toHaveAttribute("title");
    await press("Run");
    expect(await screen.findByText("Completed")).toBeInTheDocument();
    expect(said()).toBeUndefined();
    expect(sent()).toEqual([undefined]);
  });

  it("is not said of a run that never started", async () => {
    open("orchestr:webhook");
    runWorkflowIr.mockRejectedValue(new api.ApiError("Too many runs", 429, "workspace_run_limit"));
    await press("Run");
    expect(await screen.findByText("Not started")).toBeInTheDocument();
    expect(said()).toBeUndefined();
  });
});

describe("a run that completed past a failed round of a loop", () => {
  const LOOP = { id: "each", name: "Each order", node_type: "orchestr:loop" };
  const round = (n: number, status: string) => ({ step_key: `each#${n}/send`, node_id: "send", status, continued: status === "error" });

  it("says how many rounds failed, and in which loop", async () => {
    getRun.mockResolvedValue({ steps: [round(0, "completed"), round(1, "error")], loop_names: { each: "Each order" } } as unknown as api.RunDetail);
    open("orchestr:trigger", [LOOP]);
    await press("Run");
    expect(await screen.findByText('Completed, but 1 round of "Each order" failed')).toBeInTheDocument();
    await press("Dry run");
    expect(await screen.findByText('Dry run complete, but 1 round of "Each order" failed')).toBeInTheDocument();
  });

  it("is plainly completed where none failed or nobody can tell, and asks nothing without a loop", async () => {
    getRun.mockResolvedValueOnce({ steps: [round(0, "completed")] } as unknown as api.RunDetail).mockRejectedValueOnce(new Error("offline"));
    open("orchestr:trigger", [LOOP]);
    await press("Run");
    expect(await screen.findByText("Completed")).toBeInTheDocument();
    await press("Run");
    expect(await screen.findByText("Completed")).toBeInTheDocument();
    expect(getRun).toHaveBeenCalledTimes(2);
    act(() => useWorkflow.setState({ workflowJson: { name: "Orders", nodes: [{ id: "start", node_type: "orchestr:trigger" }], edges: [] } }));
    await press("Run");
    expect(getRun).toHaveBeenCalledTimes(2);
  });
});
