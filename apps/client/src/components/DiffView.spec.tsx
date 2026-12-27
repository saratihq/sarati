import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DiffEntry, DiffResponse } from "@/api/client";
import * as api from "@/api/client";
import DiffView from "@/components/DiffView";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getVersionDiff: vi.fn(),
}));

const getVersionDiff = vi.mocked(api.getVersionDiff);

const entry = (over: Partial<DiffEntry> = {}): DiffEntry =>
  ({
    operation: "modify_node",
    target_id: "code",
    target_name: "Code",
    path: "parameters.code",
    old_value: "before",
    new_value: "after",
    ...over,
  }) as DiffEntry;

const response = (over: Partial<DiffResponse> = {}): DiffResponse =>
  ({
    from_version: 1,
    to_version: 2,
    entries: [entry()],
    renames: [],
    ...over,
  }) as DiffResponse;

const renderDiff = (props: Partial<React.ComponentProps<typeof DiffView>> = {}) =>
  render(<DiffView workflowId="wf" fromVersion={1} toVersion={2} {...props} />);

beforeEach(() => {
  getVersionDiff.mockResolvedValue(response());
});

describe("DiffView", () => {
  it("renders a field-level change as the field's name, its path on hover, with the old and new values", async () => {
    renderDiff();
    expect(await screen.findByText("Code", { selector: "[title]" })).toHaveAttribute("title", "parameters.code");
    expect(screen.getByText("before")).toBeInTheDocument();
    expect(screen.getByText("after")).toBeInTheDocument();
    expect(screen.getByText("changed")).toBeInTheDocument();
  });

  it("says in words how a workflow starts now, never the type it is saved under", async () => {
    getVersionDiff.mockResolvedValue(
      response({ entries: [entry({ path: "node_type", target_name: "Start", old_value: "orchestr:trigger", new_value: "orchestr:webhook" })] }),
    );
    const { container } = renderDiff();
    expect(await screen.findByText("Trigger")).toBeInTheDocument();
    expect(screen.getByText("Manual start")).toBeInTheDocument();
    expect(screen.getByText("Webhook")).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/node_type|orchestr:/);
  });

  describe("on a schedule", () => {
    const change = (field: string, old_value?: unknown, new_value?: unknown) =>
      entry({ target_id: "at", target_name: "Schedule trigger", path: `parameters.${field}`, old_value, new_value });
    const shown = async (...entries: DiffEntry[]) => {
      getVersionDiff.mockResolvedValue(response({ entries }));
      const { container } = renderDiff();
      await screen.findByText("Schedule trigger");
      return container;
    };

    it.each([
      [
        "from minutes to a time",
        [change("interval_minutes", 1), change("cron", undefined, "0 9 * * *"), change("timezone", undefined, "Asia/Dubai")],
        ["Every minute", "Every day at 9:00 AM, Asia/Dubai"],
      ],
      ["to other days, its timezone staying", [change("cron", "0 9 * * *", "0 9 * * 1,3,5")], ["Every day at 9:00 AM", "Every Monday, Wednesday and Friday at 9:00 AM"]],
      ["to another time and out of UTC", [change("cron", "0 9 * * *", "0 7 1 * *"), change("timezone", undefined, "Asia/Dubai")], ["Every day at 9:00 AM, UTC", "On the cron schedule 0 7 1 * *, Asia/Dubai"]],
    ])("says it in words as one change, %s", async (_, entries, [before, after]) => {
      const container = await shown(...entries);
      expect(container).toHaveTextContent("1 change —");
      expect(container).toHaveTextContent(`changedSchedule${before} ${after}`);
      expect(container).not.toHaveTextContent("parameters.");
    });

    it.each([
      ["reads the same in words", [change("cron", "0 9 * * *", "0 9 * * 0-6")], "Cron0 9 * * * 0 9 * * 0-6"],
      ["is its timezone alone", [change("timezone", "Asia/Dubai", "Europe/London")], "TimezoneAsia/Dubai Europe/London"],
      ["isn't one words can say", [change("interval_minutes", 5, "{{$json.every}}")], "Interval Minutes5 {{$json.every}}"],
    ])("names the field and leaves its values as they are written where it %s", async (_, entries, row) => {
      expect(await shown(...entries)).toHaveTextContent(`changed${row}`);
    });

    it("leaves the step's other changes beside it", async () => {
      const container = await shown(change("cron", "0 9 * * *", "0 7 * * *"), change("note", "a", "b"));
      expect(container).toHaveTextContent("2 changes —");
      expect(container).toHaveTextContent("Notea b");
    });
  });

  it("shows a connection as the two steps it joins, with no data under it", async () => {
    const edge = { id: "e1", source_node_id: "stock", source_port: 1, target_node_id: "notify", target_port: 0, port_type: "main" };
    const connection = { path: null, old_value: null, new_value: edge, target_id: "e1", target_name: "Check stock (output 2) → Notify" };
    getVersionDiff.mockResolvedValue(
      response({
        entries: [
          entry({ ...connection, operation: "add_edge" }),
          entry({ ...connection, operation: "remove_edge", target_id: "e2", target_name: "Check stock → Email", old_value: edge, new_value: null }),
        ],
      }),
    );
    const { container } = renderDiff();
    expect(await screen.findByText("Check stock (output 2) → Notify")).toBeInTheDocument();
    expect(screen.getByText("Check stock → Email")).toBeInTheDocument();
    expect(screen.getByText("connection added")).toBeInTheDocument();
    expect(screen.getByText("connection removed")).toBeInTheDocument();
    expect(container).toHaveTextContent("2 changes");
    expect(container).not.toHaveTextContent(/source|e1|e2|not set/);
  });

  it("keeps two steps of one name apart, their connections and their changes, and says which is which", async () => {
    const to = (target_node_id: string) => ({ source_node_id: "stock", source_port: 0, target_node_id, target_port: 0, port_type: "main" });
    const connection = { path: null, old_value: null, new_value: null, target_name: "Check stock → Send email", name_shared: true };
    const email = { target_name: "Send email", path: "parameters.to", name_shared: true };
    getVersionDiff.mockResolvedValue(
      response({
        entries: [
          entry({ ...email, target_id: "mail-1", new_value: "ana" }),
          entry({ ...email, target_id: "mail-2", new_value: "ben" }),
          entry({ ...connection, operation: "add_edge", target_id: "e2", new_value: to("mail-2") }),
          entry({ ...connection, operation: "remove_edge", target_id: "e1", old_value: to("mail-1") }),
        ],
      }),
    );
    renderDiff();
    const cards = async (name: string) => (await screen.findAllByText(name)).map((title) => title.parentElement!.textContent);
    expect(await cards("Check stock → Send email")).toEqual([
      "Check stock → Send emailstock → mail-2connection added",
      "Check stock → Send emailstock → mail-1connection removed",
    ]);
    expect(await cards("Send email")).toEqual(["Send emailmail-1changed", "Send emailmail-2changed"]);
  });

  it("says a step's id only where another has its name, on a moved one too", async () => {
    const moved = { path: "position", old_value: { x: 0 }, new_value: { x: 90 } };
    getVersionDiff.mockResolvedValue(
      response({
        entries: [
          entry({ target_id: "log-1", target_name: "Log", name_shared: false }),
          entry({ ...moved, target_id: "mail-1", target_name: "Send email", name_shared: true }),
          entry({ ...moved, target_id: "keep-1", target_name: "Keep", name_shared: false }),
        ],
      }),
    );
    const { container } = renderDiff();
    expect(await screen.findByText("mail-1")).toBeInTheDocument();
    expect(container).toHaveTextContent("moved Send email mail-1");
    expect(container).not.toHaveTextContent(/log-1|keep-1/);
  });

  it("keeps the workflow's settings apart from a step called settings", async () => {
    getVersionDiff.mockResolvedValue(
      response({
        entries: [
          entry({ target_id: "settings", target_name: "settings" }),
          entry({ operation: "modify_settings", target_id: "settings", target_name: null, path: "settings.timezone" }),
        ],
      }),
    );
    renderDiff();
    expect(await screen.findAllByText("settings")).toHaveLength(2);
  });

  it("tells a number from the same digits as text", async () => {
    getVersionDiff.mockResolvedValue(response({ entries: [entry({ old_value: 1, new_value: "1" })] }));
    renderDiff();
    expect(await screen.findByText("1")).toBeInTheDocument();
    expect(screen.getByText('"1"')).toBeInTheDocument();
  });

  it("says not set for each empty field of an added step", async () => {
    const step = { name: "Email", parameters: { subject: null }, credentials: null };
    getVersionDiff.mockResolvedValue(
      response({ entries: [entry({ operation: "add_node", path: null, old_value: null, new_value: step })] }),
    );
    renderDiff();
    expect(await screen.findByText(/"Email"/)).toHaveTextContent(
      '{ "name": "Email", "parameters": { "subject": not set }, "credentials": not set',
    );
  });

  it("tells a key gone from inside a JSON field from one set to null, and names a key with a dot whole", async () => {
    getVersionDiff.mockResolvedValue(
      response({
        entries: [
          { ...entry({ path: "parameters.data['user.name']", old_value: "ana" }), new_value: undefined },
          entry({ path: "parameters.data.owner", old_value: "ben", new_value: null }),
          { ...entry({ path: "parameters.data.team", old_value: null }), new_value: undefined },
          entry({ path: "parameters.subject", old_value: "hi", new_value: null }),
        ],
      }),
    );
    renderDiff();
    const row = async (path: string) => (await screen.findByText(path)).parentElement;
    expect(await row("Data › user.name")).toHaveTextContent(/ana removed$/);
    expect(await row("Data › owner")).toHaveTextContent(/ben null$/);
    expect(await row("Data › team")).toHaveTextContent(/null removed$/);
    expect(await row("Subject")).toHaveTextContent(/hi$/);
  });

  it("prints the path beside two fields of one step that share a name, and beside no other", async () => {
    getVersionDiff.mockResolvedValue(
      response({
        entries: [
          entry({ path: "parameters.team_Id" }),
          entry({ path: "parameters.team_id" }),
          entry({ path: "parameters.limit" }),
          entry({ path: "parameters.team_id", target_id: "other", target_name: "Other" }),
        ],
      }),
    );
    renderDiff();
    const names = (await screen.findAllByText("Team ID")).map((name) => name.textContent);
    expect(names).toEqual(["Team ID parameters.team_Id", "Team ID parameters.team_id", "Team ID"]);
    expect(screen.getByText("Limit")).toHaveTextContent(/^Limit$/);
  });

  it("names what changed once per step, however many fields did", async () => {
    getVersionDiff.mockResolvedValue(
      response({ entries: [entry(), entry({ path: "parameters.language", old_value: "js", new_value: "py" })] }),
    );
    renderDiff();
    expect(await screen.findByText("Language")).toBeInTheDocument();
    expect(screen.getAllByText("changed")).toHaveLength(1);
  });

  it("says No changes rather than rendering an empty shell", async () => {
    getVersionDiff.mockResolvedValue(response({ entries: [] }));
    renderDiff();
    expect(await screen.findByText("No changes")).toBeInTheDocument();
  });

  it("surfaces a failed fetch instead of an endless loader", async () => {
    getVersionDiff.mockRejectedValue(new Error("Diff unavailable"));
    renderDiff();
    expect(await screen.findByText("Diff unavailable")).toBeInTheDocument();
  });

  it("renders a pure position change as a quiet moved line, never a coordinate blob", async () => {
    getVersionDiff.mockResolvedValue(
      response({
        entries: [entry({ path: "position", old_value: { x: 0 }, new_value: { x: 90 } })],
      }),
    );
    renderDiff();
    expect(await screen.findByText("moved Code")).toBeInTheDocument();
    expect(screen.queryByText(/90/)).not.toBeInTheDocument();
    expect(screen.getByText("1 change — v1 → v2")).toBeInTheDocument();
  });

  it("folds a move into the node's card when something else changed too", async () => {
    getVersionDiff.mockResolvedValue(
      response({ entries: [entry(), entry({ path: "position.x", old_value: 0, new_value: 90 })] }),
    );
    renderDiff();
    expect(await screen.findByTitle("parameters.code")).toBeInTheDocument();
    expect(screen.getByText("moved")).toBeInTheDocument();
    // The move rides along, so it does not inflate the count.
    expect(screen.getByText("1 change — v1 → v2")).toBeInTheDocument();
  });

  it("labels each side with the branch the server resolved, not the branch passed in", async () => {
    getVersionDiff.mockResolvedValue(response({ from_branch: "main", to_branch: "lane" }));
    renderDiff({ fromBranch: "ignored", toBranch: "lane" });
    expect(await screen.findByText("1 change — main v1 → lane v2")).toBeInTheDocument();
  });

  it("truncates a long value behind show full rather than losing its tail", async () => {
    const long = "x".repeat(120);
    getVersionDiff.mockResolvedValue(response({ entries: [entry({ new_value: long })] }));
    renderDiff();
    const toggle = await screen.findByRole("button", { name: "show full" });
    expect(screen.queryByText(long)).not.toBeInTheDocument();

    await userEvent.click(toggle);
    expect(screen.getByText(long)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "show less" })).toBeInTheDocument();
  });

  describe.each(["answers", "fails"])("when the comparison asked for before %s late", (late) => {
    const start = () => {
      const asked: { answer: (d: DiffResponse) => void; refuse: (e: Error) => void }[] = [];
      getVersionDiff.mockImplementation(() => new Promise((answer, refuse) => asked.push({ answer, refuse })));
      const { rerender } = renderDiff({ toVersionId: "v2" });
      rerender(<DiffView workflowId="wf" fromVersion={1} toVersion={3} toVersionId="v3" />);
      return {
        older: () =>
          act(async () =>
            late === "answers"
              ? asked[0]!.answer(response({ entries: [entry({ new_value: "older" })] }))
              : asked[0]!.refuse(new Error("The older one failed")),
          ),
        newer: () => act(async () => asked[1]!.answer(response({ to_version: 3, entries: [entry({ new_value: "newer" })] }))),
      };
    };

    it("goes on loading the one now asked for", async () => {
      const { older, newer } = start();
      await older();
      expect(screen.queryByText(/older|No changes/)).not.toBeInTheDocument();
      await newer();
      expect(screen.getByText("newer")).toBeInTheDocument();
    });

    it("keeps the one now asked for", async () => {
      const { older, newer } = start();
      await newer();
      await older();
      expect(screen.getByText("newer")).toBeInTheDocument();
      expect(screen.queryByText(/older/)).not.toBeInTheDocument();
    });
  });
});
