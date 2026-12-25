import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import EnvironmentsRail from "@/components/EnvironmentsRail";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listVersions: vi.fn(),
}));

const listVersions = vi.mocked(api.listVersions);

const v1: api.WorkflowVersionSummary = { id: "v1", version_number: 1, workflow_json: { nodes: [] } };

beforeEach(() => {
  listVersions.mockReset();
});

describe("EnvironmentsRail", () => {
  it("says a never-published workflow is not live, and offers to publish it", async () => {
    listVersions.mockResolvedValue({ workflow_id: "wf", active_version_id: null, env_pointers: [], versions: [v1] });
    const onRequestPublish = vi.fn();
    render(<EnvironmentsRail workflowId="wf" refreshKey={0} onRequestPublish={onRequestPublish} />);

    expect(await screen.findByText("Not live yet")).toBeInTheDocument();
    expect(screen.queryByText("Live on Sarati")).not.toBeInTheDocument();
    expect(screen.getByText("latest on main: v1")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /Publish/ }));
    expect(onRequestPublish).toHaveBeenCalledTimes(1);
  });

  it("names the live version when production runs main's head", async () => {
    listVersions.mockResolvedValue({ workflow_id: "wf", active_version_id: "v1", env_pointers: [], versions: [v1] });
    render(<EnvironmentsRail workflowId="wf" refreshKey={0} onRequestPublish={vi.fn()} />);

    expect(await screen.findByText("Live on Sarati")).toBeInTheDocument();
    expect(screen.getByText("v1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Publish/ })).not.toBeInTheDocument();
  });

  it("says a switched-off workflow is Off, and which version comes back in each environment", async () => {
    const pointer = (environment: string) => ({ environment, version_id: "v1", version_number: 1 });
    listVersions.mockResolvedValue({ workflow_id: "wf", active_version_id: "v1", env_pointers: [pointer("production")], versions: [v1] });
    const { rerender } = render(<EnvironmentsRail workflowId="wf" refreshKey={0} off />);
    expect(await screen.findByText("Off")).toBeInTheDocument();
    expect(screen.getByText("v1").parentElement).toHaveTextContent("Offv1comes back when you switch it on");
    expect(screen.queryByText("Live on Sarati")).not.toBeInTheDocument();

    listVersions.mockResolvedValue({
      workflow_id: "wf",
      active_version_id: "v1",
      env_pointers: [pointer("production"), pointer("staging")],
      versions: [v1],
    });
    rerender(<EnvironmentsRail workflowId="wf" refreshKey={1} off />);
    expect(await screen.findByText("These come back when you switch it on")).toBeInTheDocument();
    expect(screen.queryByText("runs")).not.toBeInTheDocument();
  });

  it("claims neither live nor not-live when the versions can't be loaded", async () => {
    listVersions.mockRejectedValue(new Error("offline"));
    render(<EnvironmentsRail workflowId="wf" refreshKey={0} />);

    expect(await screen.findByText(/Couldn't load what runs/)).toBeInTheDocument();
    expect(screen.queryByText("Live on Sarati")).not.toBeInTheDocument();
    expect(screen.queryByText("Not live yet")).not.toBeInTheDocument();
  });

  it("loads what runs with Retry, tells the page of it, and keeps the focus there", async () => {
    listVersions.mockRejectedValueOnce(new Error("offline"));
    listVersions.mockResolvedValue({ workflow_id: "wf", active_version_id: "v1", env_pointers: [], versions: [v1] });
    const onRetry = vi.fn();
    render(<EnvironmentsRail workflowId="wf" refreshKey={0} onRetry={onRetry} />);

    (await screen.findByRole("button", { name: "Retry" })).focus();
    await userEvent.keyboard("{Enter}");

    const live = await screen.findByText("Live on Sarati");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(onRetry).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(document.activeElement).toContainElement(live);
  });

  it("shows what the last workflow asked for runs, not a late answer for the one before", async () => {
    let answerFirst: (res: Awaited<ReturnType<typeof api.listVersions>>) => void = () => {};
    listVersions.mockReturnValueOnce(new Promise((resolve) => { answerFirst = resolve; }));
    listVersions.mockResolvedValue({ workflow_id: "wf-2", active_version_id: null, env_pointers: [], versions: [v1] });
    const { rerender } = render(<EnvironmentsRail workflowId="wf" refreshKey={0} />);
    rerender(<EnvironmentsRail workflowId="wf-2" refreshKey={0} />);
    await screen.findByText("Not live yet");
    await act(async () => answerFirst({ workflow_id: "wf", active_version_id: "v1", env_pointers: [], versions: [v1] }));
    expect(screen.getByText("Not live yet")).toBeInTheDocument();
  });
});
