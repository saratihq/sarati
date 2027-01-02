import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/lib/useCanvasWorkspace", () => ({ useCanvasWorkspace: () => null }));

const open = (parameters: Record<string, unknown>) => {
  const trigger = { id: "trigger", name: "Trigger", node_type: "orchestr:schedule", parameters, metadata: { trigger: true } };
  const doc = { name: "Daily bread", nodes: [trigger], edges: [] };
  useWorkflow.setState({ workflowId: null, workflowJson: doc, workflowIr: structuredClone(doc) });
  return render(<IrNodeInspector nodeId="trigger" onClose={() => {}} />);
};
const saved = () => (useWorkflow.getState().workflowJson as { nodes: Array<{ parameters: unknown }> }).nodes[0].parameters;
const repeats = () => screen.getByRole("combobox", { name: "Repeats" });
const time = () => screen.getByLabelText("Time");
const day = (name: string) => within(screen.getByRole("group", { name: "Days" })).getByRole("button", { name });
const pressed = () =>
  within(screen.getByRole("group", { name: "Days" }))
    .getAllByRole("button", { pressed: true })
    .map((button) => button.getAttribute("aria-label"));

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  vi.spyOn(api, "listConnections").mockResolvedValue({ connections: [] });
});

describe("IrNodeInspector: a schedule without writing a cron", () => {
  it("offers four ways to repeat, the cron last", () => {
    open({ interval_minutes: 15 });

    expect(within(repeats()).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Every few minutes",
      "Every day at",
      "Every week on",
      "On a cron schedule",
    ]);
  });

  it("says that a time is kept when the clocks change only where they do", async () => {
    open({ cron: "0 9 * * *", timezone: "Asia/Dubai" });
    expect(screen.queryByText(/clocks change/)).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText("Timezone"), "Europe/London");
    expect(screen.getByText("Keeps this time when the clocks change.")).toBeInTheDocument();
    expect(screen.getByText("It runs by itself once this version is live.")).toBeInTheDocument();
  });

  it("writes a cron for every day at a time, in the browser's zone", async () => {
    open({ interval_minutes: 15 });
    await userEvent.selectOptions(repeats(), "Every day at");
    expect(saved()).toEqual({ cron: "0 9 * * *", timezone: "UTC" });

    fireEvent.change(time(), { target: { value: "07:30" } });
    expect(saved()).toEqual({ cron: "30 7 * * *", timezone: "UTC" });
    expect(screen.queryByLabelText("Cron expression")).toBeNull();
  });

  it("writes a cron for the days of a week, and keeps the time and the zone between the choices", async () => {
    open({ cron: "30 7 * * *", timezone: "Asia/Dubai" });
    await userEvent.selectOptions(repeats(), "Every week on");
    expect(saved()).toEqual({ cron: "30 7 * * 1", timezone: "Asia/Dubai" });

    for (const name of ["Tuesday", "Wednesday"]) await userEvent.click(day(name));
    expect(saved()).toEqual({ cron: "30 7 * * 1-3", timezone: "Asia/Dubai" });
    await userEvent.click(day("Tuesday"));
    expect(saved()).toEqual({ cron: "30 7 * * 1,3", timezone: "Asia/Dubai" });

    await userEvent.selectOptions(repeats(), "Every day at");
    expect(saved()).toEqual({ cron: "30 7 * * *", timezone: "Asia/Dubai" });
  });

  it("keeps the days of a week on the way through every day and every few minutes", async () => {
    open({ cron: "0 9 * * 1,3,5", timezone: "Asia/Dubai" });
    await userEvent.selectOptions(repeats(), "Every day at");
    expect(saved()).toEqual({ cron: "0 9 * * *", timezone: "Asia/Dubai" });
    await userEvent.selectOptions(repeats(), "Every week on");
    expect(saved()).toEqual({ cron: "0 9 * * 1,3,5", timezone: "Asia/Dubai" });

    await userEvent.selectOptions(repeats(), "Every few minutes");
    await userEvent.selectOptions(repeats(), "Every day at");
    await userEvent.selectOptions(repeats(), "Every week on");
    expect(saved()).toMatchObject({ cron: "0 9 * * 1,3,5" });
  });

  it("always keeps one day, and stays a week with all seven", async () => {
    open({ cron: "0 9 * * 1", timezone: "UTC" });
    await userEvent.click(day("Monday"));
    expect(saved()).toEqual({ cron: "0 9 * * 1", timezone: "UTC" });
    expect(day("Monday")).toHaveAttribute("aria-disabled", "true");

    for (const name of ["Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]) await userEvent.click(day(name));
    expect(saved()).toEqual({ cron: "0 9 * * 0-6", timezone: "UTC" });
    expect(repeats()).toHaveValue("weekly");
  });

  it("opens a cron that fits as it, changing nothing, and any other as a cron", () => {
    const daily = { cron: "0 9 * * *", timezone: "UTC" };
    const { unmount } = open(daily);
    expect(repeats()).toHaveValue("daily");
    expect(time()).toHaveValue("09:00");
    expect(saved()).toEqual(daily);
    unmount();

    const weekdays = open({ cron: "0 9 * * 1-5" });
    expect(repeats()).toHaveValue("weekly");
    expect(pressed()).toEqual(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]);
    expect(saved()).toEqual({ cron: "0 9 * * 1-5" });
    weekdays.unmount();

    open({ cron: "0 9 1 * *", timezone: "UTC" });
    expect(repeats()).toHaveValue("cron");
    expect(screen.getByLabelText("Cron expression")).toHaveValue("0 9 1 * *");
  });

  it("stays a cron field while one is typed that would fit another choice", async () => {
    open({ cron: "0 9 1 * *", timezone: "UTC" });
    fireEvent.change(screen.getByLabelText("Cron expression"), { target: { value: "0 9 * * *" } });
    expect(repeats()).toHaveValue("cron");

    await userEvent.selectOptions(repeats(), "Every day at");
    await userEvent.selectOptions(repeats(), "On a cron schedule");
    expect(screen.getByLabelText("Cron expression")).toHaveValue("0 9 * * *");
    expect(saved()).toEqual({ cron: "0 9 * * *", timezone: "UTC" });
  });

  it("keeps the time while it is being typed over, and the minutes for the way back", async () => {
    open({ interval_minutes: 20 });
    await userEvent.selectOptions(repeats(), "Every day at");
    fireEvent.change(time(), { target: { value: "" } });
    expect(saved()).toEqual({ cron: "0 9 * * *", timezone: "UTC" });

    await userEvent.selectOptions(repeats(), "Every few minutes");
    expect(saved()).toEqual({ interval_minutes: 20 });
  });
});
