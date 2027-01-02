import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as agent from "@/api/agent";
import * as api from "@/api/client";
import { irContentKey } from "@/lib/irCompare";
import { toast } from "@/lib/toast";
import { useComposer } from "@/store/useComposer";
import { useOrgs } from "@/store/useOrgs";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/api/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof agent>()),
  composerAttach: vi.fn(),
  composerStream: vi.fn(),
  refreshSessionToken: vi.fn(),
}));

vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  deployWorkflow: vi.fn(),
  getWorkflow: vi.fn(),
  listVersions: vi.fn(),
  commitVersion: vi.fn(),
  listConnections: vi.fn(),
  composeMerge: vi.fn(),
  listNodeTypes: vi.fn(),
}));

const composerAttach = vi.mocked(agent.composerAttach);
const composerStream = vi.mocked(agent.composerStream);
const deployWorkflow = vi.mocked(api.deployWorkflow);
const getWorkflow = vi.mocked(api.getWorkflow);
const listVersions = vi.mocked(api.listVersions);
const commitVersion = vi.mocked(api.commitVersion);
const listConnections = vi.mocked(api.listConnections);
const composeMerge = vi.mocked(api.composeMerge);
const listNodeTypes = vi.mocked(api.listNodeTypes);

type Doc = Record<string, unknown>;
type Node = { id: string; name?: string; parameters?: Record<string, unknown> };
type Edge = { source_node_id: string; target_node_id: string };

function scripted(events: agent.SequencedComposerEvent[]) {
  return async function* () {
    for (const evt of events) yield evt;
  };
}

const node = (id: string, name: string, nodeType: string, parameters: Record<string, unknown>, x: number) => ({
  id,
  name,
  node_type: nodeType,
  type_version: 1,
  parameters,
  position: { x, y: 300 },
  metadata: {},
});
const edge = (from: string, to: string) => ({
  id: `e-${from}-${to}`,
  source_node_id: from,
  source_port: 0,
  target_node_id: to,
  target_port: 0,
  port_type: "main",
});
const docOf = (nodes: unknown[], edges: unknown[]): Doc => ({
  version: "1",
  name: "Daily digest",
  description: "",
  nodes,
  edges,
  settings: { timezone: null, error_workflow: null, execution_timeout: null },
  metadata: { engine: "orchestr" },
});

const trigger = node("trigger", "Trigger", "orchestr:trigger", {}, 60);
const digest = node("build_digest", "Build the digest", "orchestr:code", { language: "js", code: "return 1;" }, 360);
const report = node(
  "send_report",
  "Email me the report",
  "gmail.send_email",
  { to: "{{$account.email}}", subject: "Digest", body: "{{steps.build_digest}}" },
  660,
);
const summarize = node("summarize", "Summarize", "text.concat", { texts: ["a"] }, 960);
const withDigest = docOf([trigger, digest], [edge("trigger", "build_digest")]);
const withReport = docOf([trigger, digest, report], [edge("trigger", "build_digest"), edge("build_digest", "send_report")]);

const canvas = (): Doc => useWorkflow.getState().workflowJson as Doc;
const idsOf = (doc: unknown): string[] => (doc as { nodes: Node[] }).nodes.map((n) => n.id);
const paramsOf = (doc: unknown, id: string) => (doc as { nodes: Node[] }).nodes.find((n) => n.id === id)?.parameters;
const lastSent = () => composerStream.mock.calls.at(-1)![0];

// The service's composer merge at step grain: a step edited on one side and removed on the other is kept and reported, and an edge either side added lands whether or not its steps did.
async function serviceMerge(base: Doc, ours: Doc, theirs: Doc) {
  const stepsOf = (doc: Doc) => new Map((doc.nodes as Node[]).map((n) => [n.id, n]));
  const edgesOf = (doc: Doc) => new Map((doc.edges as Edge[]).map((e) => [`${e.source_node_id}>${e.target_node_id}`, e]));
  const changed = (now: Node, before: Node) => irContentKey(now) !== irContentKey(before);
  const [was, mine, agents] = [stepsOf(base), stepsOf(ours), stepsOf(theirs)];
  const nodes: Node[] = [];
  const conflicts: api.ComposerMergeConflict[] = [];
  for (const id of new Set([...was.keys(), ...mine.keys(), ...agents.keys()])) {
    const before = was.get(id);
    const mineNow = mine.get(id);
    const agentsNow = agents.get(id);
    if (!before) {
      nodes.push((mineNow ?? agentsNow)!);
    } else if (mineNow && agentsNow) {
      nodes.push(changed(mineNow, before) ? mineNow : agentsNow);
    } else if (mineNow ?? agentsNow) {
      const edited = (mineNow ?? agentsNow)!;
      if (!changed(edited, before)) continue;
      nodes.push(edited);
      conflicts.push({
        node_id: id,
        node_name: edited.name ?? id,
        kind: "edit_delete",
        field_path: null,
        ours: mineNow ?? null,
        theirs: agentsNow ?? null,
        base: before,
      });
    }
  }
  const [wasEdges, mineEdges, agentsEdges] = [edgesOf(base), edgesOf(ours), edgesOf(theirs)];
  const edges = new Map([...wasEdges].filter(([key]) => mineEdges.has(key) && agentsEdges.has(key)));
  for (const [key, e] of [...mineEdges, ...agentsEdges]) if (!wasEdges.has(key)) edges.set(key, e);
  return { merged: { ...theirs, nodes, edges: [...edges.values()] }, conflicts };
}

// The build turn on the compose page, as the agent streams it live.
const buildTurn = () =>
  scripted([
    { event: "session", data: { session_id: "s-1" }, seq: 0 },
    { event: "assistant_text", data: { text: "Building it." }, seq: 2 },
    { event: "op_applied", data: { ops: [], ir: withDigest }, seq: 3 },
    { event: "op_applied", data: { ops: [], ir: withReport }, seq: 4 },
    { event: "connection_needed", data: { node_id: "send_report", provider: "gmail", provider_label: "Gmail" }, seq: 5 },
    { event: "offer", data: { offer_id: "o1" }, seq: 6 },
    { event: "done", data: { session_id: "s-1", duration_ms: 1 }, seq: 7 },
  ]);

// The durable log the agent replays on attach: that build turn, then the hand-off turn the save chip sent.
const buildLog = (): agent.SequencedComposerEvent[] => [
  { event: "user_message", data: { text: "Email me a daily digest" }, seq: 1 },
  { event: "assistant_text", data: { text: "Building it." }, seq: 2 },
  { event: "op_applied", data: { ops: [], ir: withDigest }, seq: 3 },
  { event: "op_applied", data: { ops: [], ir: withReport }, seq: 4 },
  { event: "connection_needed", data: { node_id: "send_report", provider: "gmail", provider_label: "Gmail" }, seq: 5 },
  { event: "offer", data: { offer_id: "o1" }, seq: 6 },
  { event: "done", data: { session_id: "s-1", duration_ms: 1 }, seq: 7 },
  { event: "user_message", data: { text: "Created it." }, seq: 8 },
  { event: "assistant_text", data: { text: "It's saved." }, seq: 9 },
  { event: "done", data: { session_id: "s-1", duration_ms: 1 }, seq: 10 },
];

interface Reattach {
  /** The durable log the agent replays. */
  log?: agent.SequencedComposerEvent[];
  /** A running turn's batches after the replay. */
  live?: agent.SequencedComposerEvent[];
  /** The canvas a running turn started from, as the agent's replayed marker carries it. */
  turnBase?: Doc;
  /** The person's edits between the replay and the turn's next batch. */
  meanwhile?: () => void;
  branch?: string;
}

// Open the editor on a saved head, as a navigation or reload does: both stores start over, the head loads, the composer reattaches.
async function openEditor(
  head: Doc,
  { log = buildLog(), live = [], turnBase, meanwhile = () => undefined, branch = "main" }: Reattach = {},
): Promise<void> {
  useComposer.getState().reset();
  useWorkflow.getState().reset();
  getWorkflow.mockResolvedValue({ name: "Daily digest" } as Awaited<ReturnType<typeof api.getWorkflow>>);
  listVersions.mockResolvedValue({
    workflow_id: "wf-1",
    versions: [{ id: "v1", version_number: 1, workflow_json: head }],
  } as Awaited<ReturnType<typeof api.listVersions>>);
  expect(await useWorkflow.getState().loadForEdit("wf-1", branch)).toMatchObject({ kind: "open" });
  const lastSeq = log.at(-1)?.seq ?? 0;
  composerAttach.mockImplementationOnce(async function* () {
    yield { event: "session", data: { session_id: "s-1" }, seq: lastSeq } as agent.SequencedComposerEvent;
    yield* log;
    yield { event: "replayed", data: turnBase ? { turn_base: turnBase } : {}, seq: lastSeq } as agent.SequencedComposerEvent;
    meanwhile();
    yield* live;
  });
  await useComposer.getState().attach("wf-1");
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  useComposer.getState().reset();
  useWorkflow.getState().reset();
  composerStream.mockImplementation(scripted([]));
  composeMerge.mockImplementation(serviceMerge);
  listNodeTypes.mockResolvedValue({ node_types: [] });
});

describe("the owner's sequence: compose, remove the Gmail step on the canvas, Save", () => {
  it("the editor shows no Gmail step after the reattach, and saving again is an honest no changes", async () => {
    useWorkflow.getState().startScratch();
    composerStream.mockImplementationOnce(buildTurn());
    await useComposer.getState().send("Email me a daily digest");
    expect(idsOf(canvas())).toEqual(["trigger", "build_digest", "send_report"]);

    useWorkflow.getState().deleteWorkflowNode("send_report");
    deployWorkflow.mockResolvedValue({ workflow_id: "wf-1", workflow_url: "", name: "Daily digest", is_live: true });
    await useComposer.getState().acceptOffer("live");

    const v1 = deployWorkflow.mock.calls[0]![0];
    expect(idsOf(v1)).toEqual(["trigger", "build_digest"]);
    // The hand-off turn carries the canvas, so the composer sees the step isn't there.
    expect(lastSent()).toMatchObject({ message: "Created it.", workflowId: "wf-1", branch: "main" });
    expect(idsOf(lastSent().ir)).toEqual(["trigger", "build_digest"]);

    await openEditor(v1);
    expect(idsOf(canvas())).toEqual(["trigger", "build_digest"]);
    expect(irContentKey(canvas())).toBe(irContentKey(v1));
    expect(useWorkflow.getState().dirty).toBe(false);
    const said = useComposer.getState().thread.flatMap((e) => (e.kind === "user" ? [e.text] : []));
    expect(said).toEqual(["Email me a daily digest", "Created it."]);

    // A reload replays the same thread, and the canvas still holds v1.
    await openEditor(v1);
    expect(irContentKey(canvas())).toBe(irContentKey(v1));
    expect(useWorkflow.getState().dirty).toBe(false);

    expect(await useWorkflow.getState().saveDeployedEdits()).toEqual({ kind: "unchanged", matches: null, branch: "main" });
    await useComposer.getState().acceptOffer("live", "wf-1");
    expect(commitVersion).not.toHaveBeenCalled();
    expect(lastSent().message).toBe(
      "(canvas note) Nothing was saved — the canvas is unchanged since it was last opened or saved, so no new version was made.",
    );
    expect(toast.info).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledTimes(1);
  });
});

describe("a reattach restores the conversation, never the canvas", () => {
  it("a turn that finished while the editor was closed never lands on it", async () => {
    await openEditor(withDigest, {
      log: [
        { event: "user_message", data: { text: "Email me the report" }, seq: 1 },
        { event: "op_applied", data: { ops: [], ir: withReport }, seq: 2 },
        { event: "offer", data: { offer_id: "o1" }, seq: 3 },
        { event: "done", data: { session_id: "s-1", duration_ms: 1 }, seq: 4 },
      ],
    });
    expect(irContentKey(canvas())).toBe(irContentKey(withDigest));
    expect(useWorkflow.getState().dirty).toBe(false);
    expect(useComposer.getState().offerPending).toBe(true);
  });

  it("a memory-only snapshot restores the conversation and leaves the canvas alone", async () => {
    await openEditor(withDigest, { log: [] });
    useComposer.getState().reset();
    composerAttach.mockImplementationOnce(
      scripted([
        { event: "session", data: { session_id: "s-1" }, seq: 4 },
        {
          event: "snapshot",
          seq: 4,
          data: {
            brief: null,
            questions: [],
            assumptions: [],
            step_results: [],
            connection_needs: [],
            offer_pending: true,
            busy: false,
          },
        },
        { event: "replayed", data: {}, seq: 4 },
      ]),
    );
    await useComposer.getState().attach("wf-1");

    expect(useComposer.getState().offerPending).toBe(true);
    expect(irContentKey(canvas())).toBe(irContentKey(withDigest));
    expect(useWorkflow.getState().dirty).toBe(false);
  });

  // A turn still running when the editor reopens: its earlier batch is only in the replay, never on the canvas.
  const joinedTurn: agent.SequencedComposerEvent[] = [
    { event: "user_message", data: { text: "Email me the report" }, seq: 1 },
    { event: "op_applied", data: { ops: [], ir: withReport }, seq: 2 },
  ];
  const editTheDigest = () =>
    useWorkflow.getState().updateIrNode("build_digest", { parameters: { language: "js", code: "return 42;" } });

  it("a live batch that fills in a step only the replay held lands it, and says nothing in the person's name", async () => {
    const filled = docOf(
      [trigger, digest, { ...report, parameters: { ...report.parameters, subject: "Weekly digest" } }],
      withReport.edges as unknown[],
    );
    await openEditor(withDigest, {
      log: joinedTurn,
      turnBase: withDigest,
      live: [{ event: "op_applied", data: { ops: [], ir: filled }, seq: 3 }],
    });

    expect(idsOf(canvas())).toEqual(["trigger", "build_digest", "send_report"]);
    expect(paramsOf(canvas(), "send_report")?.subject).toBe("Weekly digest");
    expect(composerStream).not.toHaveBeenCalled();
  });

  it("a live batch wiring a new step after one only the replay held lands both, with every edge between steps on the canvas", async () => {
    const live = docOf(
      [trigger, digest, report, summarize],
      [edge("trigger", "build_digest"), edge("build_digest", "send_report"), edge("send_report", "summarize")],
    );
    await openEditor(withDigest, {
      log: joinedTurn,
      turnBase: withDigest,
      meanwhile: editTheDigest,
      live: [{ event: "op_applied", data: { ops: [], ir: live }, seq: 3 }],
    });

    expect(idsOf(canvas())).toEqual(["trigger", "build_digest", "send_report", "summarize"]);
    expect(paramsOf(canvas(), "build_digest")?.code).toBe("return 42;");
    const steps = new Set(idsOf(canvas()));
    for (const e of canvas().edges as Edge[]) {
      expect([steps.has(e.source_node_id), steps.has(e.target_node_id)]).toEqual([true, true]);
    }
    expect(composerStream).not.toHaveBeenCalled();
  });

  it("a step the person removes while a joined turn fills it in is reported as their removal, not the composer's", async () => {
    const filled = docOf(
      [trigger, digest, { ...report, parameters: { ...report.parameters, subject: "Weekly digest" } }],
      withReport.edges as unknown[],
    );
    await openEditor(withReport, {
      log: joinedTurn,
      turnBase: withReport,
      meanwhile: () => useWorkflow.getState().deleteWorkflowNode("send_report"),
      live: [{ event: "op_applied", data: { ops: [], ir: filled }, seq: 3 }],
    });

    expect(paramsOf(canvas(), "send_report")?.subject).toBe("Weekly digest");
    expect(lastSent().message).toBe(
      '(canvas note) While you were building I made my own edits. We collided: I removed step "Email me the report" but you had edited it — yours is back on the canvas. Ask me which to keep where we disagree.',
    );
  });

  it("a key of a JSON field one side removed is reported as removed, not as set to nothing", async () => {
    const filled = docOf([trigger, digest, { ...report, name: "Weekly" }], withReport.edges as unknown[]);
    composeMerge.mockResolvedValueOnce({
      merged: filled,
      conflicts: [
        { node_id: "send_report", node_name: "Report", kind: "field", field_path: "parameters.data.a", theirs: 1, base: 0 },
        { node_id: "send_report", node_name: "Report", kind: "field", field_path: "parameters.data.b", ours: null, base: 0 },
      ],
    });
    await openEditor(withReport, {
      log: joinedTurn,
      turnBase: withReport,
      meanwhile: () => useWorkflow.getState().updateIrNode("build_digest", { name: "Mine" }),
      live: [{ event: "op_applied", data: { ops: [], ir: filled }, seq: 3 }],
    });

    expect(lastSent().message).toContain(
      'on step "Report" (parameters.data.a) I removed it while you set 1 — mine is on the canvas; ' +
        'on step "Report" (parameters.data.b) I set null while you removed it — mine is on the canvas',
    );
  });

  const addSummary = docOf([trigger, digest, summarize], [edge("trigger", "build_digest"), edge("build_digest", "summarize")]);

  it("joined before its first batch, the live batch merges from the canvas the turn started on, keeping an edit made since", async () => {
    await openEditor(withDigest, {
      log: [{ event: "user_message", data: { text: "Add a summary" }, seq: 1 }],
      turnBase: withDigest,
      meanwhile: editTheDigest,
      live: [{ event: "op_applied", data: { ops: [], ir: addSummary }, seq: 2 }],
    });

    expect(idsOf(canvas())).toEqual(["trigger", "build_digest", "summarize"]);
    expect(paramsOf(canvas(), "build_digest")?.code).toBe("return 42;");
    expect(irContentKey(composeMerge.mock.calls[0]![0])).toBe(irContentKey(withDigest));
  });

  it("a turn begun on main and joined from a branch's editor lands only the composer's changes on that branch", async () => {
    const laneDigest = { ...digest, parameters: { language: "js", code: "return 'lane digest';" } };
    const laneOnly = node("lane_only", "Lane only step", "text.concat", { texts: ["b"] }, 960);
    const laneHead = docOf([trigger, laneDigest, laneOnly], [edge("trigger", "build_digest"), edge("build_digest", "lane_only")]);
    await openEditor(laneHead, {
      branch: "lane",
      log: [
        { event: "user_message", data: { text: "Add a summary" }, seq: 1 },
        { event: "op_applied", data: { ops: [], ir: withDigest }, seq: 2 },
      ],
      turnBase: withDigest,
      live: [{ event: "op_applied", data: { ops: [], ir: addSummary }, seq: 3 }],
    });

    expect(useWorkflow.getState().editBranch).toBe("lane");
    expect(idsOf(canvas())).toEqual(["trigger", "build_digest", "lane_only", "summarize"]);
    expect(paramsOf(canvas(), "build_digest")?.code).toBe("return 'lane digest';");
  });

  it("a joined turn that started with no canvas merges from the canvas at the reattach", async () => {
    await openEditor(withDigest, {
      log: [{ event: "user_message", data: { text: "Add a summary" }, seq: 1 }],
      meanwhile: editTheDigest,
      live: [{ event: "op_applied", data: { ops: [], ir: addSummary }, seq: 2 }],
    });

    expect(idsOf(canvas())).toEqual(["trigger", "build_digest", "summarize"]);
    expect(paramsOf(canvas(), "build_digest")?.code).toBe("return 42;");
  });
});

describe("a connection that breaks while the composer builds", () => {
  const cutAfter = (events: agent.SequencedComposerEvent[]) =>
    async function* () {
      for (const evt of events) yield evt;
      throw new TypeError("network error");
    };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the step it added meanwhile lands on the open canvas, beside what the person changed", async () => {
    await openEditor(withDigest, { log: [] });
    composerStream.mockImplementationOnce(cutAfter([{ event: "session", data: { session_id: "s-1" }, seq: 0 }]));
    composerAttach.mockImplementationOnce(
      scripted([
        { event: "op_applied", data: { ops: [], ir: withReport }, seq: 2 },
        { event: "replayed", data: { turn_base: withDigest }, seq: 2 },
        { event: "done", data: { session_id: "s-1", duration_ms: 1 }, seq: 3 },
      ]),
    );
    const sending = useComposer.getState().send("Email me the report", "wf-1");
    useWorkflow.getState().updateIrNode("build_digest", { parameters: { language: "js", code: "return 42;" } });
    await vi.advanceTimersByTimeAsync(1_000);
    await sending;

    expect(idsOf(canvas())).toEqual(["trigger", "build_digest", "send_report"]);
    expect(paramsOf(canvas(), "build_digest")?.code).toBe("return 42;");
    expect(useComposer.getState().failure).toBeNull();
  });

  it("a step it added before the break and filled in after it is filled in on the canvas", async () => {
    const filled = docOf(
      [trigger, digest, { ...report, parameters: { ...report.parameters, subject: "Weekly digest" } }],
      withReport.edges as unknown[],
    );
    await openEditor(withDigest, { log: [] });
    composerStream.mockImplementationOnce(
      cutAfter([
        { event: "session", data: { session_id: "s-1" }, seq: 0 },
        { event: "op_applied", data: { ops: [], ir: withReport }, seq: 2 },
      ]),
    );
    composerAttach.mockImplementationOnce(
      scripted([
        { event: "replayed", data: { turn_base: withDigest }, seq: 2 },
        { event: "op_applied", data: { ops: [], ir: filled }, seq: 3 },
        { event: "done", data: { session_id: "s-1", duration_ms: 1 }, seq: 4 },
      ]),
    );
    const sending = useComposer.getState().send("Email me the report", "wf-1");
    await vi.advanceTimersByTimeAsync(500);
    useWorkflow.getState().updateIrNode("build_digest", { parameters: { language: "js", code: "return 42;" } });
    await vi.advanceTimersByTimeAsync(500);
    await sending;

    expect(paramsOf(canvas(), "send_report")?.subject).toBe("Weekly digest");
    expect(paramsOf(canvas(), "build_digest")?.code).toBe("return 42;");
  });

  it("history cut off while the editor opens still never lands on the canvas", async () => {
    await openEditor(withDigest, { log: [] });
    useComposer.getState().reset();
    composerAttach
      .mockImplementationOnce(cutAfter([{ event: "user_message", data: { text: "Email me the report" }, seq: 1 }]))
      .mockImplementationOnce(
        scripted([
          { event: "op_applied", data: { ops: [], ir: withReport }, seq: 2 },
          { event: "done", data: { session_id: "s-1", duration_ms: 1 }, seq: 3 },
          { event: "replayed", data: {}, seq: 3 },
        ]),
      );
    const opening = useComposer.getState().attach("wf-1");
    await vi.advanceTimersByTimeAsync(1_000);
    await opening;

    expect(irContentKey(canvas())).toBe(irContentKey(withDigest));
    expect(useWorkflow.getState().dirty).toBe(false);
  });
});

describe("a canvas that changes while a merge is out", () => {
  const titled = (step: ReturnType<typeof node>, name: string) => ({ ...step, name });
  const steps = (first: unknown, last: unknown, ...more: unknown[]) => docOf([trigger, first, last, ...more], withReport.edges as unknown[]);
  const saved = steps(digest, report);
  const colleagues = steps(digest, titled(report, "Ben's"));
  const composers = steps(digest, report, summarize);
  const names = (): unknown[] => (canvas().nodes as Node[]).slice(1).map((n) => n.name);
  const edit = (id: string, name: string) => useWorkflow.getState().updateIrNode(id, { name });
  const landing = (ir: Doc, seq = 3): agent.SequencedComposerEvent => ({ event: "op_applied", data: { ops: [], ir }, seq });

  /** The merge the next caller waits for; every later one is answered at once. */
  function heldMerge() {
    const gate = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    composeMerge.mockImplementationOnce(async (base, ours, theirs) => {
      const answer = await serviceMerge(base, ours, theirs);
      asked.resolve();
      await gate.promise;
      return answer;
    });
    return { asked: asked.promise, answer: () => gate.resolve(), fail: () => gate.reject(new Error("The service is unreachable.")) };
  }

  /** A turn under way on the saved workflow, with an edit made since it began, so its batch has to be merged. */
  async function turnUnderWay(...batches: Doc[]) {
    await openEditor(saved, { log: [] });
    const land = Promise.withResolvers<void>();
    composerStream.mockImplementationOnce(async function* () {
      yield { event: "session", data: { session_id: "s-1" }, seq: 1 };
      edit("build_digest", "Ada's");
      await land.promise;
      for (const [i, ir] of batches.entries()) yield landing(ir, i + 3);
    });
    const over = useComposer.getState().send("Add a summary");
    await vi.waitFor(() => expect(names()).toEqual(["Ada's", "Email me the report"]));
    return { land: () => land.resolve(), over };
  }

  async function colleagueSavedFirst() {
    const body = { code: "branch_moved", current_head_version_id: "v2", current_head_version_number: 2, base_version_id: "v1" };
    commitVersion.mockImplementation(async (_id, sent) => {
      if (sent.base_version_id === "v1") throw new api.ApiError("moved", 409, "branch_moved", body);
      return { id: "v3", version_number: 3, workflow_json: sent.workflow_json! };
    });
    listVersions.mockResolvedValue({ workflow_id: "wf-1", versions: [{ id: "v2", version_number: 2, workflow_json: colleagues }] });
    expect(await useWorkflow.getState().saveDeployedEdits()).toEqual({ kind: "moved" });
  }

  it("keeps the colleague's change a rebase brought in while the composer's merge was out", async () => {
    const turn = await turnUnderWay(composers);
    const merge = heldMerge();
    turn.land();
    await merge.asked;
    await colleagueSavedFirst();
    await useWorkflow.getState().rebaseOntoHead();
    expect(names()).toEqual(["Ada's", "Ben's"]);
    merge.answer();
    await turn.over;

    expect(names()).toEqual(["Ada's", "Ben's", "Summarize"]);
    expect(useWorkflow.getState()).toMatchObject({ baseVersionId: "v3", dirty: true });
  });

  it("keeps the step the composer put down while the rebase's merge was out, and saves it too", async () => {
    const turn = await turnUnderWay(composers);
    await colleagueSavedFirst();
    const merge = heldMerge();
    const rebased = useWorkflow.getState().rebaseOntoHead();
    await merge.asked;
    turn.land();
    await turn.over;
    expect(names()).toEqual(["Ada's", "Email me the report", "Summarize"]);
    merge.answer();

    expect(await rebased).toMatchObject({ kind: "committed", versionNumber: 3 });
    expect(names()).toEqual(["Ada's", "Ben's", "Summarize"]);
    expect(commitVersion.mock.lastCall![1]).toMatchObject({ workflow_json: canvas(), base_version_id: "v2" });
    expect(useWorkflow.getState()).toMatchObject({ dirty: false, history: { past: [], future: [] } });
  });

  const another = docOf([trigger, summarize], []);

  it.each([
    ["another workflow", another],
    ["the same one, opened again", saved],
  ])("puts nothing of a turn left meanwhile on %s, nor its batches that had arrived by then", async (_, next) => {
    const turn = await turnUnderWay(composers, composers);
    const merge = heldMerge();
    turn.land();
    await merge.asked;
    await openEditor(next, { log: [] });
    merge.answer();
    await turn.over;

    expect(idsOf(canvas())).toEqual(idsOf(next));
    expect(useWorkflow.getState().dirty).toBe(false);
    expect(composeMerge).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["another workflow", another],
    ["the same one, opened again", saved],
  ])("puts nothing of a joined turn left meanwhile on %s either", async (_, next) => {
    const merge = heldMerge();
    const joined = openEditor(saved, {
      log: [{ event: "user_message", data: { text: "Add a summary" }, seq: 1 }],
      turnBase: saved,
      meanwhile: () => edit("build_digest", "Ada's"),
      live: [landing(composers), landing(composers, 4)],
    });
    await merge.asked;
    await openEditor(next, { log: [] });
    merge.answer();
    await joined;

    expect(idsOf(canvas())).toEqual(idsOf(next));
    expect(useWorkflow.getState().dirty).toBe(false);
  });

  it("keeps a step moved meanwhile where it was put", async () => {
    const turn = await turnUnderWay(composers);
    const merge = heldMerge();
    turn.land();
    await merge.asked;
    useWorkflow.getState().updateNodePositions({ build_digest: { x: 5, y: 7 } });
    merge.answer();
    await turn.over;

    expect((canvas().nodes as Array<Node & { position: unknown }>)[1]!.position).toEqual({ x: 5, y: 7 });
    expect(idsOf(canvas())).toContain("summarize");
  });

  it("tells the composer only of the collisions in what was put down", async () => {
    const reworded = steps(digest, { ...report, parameters: { ...report.parameters, subject: "Weekly digest" } });
    const turn = await turnUnderWay(reworded);
    useWorkflow.getState().deleteWorkflowNode("send_report");
    const merge = heldMerge();
    turn.land();
    await merge.asked;
    useWorkflow.setState({ workflowJson: { ...canvas(), nodes: [...(canvas().nodes as unknown[]), report], edges: saved.edges } });
    merge.answer();
    await turn.over;

    expect(paramsOf(canvas(), "send_report")?.subject).toBe("Weekly digest");
    expect(composerStream).toHaveBeenCalledTimes(1);
  });

  it("merges the next batch from the same start when one could not be merged, so nothing the composer did is taken for removed", async () => {
    const turn = await turnUnderWay(composers, composers);
    const merge = heldMerge();
    turn.land();
    await merge.asked;
    merge.fail();
    await turn.over;

    expect(names()).toEqual(["Ada's", "Email me the report", "Summarize"]);
    expect(composeMerge.mock.calls.map(([base]) => irContentKey(base))).toEqual([irContentKey(saved), irContentKey(saved)]);
  });

  it("holds for a turn joined under way too, from the canvas that turn began on", async () => {
    const merge = heldMerge();
    const joined = openEditor(saved, {
      log: [{ event: "user_message", data: { text: "Add a summary" }, seq: 1 }],
      turnBase: saved,
      meanwhile: () => edit("build_digest", "Ada's"),
      live: [landing(composers)],
    });
    await merge.asked;
    edit("send_report", "Later");
    merge.answer();
    await joined;

    expect(names()).toEqual(["Ada's", "Later", "Summarize"]);
    expect(composeMerge.mock.calls.map(([base]) => irContentKey(base))).toEqual([irContentKey(saved), irContentKey(saved)]);
  });
});

describe("a new workflow after a branch editor", () => {
  it("tells the composer its canvas is on main", async () => {
    getWorkflow.mockResolvedValue({ name: "Daily digest" } as Awaited<ReturnType<typeof api.getWorkflow>>);
    listVersions.mockResolvedValue({
      workflow_id: "wf-1",
      versions: [{ id: "v1", version_number: 1, workflow_json: withDigest }],
    } as Awaited<ReturnType<typeof api.listVersions>>);
    expect(await useWorkflow.getState().loadForEdit("wf-1", "lane")).toMatchObject({ kind: "open" });

    useWorkflow.getState().reset();
    useWorkflow.getState().startScratch();
    await useComposer.getState().send("Email me a daily digest");

    expect(lastSent()).toMatchObject({ message: "Email me a daily digest", branch: "main" });
  });
});

describe("unsaved changes are decided by content", () => {
  beforeEach(async () => {
    await openEditor(withDigest, { log: [] });
  });

  it("an edit that returns the canvas to the saved version shows no unsaved changes", () => {
    useWorkflow.getState().updateIrNode("build_digest", { parameters: { language: "js", code: "return 2;" } });
    expect(useWorkflow.getState().dirty).toBe(true);
    useWorkflow.getState().updateIrNode("build_digest", { parameters: { language: "js", code: "return 1;" } });
    expect(useWorkflow.getState().dirty).toBe(false);

    useWorkflow.getState().removeWorkflowConnection("trigger", "build_digest");
    expect(useWorkflow.getState().dirty).toBe(true);
    useWorkflow.getState().addWorkflowConnection("trigger", "build_digest");
    expect(useWorkflow.getState().dirty).toBe(false);
  });

  it("removing a step the saved version has is a real change", () => {
    useWorkflow.getState().deleteWorkflowNode("build_digest");
    expect(useWorkflow.getState().dirty).toBe(true);
  });

  it("a step parameter named position is content: changing it arms Save and the save commits it", async () => {
    const card = node("move_card", "Move the card", "github.move_a_project_card", { card_id: 9, position: 3 }, 660);
    await openEditor(docOf([trigger, card], [edge("trigger", "move_card")]), { log: [] });

    useWorkflow.getState().updateIrNode("move_card", { parameters: { card_id: 9, position: 7 } });
    expect(useWorkflow.getState().dirty).toBe(true);

    commitVersion.mockResolvedValue({ id: "v2", version_number: 2 } as Awaited<ReturnType<typeof api.commitVersion>>);
    expect(await useWorkflow.getState().saveDeployedEdits()).toEqual({ kind: "committed", versionNumber: 2, branch: "main" });
    expect(paramsOf(commitVersion.mock.calls[0]![1].workflow_json, "move_card")?.position).toBe(7);
    expect(useWorkflow.getState().dirty).toBe(false);
  });
});

describe("what a save reports", () => {
  beforeEach(async () => {
    await openEditor(withDigest, { log: [] });
  });

  it("a save the service finds unchanged says so — no version, no toast, no 'Saved, but…' warning", async () => {
    useWorkflow.getState().updateIrNode("build_digest", { parameters: { language: "js", code: "return 2;" } });
    commitVersion.mockResolvedValue({
      id: "v1",
      version_number: 1,
      no_changes: true,
      workflow_json: useWorkflow.getState().workflowJson,
      ref_warnings: ["{{missing.field}} won't resolve"],
    } as Awaited<ReturnType<typeof api.commitVersion>>);

    await useComposer.getState().acceptOffer("live", "wf-1");

    expect(lastSent().message).toBe(
      "(canvas note) Nothing was saved — the canvas already matches v1, the latest version on main, so no new version was made.",
    );
    expect(useWorkflow.getState().dirty).toBe(false);
    for (const say of Object.values(toast)) expect(say).not.toHaveBeenCalled();
  });

  it("a minted version is named on the canvas's branch", async () => {
    useWorkflow.setState({ editBranch: "lane" });
    useWorkflow.getState().deleteWorkflowNode("build_digest");
    commitVersion.mockResolvedValue({ id: "v2", version_number: 2 } as Awaited<ReturnType<typeof api.commitVersion>>);

    await useComposer.getState().acceptOffer("live", "wf-1");

    expect(lastSent().message).toBe(
      "Saved a new version on lane. It reaches what runs only after a merge into main and a publish, or a promotion.",
    );
  });

  it("a failed save tells the composer and the person nothing was saved", async () => {
    useWorkflow.getState().deleteWorkflowNode("build_digest");
    commitVersion.mockRejectedValue(new Error("The service is unreachable."));

    await useComposer.getState().acceptOffer("live", "wf-1");

    expect(lastSent().message).toBe("(canvas note) Nothing was saved — the save failed: The service is unreachable.");
    expect(useComposer.getState().failure).toBe("Couldn't save: The service is unreachable.");
    expect(useWorkflow.getState().dirty).toBe(true);
  });

  it("a save answered after the editor was left tells the composer on screen by then nothing", async () => {
    useWorkflow.getState().deleteWorkflowNode("build_digest");
    commitVersion.mockImplementation(async () => {
      useWorkflow.getState().reset();
      return { id: "v2", version_number: 2 } as Awaited<ReturnType<typeof api.commitVersion>>;
    });
    composerStream.mockClear();

    await useComposer.getState().acceptOffer("live", "wf-1");

    expect(composerStream).not.toHaveBeenCalled();
    expect(useComposer.getState()).toMatchObject({ failure: null, accepting: false });
  });

  it("an edit made while the save is in flight stays unsaved", async () => {
    useWorkflow.getState().updateIrNode("build_digest", { parameters: { language: "js", code: "return 2;" } });
    commitVersion.mockImplementation(async () => {
      useWorkflow.getState().updateIrNode("trigger", { name: "Start" });
      return { id: "v2", version_number: 2 } as Awaited<ReturnType<typeof api.commitVersion>>;
    });

    expect(await useWorkflow.getState().saveDeployedEdits()).toMatchObject({ kind: "committed" });
    expect(useWorkflow.getState().dirty).toBe(true);
    useWorkflow.getState().updateIrNode("trigger", { name: "Trigger" });
    expect(useWorkflow.getState().dirty).toBe(false);
  });
});

describe("the Connect chip", () => {
  const needsGmail: agent.SequencedComposerEvent[] = [
    { event: "connection_needed", data: { node_id: "send_report", provider: "gmail", provider_label: "Gmail" }, seq: 1 },
  ];

  it.each([true, false])(
    "writes nothing to the canvas, and still has the composer re-test (protected: %s)",
    async (isProtected) => {
      await openEditor(withReport, { log: needsGmail });
      useWorkflow.setState({ editBranchProtected: isProtected });
      listConnections.mockResolvedValue({
        connections: [{ id: "conn-gmail", provider: "gmail", status: "active", created_at: "2026-10-12T00:00:00Z" }],
      } as unknown as Awaited<ReturnType<typeof api.listConnections>>);

      await useComposer.getState().notifyConnected("gmail", "Gmail");

      expect(irContentKey(canvas())).toBe(irContentKey(withReport));
      expect(paramsOf(canvas(), "send_report")?.connectionId).toBeUndefined();
      expect(useWorkflow.getState().dirty).toBe(false);
      expect(listConnections).not.toHaveBeenCalled();
      expect(useComposer.getState().connectionNeeds).toEqual({});
      expect(lastSent().message).toBe("(canvas note) Gmail is now connected — re-test the step that needed it.");
    },
  );

  const watch = { ...node("watch", "New email", "gmail.new_email", {}, 60), metadata: { trigger: true } };
  const watching = docOf([watch, report], [edge("watch", "send_report")]);
  const bothNeedGmail: agent.SequencedComposerEvent[] = [
    { event: "connection_needed", data: { node_id: "watch", provider: "gmail", provider_label: "Gmail" }, seq: 1 },
    { event: "connection_needed", data: { node_id: "send_report", provider: "gmail", provider_label: "Gmail" }, seq: 2 },
  ];
  const gmailAccounts = () =>
    listConnections.mockResolvedValue({
      connections: [
        { id: "conn-old", provider: "gmail", status: "active", created_at: "2026-10-01T00:00:00Z" },
        { id: "conn-gmail", provider: "gmail", status: "active", created_at: "2026-10-12T00:00:00Z" },
        { id: "conn-failed", provider: "gmail", status: "failed", created_at: "2026-10-13T00:00:00Z" },
        { id: "conn-slack", provider: "slack", status: "active", created_at: "2026-10-14T00:00:00Z" },
      ],
    } as unknown as Awaited<ReturnType<typeof api.listConnections>>);

  it("names the account it connected on a waiting app trigger, and on no step, without arming Save", async () => {
    await openEditor(watching, { log: bothNeedGmail });
    gmailAccounts();

    await useComposer.getState().notifyConnected("gmail", "Gmail");

    expect(paramsOf(canvas(), "watch")?.connectionId).toBe("conn-gmail");
    expect(paramsOf(canvas(), "send_report")?.connectionId).toBeUndefined();
    expect(useWorkflow.getState().dirty).toBe(false);
    expect(useComposer.getState().connectionNeeds).toEqual({});
    expect(lastSent().message).toBe("(canvas note) Gmail is now connected — re-test the step that needed it.");
  });

  it("keeps an account the trigger already names", async () => {
    const named = docOf([{ ...watch, parameters: { connectionId: "conn-picked" } }, report], [edge("watch", "send_report")]);
    await openEditor(named, { log: bothNeedGmail });
    gmailAccounts();

    await useComposer.getState().notifyConnected("gmail", "Gmail");

    expect(irContentKey(canvas())).toBe(irContentKey(named));
  });

  it("on a protected branch names no account on the trigger either", async () => {
    await openEditor(watching, { log: bothNeedGmail });
    useWorkflow.setState({ editBranchProtected: true });
    gmailAccounts();

    await useComposer.getState().notifyConnected("gmail", "Gmail");

    expect(irContentKey(canvas())).toBe(irContentKey(watching));
    expect(listConnections).not.toHaveBeenCalled();
    expect(useComposer.getState().connectionNeeds).toEqual({});
  });
});

describe("the composer's save of a new workflow started from a template", () => {
  it("saves it without going live and tells the composer so, never that an owner or admin publishes it", async () => {
    useWorkflow.getState().startFromTemplate(
      { version: "1", name: "Daily digest", nodes: [{ id: "trigger", name: "Trigger", node_type: "orchestr:trigger", type_version: 1, parameters: {}, position: { x: 0, y: 0 }, metadata: {} }], edges: [] },
      "daily-digest",
    );
    composerStream.mockImplementationOnce(buildTurn());
    await useComposer.getState().send("Email me a daily digest");
    useWorkflow.getState().deleteWorkflowNode("send_report");
    deployWorkflow.mockResolvedValue({ workflow_id: "wf-1", workflow_url: "", name: "Daily digest", is_live: false });
    await useComposer.getState().acceptOffer("live");

    expect(deployWorkflow.mock.calls[0]![1]).toEqual({ live: false, template: "daily-digest" });
    expect(lastSent()).toMatchObject({ message: "Saved it. It runs on its own once it's published." });
  });
});

describe("the composer's save of a new workflow that isn't live yet", () => {
  it.each([
    ["owner", "Saved it. It runs on its own once it's published."],
    ["member", "Saved it. It isn't live yet — an owner or admin of this organization publishes it."],
  ])("tells the composer who makes it live: %s", async (role, message) => {
    useOrgs.setState({ activeOrgId: "acme", orgs: [{ id: "acme", name: "Acme", role, is_personal: false }] as api.OrgSummary[] });
    onTestFinished(() => useOrgs.setState({ activeOrgId: null, orgs: [] }));
    composerStream.mockImplementationOnce(buildTurn());
    await useComposer.getState().send("Email me a daily digest");
    useWorkflow.getState().deleteWorkflowNode("send_report");
    deployWorkflow.mockResolvedValue({ workflow_id: "wf-1", workflow_url: "", name: "Daily digest", is_live: false });
    await useComposer.getState().acceptOffer("live");

    expect(lastSent()).toMatchObject({ message, workflowId: "wf-1" });
  });
});
