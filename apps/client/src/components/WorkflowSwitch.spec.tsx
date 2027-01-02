import { useState } from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import WorkflowSwitch from "@/components/WorkflowSwitch";
import { toast } from "@/lib/toast";

vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getSwitchOffEffects: vi.fn(),
  switchWorkflow: vi.fn(),
}));

type Turned = Awaited<ReturnType<typeof api.switchWorkflow>>;
const OFF: Turned = { off_since: "2026-12-25T11:52:00.000Z", off_by: "Nina Vale", off_made_by: null, can_switch: true, triggers: [] };
const ON: Turned = { off_since: null, off_by: null, off_made_by: null, can_switch: true, triggers: [] };

function Header({ off = false, allowed = true }: { off?: boolean; allowed?: boolean }) {
  const [since, setSince] = useState(off ? OFF.off_since : null);
  return (
    <WorkflowSwitch
      workflowId="wf-1"
      workflowName="Daily bread order"
      offSince={since}
      allowed={allowed}
      onTurned={(view) => setSince(view.off_since)}
    />
  );
}

const control = () => screen.getByRole("switch", { name: "Workflow on or off" });
const question = () => screen.findByRole("dialog", { name: "Switch off Daily bread order?" });
const button = (dialog: HTMLElement, name: string) => within(dialog).getByRole("button", { name });

beforeEach(() => {
  vi.mocked(api.getSwitchOffEffects).mockReset().mockResolvedValue({ runs_under_way: 0, waiting_events: 0, callers: [] });
  vi.mocked(api.switchWorkflow).mockReset().mockResolvedValue(OFF);
});

describe("WorkflowSwitch", () => {
  it("asks before it switches off, with focus on Cancel, and Cancel changes nothing", async () => {
    render(<Header />);
    expect(control()).toBeChecked();
    await userEvent.click(control());
    const dialog = await question();
    expect(dialog).toHaveTextContent(
      "Nothing starts it until you switch it on again. What it misses isn't run later. You can still run it by hand.",
    );
    expect(dialog).not.toHaveTextContent(/under way|waiting|call/);
    expect(button(dialog, "Cancel")).toHaveFocus();

    await userEvent.click(button(dialog, "Cancel"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(control()).toBeChecked();
    expect(control()).toHaveFocus();
    expect(api.switchWorkflow).not.toHaveBeenCalled();
  });

  it("switches off once confirmed, says so, and gives focus back to the switch", async () => {
    render(<Header />);
    await userEvent.click(screen.getByText("On"));
    await userEvent.click(button(await question(), "Switch off"));

    expect(api.switchWorkflow).toHaveBeenCalledExactlyOnceWith("wf-1", false);
    expect(control()).not.toBeChecked();
    expect(screen.getByText("Off")).toBeInTheDocument();
    expect(control()).toHaveFocus();
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Daily bread order is switched off");
  });

  it.each([
    [{ runs_under_way: 1, waiting_events: 1 }, "1 event is waiting to start a run. It is thrown away.", "1 run is under way and will finish."],
    [
      { runs_under_way: 2, waiting_events: 1200 },
      "1,200 events are waiting to start runs. They are thrown away.",
      "2 runs are under way and will finish.",
    ],
  ])("counts what it leaves running and what it throws away: %o", async (effects, waiting, running) => {
    vi.mocked(api.getSwitchOffEffects).mockResolvedValue({ ...effects, callers: [] });
    render(<Header />);
    await userEvent.click(control());
    const dialog = await question();
    expect(dialog).toHaveTextContent(waiting);
    expect(dialog).toHaveTextContent(running);
    expect(within(dialog).getByRole("link", { name: "See runs" })).toHaveAttribute("href", "/workflows/wf-1/runs");
  });

  it.each([
    [["Order paid"], `"Order paid" calls this workflow and fails there while it's off.`],
    [["Order paid", "Monthly clients"], `"Order paid" and "Monthly clients" call this workflow and fail there while it's off.`],
    [["Order paid", "Monthly clients", "c", "d", "e"], `"Order paid", "Monthly clients" and 3 more call this workflow and fail there while it's off.`],
  ])("names the workflows that call it: %j", async (names, sentence) => {
    const callers = names.map((workflow_name) => ({ workflow_id: workflow_name, workflow_name }));
    vi.mocked(api.getSwitchOffEffects).mockResolvedValue({ runs_under_way: 0, waiting_events: 0, callers });
    render(<Header />);
    await userEvent.click(control());
    expect(within(await question()).getByText(sentence)).toBeInTheDocument();
  });

  it("holds the question open with the reason when it can't be switched off, or when what it leaves can't be counted", async () => {
    vi.mocked(api.getSwitchOffEffects).mockRejectedValueOnce(new Error("offline"));
    render(<Header />);
    await userEvent.click(control());
    expect(toast.error).toHaveBeenLastCalledWith("Couldn't switch off Daily bread order", "offline");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    vi.mocked(api.switchWorkflow).mockRejectedValueOnce(new Error("Service unavailable"));
    await userEvent.click(control());
    const dialog = await question();
    await userEvent.click(button(dialog, "Switch off"));
    expect(toast.error).toHaveBeenLastCalledWith("Couldn't switch off Daily bread order", "Service unavailable");
    expect(dialog).toBeInTheDocument();
    expect(control()).toBeChecked();
  });

  it("switches on at once, taking one press while it runs", async () => {
    const answer = Promise.withResolvers<Turned>();
    vi.mocked(api.switchWorkflow).mockReturnValue(answer.promise);
    render(<Header off />);
    expect(control()).not.toBeChecked();
    await userEvent.click(control());
    await userEvent.click(control());
    expect(control()).toHaveAttribute("aria-busy", "true");
    expect(api.switchWorkflow).toHaveBeenCalledExactlyOnceWith("wf-1", true);

    await act(async () => answer.resolve(ON));
    expect(control()).toBeChecked();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(api.getSwitchOffEffects).not.toHaveBeenCalled();
  });

  const listening = {
    environment: "production",
    active: true,
    listening: true,
    held_back_by_slot: false,
    last_error: null,
    trouble: null,
  } as api.TriggerActivationHealth;
  it.each<[string, Turned["triggers"], string]>([
    ["listens", [listening], "Its trigger starts runs again."],
    ["is still being set up", null, "Its trigger is still being set up."],
    ["is none to set up", [], "It can be called again."],
  ])("says what starts it from now on when its trigger %s", async (_, triggers, note) => {
    vi.mocked(api.switchWorkflow).mockResolvedValue({ ...ON, triggers });
    render(<Header off />);
    await userEvent.click(control());
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Daily bread order is switched on", note);
  });

  it("warns, never claims it works again, when its trigger isn't listening", async () => {
    const deaf = { ...listening, listening: false, last_error: "HTTP 404", trouble: { kind: "not_listening", fix: "trigger" } };
    vi.mocked(api.switchWorkflow).mockResolvedValue({ ...ON, triggers: [deaf as api.TriggerActivationHealth] });
    render(<Header off />);
    await userEvent.click(control());
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith("Daily bread order is switched on, but its trigger isn't listening", "HTTP 404");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("shows how it stands to whoever may not switch it, says who may, and takes no press", async () => {
    render(<Header allowed={false} />);
    expect(control()).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("tooltip")).toHaveTextContent("Only owners and admins can switch a workflow on or off");
    await userEvent.click(control());
    expect(api.getSwitchOffEffects).not.toHaveBeenCalled();
    expect(control()).toBeChecked();
  });
});
