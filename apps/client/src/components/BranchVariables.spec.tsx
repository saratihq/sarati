import { act, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { EnvironmentSummary } from "@/api/environments";
import * as variablesApi from "@/api/variables";
import type { Variable } from "@/api/variables";
import BranchVariables, { type WorkflowPlace } from "@/components/BranchVariables";

vi.mock("@/api/variables", async (importOriginal) => ({ ...(await importOriginal<typeof variablesApi>()), listVariables: vi.fn() }));

const listVariables = vi.mocked(variablesApi.listVariables);
const production = { id: "prod", name: "production", is_prod: true } as EnvironmentSummary;
const staging = { id: "stag", name: "staging", is_prod: false } as EnvironmentSummary;
const text = (name: string, over: Partial<Variable> = {}): Variable => ({ name, type: "text", default_value: null, values: {}, ...over });
const uses = (...names: string[]) => names.map((name, i) => ({ name, node_id: `n${i}`, node_name: `Step ${i}` }));
const show = (names: string[], place: Partial<WorkflowPlace> = {}, codeSteps: string[] = []) =>
  render(
    <BranchVariables
      diff={{ variables_added: uses(...names), code_steps_with_variables: codeSteps.map((name) => ({ node_id: name, node_name: name })) }}
      place={{ orgId: "o1", environments: [production, staging], liveIn: new Set(["staging"]), ...place }}
    />,
  );
const lines = () => screen.queryAllByText(/, so this can't go live/).map((line) => line.textContent);

beforeEach(() => void listVariables.mockReset());

it("lists each one once, by name, and only those it starts to use", async () => {
  listVariables.mockResolvedValue([text("channel", { values: { prod: "#a", stag: "#b" } }), text("desk", { values: { prod: "", stag: "x" } }), text("other")]);
  show(["desk", "channel", "desk"]);
  expect((await screen.findAllByRole("rowheader")).map((head) => head.textContent)).toEqual(["channeltext", "desktext"]);
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  expect(lines()).toEqual([]);
});

it("names all an environment lacks in one line, and a variable there isn't in its own", async () => {
  listVariables.mockResolvedValue([text("channel", { values: { stag: "#b" } }), text("desk")]);
  show(["channel", "desk", "nowhere"]);
  await screen.findByRole("table");
  expect(lines()).toEqual([
    "This workspace has no variable nowhere, so this can't go live until there is one. Add it in Variables",
    "production has no value for channel and desk, so this can't go live there until they are set. Set them in Variables",
    "staging has no value for desk, so this can't go live there until it is set. Set it in Variables",
  ]);
  for (const link of screen.getAllByRole("link")) {
    expect(link).toHaveAttribute("href", "/integrations?picker=0#variables");
    expect(link).toHaveAttribute("target", "_blank");
  }
});

it("shows the name of one there isn't, with no empty table", async () => {
  listVariables.mockResolvedValue([]);
  show(["channel"]);
  await waitFor(() => expect(lines()).toHaveLength(1));
  expect(screen.getByText("channel")).toBeInTheDocument();
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
});

it("shows the names alone, and says why, when the values can't be loaded; and the values once they can", async () => {
  listVariables.mockRejectedValueOnce(new Error("HTTP 500")).mockResolvedValue([text("channel", { default_value: "#a" })]);
  show(["channel"]);
  expect(await screen.findByText("Couldn't load their values.")).toBeInTheDocument();
  expect(screen.getByText("channel")).toBeInTheDocument();
  expect(lines()).toEqual([]);
  act(() => void window.dispatchEvent(new Event("focus")));
  expect(within(await screen.findByRole("table")).getAllByText("#a").length).toBeGreaterThan(0);
  expect(screen.queryByText("Couldn't load their values.")).not.toBeInTheDocument();
});

it("asks again when the person is back, and keeps what it shows if that fails", async () => {
  listVariables.mockResolvedValue([text("channel")]);
  show(["channel"], { liveIn: new Set() });
  await waitFor(() => expect(lines()).toHaveLength(1));
  listVariables.mockResolvedValue([text("channel", { values: { prod: "#a" } })]);
  act(() => void window.dispatchEvent(new Event("focus")));
  await waitFor(() => expect(lines()).toEqual([]));
  listVariables.mockRejectedValue(new Error("HTTP 500"));
  await act(async () => void window.dispatchEvent(new Event("focus")));
  expect(screen.getByRole("table")).toBeInTheDocument();
});

it("shows the names alone where the workflow's workspace isn't known, and asks for nobody else's values", () => {
  show(["channel"], { orgId: null });
  expect(screen.getByText("channel")).toBeInTheDocument();
  expect(listVariables).not.toHaveBeenCalled();
});

it("names its Code steps, whose variables it can't list, beside those it starts to use and without any", async () => {
  listVariables.mockResolvedValue([text("channel", { values: { prod: "#a", stag: "#b" } })]);
  const { unmount } = show(["channel"], {}, ["Sum"]);
  await screen.findByRole("table");
  expect(screen.getByText('Code steps aren\'t checked. "Sum" reads variables, and fails where one has no value.')).toBeInTheDocument();
  unmount();

  listVariables.mockClear();
  show([], {}, ["Sum", "Total", "Tax", "Round", "Sort"]);
  expect(screen.getByText('Code steps aren\'t checked. "Sum", "Total", "Tax" and 2 more read variables, and fail where one has no value.')).toBeInTheDocument();
  expect(screen.queryByText("Variables this branch starts to use")).not.toBeInTheDocument();
  expect(listVariables).not.toHaveBeenCalled();
});

it("shows nothing for a branch that starts to use none and has no such Code step", () => {
  expect(show([]).container).toBeEmptyDOMElement();
});
