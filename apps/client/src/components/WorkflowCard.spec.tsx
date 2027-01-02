import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { TriggerActivationHealth, TriggerTrouble, WorkflowSummary } from "@/api/client";
import WorkflowCard from "@/components/WorkflowCard";

const activation = (over: Partial<TriggerActivationHealth>): TriggerActivationHealth => ({
  environment: "production",
  environment_id: "env-production",
  trigger_type: "rss.new-item",
  kind: "polling",
  active: true,
  held_back_by_slot: false,
  listening: true,
  status: "ok",
  last_polled_at: null,
  last_error: null,
  last_refused_at: null,
  more_waiting: false,
  left_out: null,
  updated_at: null,
  trouble: null,
  ...over,
});

const trouble = (kind: TriggerTrouble["kind"]): TriggerTrouble => ({ kind, fix: "trigger", since: null, since_at_least: false, lasting: false });

const list = (over: Partial<WorkflowSummary>) =>
  render(
    <WorkflowCard
      workflow={{ id: "wf-1", name: "New posts", active: true, node_count: 2, node_types: [], ...over }}
    />,
  );

describe("WorkflowCard", () => {
  it("is one link, by the workflow's name, and has no button", () => {
    list({});
    expect(screen.getByRole("link", { name: "New posts" })).toHaveAttribute("href", "/workflows/wf-1/overview");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    ["Not listening", { listening: false, status: "error", last_error: "HTTP 404", trouble: trouble("not_listening") }],
    ["Live, but its trigger is failing", { status: "error", last_error: "HTTP 500", trouble: trouble("failing") }],
    [
      "Live, but its calls are refused",
      {
        kind: "webhook",
        status: "error",
        last_error: "Workflow can't run",
        last_refused_at: "2026-12-23T05:00:00.000Z",
        trouble: trouble("refusing"),
      },
    ],
  ] as Array<[string, Partial<TriggerActivationHealth>]>)("says %s in the trigger card's words, never Active", (words, over) => {
    list({ triggers: [activation(over)] });
    expect(screen.getByText(words)).toBeTruthy();
    expect(screen.queryByText("Active")).toBeNull();
  });

  it("says Active for one whose trigger listens and for one without a trigger to set up", () => {
    list({ triggers: [activation({})] });
    list({ triggers: [] });
    expect(screen.getAllByText("Active")).toHaveLength(2);
  });

  it("counts steps, and says what its time is of", () => {
    list({ node_count: 1, created_at: new Date(Date.now() - 3 * 86_400_000).toISOString() });
    expect(screen.getByText("1 step")).toBeTruthy();
    expect(screen.getByText("created 3d ago")).toBeTruthy();
  });

  it("says Not live yet for one with nothing live in production, whatever its triggers elsewhere do", () => {
    list({ active: false, triggers: [activation({ environment: "staging", listening: false })] });
    expect(screen.getByText("Not live yet")).toBeTruthy();
  });

  it.each([true, false])("says Off for a switched-off one before anything else, live in production: %s", (active) => {
    list({ active, off_since: "2026-12-25T11:52:00.000Z", triggers: [activation({ listening: false, trouble: trouble("not_listening") })] });
    expect(screen.getByText("Off")).toBeTruthy();
    expect(screen.queryByText(/Active|listening|Not live/)).toBeNull();
  });
});
