import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as agent from "@/api/agent";
import * as api from "@/api/client";
import { useComposer } from "@/store/useComposer";
import { announceSessionsChanged } from "@/lib/sessionsChanged";
import { useWorkflow } from "@/store/useWorkflow";
import { UNTITLED_WORKFLOW } from "@/lib/workflowNames";

vi.mock("@/api/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof agent>()),
  composerAttach: vi.fn(),
  composerStream: vi.fn(),
  refreshSessionToken: vi.fn(),
}));

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listNodeTypes: vi.fn().mockResolvedValue({ node_types: [] }),
  listConnections: vi.fn(),
}));

const composerAttach = vi.mocked(agent.composerAttach);
const composerStream = vi.mocked(agent.composerStream);

/** Replay a scripted event stream through the store's one reducer. */
function scripted(events: agent.SequencedComposerEvent[]) {
  return async function* () {
    for (const evt of events) yield evt;
  };
}

// A canvas the compose page's Save would create: a trigger and one complete step.
const built = (name: string) => ({
  name,
  nodes: [
    { id: "trigger", node_type: "orchestr:trigger", parameters: {} },
    { id: "fetch", node_type: "orchestr:code", parameters: { language: "js", code: "return 1;" } },
  ],
  edges: [],
});

const brief = (over: Partial<agent.BriefData> = {}): agent.BriefData => ({
  name: "Hacker News mentions → Slack",
  goal: "Surface new Hacker News stories about workflow automation into Slack.",
  trigger: "Every hour",
  steps: ["Fetch top stories", "Post the matches"],
  needs: [],
  ...over,
});

beforeEach(() => {
  useComposer.getState().reset();
  composerAttach.mockReset();
  composerStream.mockReset();
  composerStream.mockImplementation(scripted([]));
});

describe("useComposer suggestedName", () => {
  it("takes the workflow name from the plan card the composer posted", async () => {
    composerAttach.mockImplementation(scripted([{ event: "brief", data: brief(), seq: 1 }]));
    await useComposer.getState().attach();
    expect(useComposer.getState().suggestedName).toBe("Hacker News mentions → Slack");
  });

  it("follows a re-posted plan, and keeps the last name when a brief carries none", async () => {
    composerAttach.mockImplementation(
      scripted([
        { event: "brief", data: brief(), seq: 1 },
        { event: "brief", data: brief({ name: "HN mentions → #growth" }), seq: 2 },
        { event: "brief", data: brief({ name: undefined }), seq: 3 },
      ]),
    );
    await useComposer.getState().attach();
    expect(useComposer.getState().suggestedName).toBe("HN mentions → #growth");
  });

  it("hydrates the name from a reattach snapshot, so a refresh keeps it", async () => {
    composerAttach.mockImplementation(
      scripted([
        {
          event: "snapshot",
          seq: 1,
          data: {
            brief: brief(),
            questions: [],
            assumptions: [],
            step_results: [],
            connection_needs: [],
            offer_pending: false,
            busy: false,
          },
        },
      ]),
    );
    await useComposer.getState().attach();
    expect(useComposer.getState().suggestedName).toBe("Hacker News mentions → Slack");
  });

  /**
   * The agent's own document carries the seeded name and every op_applied replaces the canvas with
   * it, so the create path stamps the plan's name rather than trusting an earlier one to survive.
   */
  it("stamps the plan's name on the document the save chip creates", async () => {
    const deploy = vi.fn().mockResolvedValue(undefined);
    useWorkflow.setState({ workflowJson: built(UNTITLED_WORKFLOW), deploy });
    composerAttach.mockImplementation(scripted([{ event: "brief", data: brief(), seq: 1 }]));
    await useComposer.getState().attach();

    await useComposer.getState().acceptOffer("live");

    expect(deploy).toHaveBeenCalled();
    expect((useWorkflow.getState().workflowJson as { name: string }).name).toBe(
      "Hacker News mentions → Slack",
    );
  });

  it("never renames a workflow a person already named", async () => {
    const deploy = vi.fn().mockResolvedValue(undefined);
    useWorkflow.setState({ workflowJson: built("My own name"), deploy });
    composerAttach.mockImplementation(scripted([{ event: "brief", data: brief(), seq: 1 }]));
    await useComposer.getState().attach();

    await useComposer.getState().acceptOffer("live");

    expect(deploy).toHaveBeenCalled();
    expect((useWorkflow.getState().workflowJson as { name: string }).name).toBe("My own name");
  });

  it("starts with no name, and forgets it on reset", async () => {
    expect(useComposer.getState().suggestedName).toBeNull();
    composerAttach.mockImplementation(scripted([{ event: "brief", data: brief(), seq: 1 }]));
    await useComposer.getState().attach();
    useComposer.getState().reset();
    expect(useComposer.getState().suggestedName).toBeNull();
  });
});

describe("useComposer on any canvas", () => {
  it("sends the canvas's branch with each message, so the composer knows what a save there changes", async () => {
    useWorkflow.setState({ workflowJson: { name: "Digest", nodes: [], edges: [] }, editBranch: "lane" });

    await useComposer.getState().send("tighten the summary", "wf-1");

    expect(composerStream.mock.calls[0]![0]).toMatchObject({ workflowId: "wf-1", branch: "lane" });
  });

  it("after saving a branch canvas, tells the composer the save changes nothing that runs", async () => {
    const saveDeployedEdits = vi.fn(async () => ({ kind: "committed" as const, versionNumber: 4, branch: "lane" }));
    useWorkflow.setState({ workflowJson: { name: "Digest", nodes: [], edges: [] }, editBranch: "lane", saveDeployedEdits });

    await useComposer.getState().acceptOffer("live", "wf-1");

    expect(saveDeployedEdits).toHaveBeenCalled();
    expect(composerStream.mock.calls.at(-1)![0].message).toBe(
      "Saved a new version on lane. It reaches what runs only after a merge into main and a publish, or a promotion.",
    );
  });
});

describe("a step's account is never written for the person", () => {
  it("connecting from a Connect chip writes nothing to the canvas: it stays clean and the composer is told to re-test", async () => {
    const doc = {
      version: "1",
      name: "Digest",
      nodes: [{ id: "send_report", name: "Email me the report", node_type: "gmail.send_email", parameters: { to: "x" } }],
      edges: [],
    };
    useWorkflow.setState({
      workflowId: "wf-1",
      workflowJson: doc,
      workflowIr: structuredClone(doc),
      lastGeneratedJson: structuredClone(doc),
      dirty: false,
    });
    useComposer.setState({ connectionNeeds: { send_report: { provider: "gmail", providerLabel: "Gmail" } } });
    vi.mocked(api.listConnections).mockResolvedValue({
      connections: [{ id: "conn-new", provider: "gmail", status: "active", auth_type: "managed" }],
    } as Awaited<ReturnType<typeof api.listConnections>>);

    await useComposer.getState().notifyConnected("gmail", "Gmail");

    const nodes = (useWorkflow.getState().workflowJson as typeof doc).nodes as Array<{ parameters: Record<string, unknown> }>;
    expect(nodes[0]!.parameters).toEqual({ to: "x" });
    expect(useWorkflow.getState().dirty).toBe(false);
    expect(useComposer.getState().connectionNeeds).toEqual({});
    expect(api.listConnections).not.toHaveBeenCalled();
    expect(composerStream.mock.calls.at(-1)![0].message).toBe(
      "(canvas note) Gmail is now connected — re-test the step that needed it.",
    );
  });
});

describe("the composer's session token while a build runs", () => {
  it("is handed over at once when this account's sessions change, and no longer once the build is done", async () => {
    const hand = vi.mocked(agent.refreshSessionToken);
    hand.mockReset();
    let finish = () => undefined as void;
    composerAttach.mockImplementation(async function* () {
      yield { event: "session", data: { session_id: "c-1" }, seq: 1 };
      await new Promise<void>((resolve) => (finish = resolve));
    });
    const building = useComposer.getState().attach();
    await vi.waitFor(() => expect(useComposer.getState().sessionId).toBe("c-1"));
    expect(hand).not.toHaveBeenCalled();
    announceSessionsChanged();
    expect(hand.mock.calls).toEqual([["c-1"]]);

    finish();
    await building;
    announceSessionsChanged();
    expect(hand).toHaveBeenCalledTimes(1);
  });
});

describe("an error of an earlier message, replayed", () => {
  const failed: agent.SequencedComposerEvent[] = [
    { event: "user_message", data: { text: "Build it" }, seq: 1 },
    { event: "error", data: { message: "Anthropic returned a server error." }, seq: 2 },
    { event: "done", data: { session_id: "c-1", duration_ms: 1 }, seq: 3 },
  ];

  it("is gone once a later message was answered", async () => {
    composerAttach.mockImplementation(
      scripted([
        ...failed,
        { event: "user_message", data: { text: "Again" }, seq: 4 },
        { event: "assistant_text", data: { text: "Built." }, seq: 5 },
        { event: "done", data: { session_id: "c-1", duration_ms: 1 }, seq: 6 },
        { event: "replayed", data: {}, seq: 6 },
      ]),
    );
    await useComposer.getState().attach("wf-1");
    expect(useComposer.getState().failure).toBeNull();
  });

  it("stays while it is the last thing that happened", async () => {
    composerAttach.mockImplementation(scripted([...failed, { event: "replayed", data: {}, seq: 3 }]));
    await useComposer.getState().attach("wf-1");
    expect(useComposer.getState().failure).toBe("Anthropic returned a server error.");
  });
});

describe("a connection that breaks", () => {
  const session = (seq: number): agent.SequencedComposerEvent => ({ event: "session", data: { session_id: "c-1" }, seq });
  const text = (words: string, seq: number): agent.SequencedComposerEvent => ({
    event: "assistant_text",
    data: { text: words },
    seq,
  });
  const done = (seq: number): agent.SequencedComposerEvent => ({
    event: "done",
    data: { session_id: "c-1", duration_ms: 1 },
    seq,
  });
  const replayed = (seq: number): agent.SequencedComposerEvent => ({ event: "replayed", data: {}, seq });
  /** The events, then what a browser's stream does when the connection goes. */
  const cut = (events: agent.SequencedComposerEvent[]) =>
    async function* () {
      for (const evt of events) yield evt;
      throw new TypeError("network error");
    };
  const said = () => useComposer.getState().thread.map((e) => ("text" in e ? `${e.kind}: ${e.text}` : e.kind));

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("is picked up where it broke, and the answer is whole", async () => {
    composerStream.mockImplementation(cut([session(4), text("One ", 6), text("two ", 7)]));
    composerAttach.mockImplementation(scripted([session(9), text("three ", 8), replayed(8), text("four", 9), done(10)]));
    const sending = useComposer.getState().send("Count", "wf-1");
    await vi.advanceTimersByTimeAsync(900);
    expect(composerAttach).not.toHaveBeenCalled();
    expect(useComposer.getState().streaming).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    await sending;

    expect(composerAttach.mock.calls.map(([where]) => where)).toEqual([
      { sessionId: "c-1", workflowId: "wf-1", scratch: false, lastEventSeq: 7 },
    ]);
    expect(said()).toEqual(["user: Count", "text: One two three four"]);
    expect(useComposer.getState()).toMatchObject({ failure: null, streaming: false });
  });

  it("before the first word shows the person's message once", async () => {
    composerStream.mockImplementation(cut([session(4)]));
    composerAttach.mockImplementation(
      scripted([session(6), { event: "user_message", data: { text: "Count" }, seq: 5 }, text("One", 6), replayed(6), done(7)]),
    );
    const sending = useComposer.getState().send("Count", "wf-1");
    await vi.advanceTimersByTimeAsync(1_000);
    await sending;
    expect(composerAttach.mock.calls[0]![0].lastEventSeq).toBe(4);
    expect(said()).toEqual(["user: Count", "text: One"]);
  });

  it("because the browser went offline is picked up when it is back", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    composerStream.mockImplementation(cut([session(0), text("One", 2)]));
    composerAttach.mockImplementation(scripted([replayed(2), done(3)]));
    const sending = useComposer.getState().send("Count", "wf-1");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(composerAttach).not.toHaveBeenCalled();
    online.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await sending;
    expect(composerAttach).toHaveBeenCalledTimes(1);
    expect(useComposer.getState().failure).toBeNull();
  });

  it("is noticed when the stream just ends, without its closing frame", async () => {
    composerStream.mockImplementation(scripted([session(0), text("One ", 2)]));
    composerAttach.mockImplementation(scripted([session(3), text("two", 3), done(4), replayed(4)]));
    const sending = useComposer.getState().send("Count", "wf-1");
    await vi.advanceTimersByTimeAsync(1_000);
    await sending;
    expect(composerAttach.mock.calls[0]![0].lastEventSeq).toBe(2);
    expect(said()).toEqual(["user: Count", "text: One two"]);
    expect(useComposer.getState().failure).toBeNull();
  });

  it("is not what a refused message is: nothing of the answer running in another tab is read in", async () => {
    composerStream.mockImplementation(
      scripted([{ event: "error", data: { message: "This session is already handling a message." }, seq: 0 }]),
    );
    await useComposer.getState().send("Count", "wf-1");
    expect(composerAttach).not.toHaveBeenCalled();
    expect(useComposer.getState().failure).toBe("This session is already handling a message.");
  });

  it("while nobody was looking: opening the conversation says its last answer never came to its end", async () => {
    composerAttach.mockImplementation(
      scripted([session(2), { event: "user_message", data: { text: "Count" }, seq: 1 }, text("One", 2), replayed(2)]),
    );
    await useComposer.getState().attach("wf-1");
    expect(composerAttach).toHaveBeenCalledTimes(1);
    expect(useComposer.getState().failure).toBe("The composer stopped before it was done. Send a message to carry on.");
  });

  it.each([
    ["with an error", cut([replayed(2), text(" two", 3)])],
    ["without its closing frame", scripted([replayed(2), text(" two", 3)])],
    [
      "at the door",
      async function* () {
        yield text(" two", 3);
        throw new Error("Composer error 502");
      },
    ],
  ])("a second time, %s, says what helps, and tries no more", async (_how, again) => {
    composerStream.mockImplementation(cut([session(0), text("One", 2)]));
    composerAttach.mockImplementation(again);
    const sending = useComposer.getState().send("Count", "wf-1");
    await vi.advanceTimersByTimeAsync(120_000);
    await sending;
    expect(composerAttach).toHaveBeenCalledTimes(1);
    expect(said()).toEqual(["user: Count", "text: One two"]);
    expect(useComposer.getState().failure).toBe(
      "The connection to the composer broke. Reload the page soon to see how far it got: it stops after 90 seconds without an open page.",
    );
  });

  it("with an answer that never came to its end says so", async () => {
    composerStream.mockImplementation(cut([session(0), text("One", 2)]));
    composerAttach.mockImplementation(scripted([session(2), replayed(2)]));
    const sending = useComposer.getState().send("Count", "wf-1");
    await vi.advanceTimersByTimeAsync(1_000);
    await sending;
    expect(useComposer.getState().failure).toBe("The composer stopped before it was done. Send a message to carry on.");
  });

  it("never sends the message a second time, even when the server forgot the conversation", async () => {
    composerStream.mockImplementation(cut([session(0), text("One", 2)]));
    composerAttach.mockImplementation(
      scripted([{ event: "error", data: { message: "Unknown or expired session — start a new one." }, seq: 0 }]),
    );
    const sending = useComposer.getState().send("Count", "wf-1");
    await vi.advanceTimersByTimeAsync(1_000);
    await sending;
    expect(composerStream).toHaveBeenCalledTimes(1);
    expect(useComposer.getState()).toMatchObject({
      sessionId: undefined,
      failure: "The composer stopped before it was done. Send a message to carry on.",
    });
  });

  it("before the server answered leaves nothing to pick up", async () => {
    composerStream.mockImplementation(cut([]));
    await useComposer.getState().send("Count", "wf-1");
    expect(composerAttach).not.toHaveBeenCalled();
    expect(useComposer.getState().failure).toBe("Can't reach the composer. Check your connection, then try again.");
  });

  it("after the last word is no loss", async () => {
    composerStream.mockImplementation(cut([session(0), text("One", 2), done(3)]));
    await useComposer.getState().send("Count", "wf-1");
    expect(composerAttach).not.toHaveBeenCalled();
    expect(useComposer.getState().failure).toBeNull();
  });

  it("while an idle conversation is being read back goes on from there, and nothing counts as stopped", async () => {
    composerAttach
      .mockImplementationOnce(cut([session(3), { event: "user_message", data: { text: "Count" }, seq: 1 }, text("One", 2)]))
      .mockImplementationOnce(scripted([session(3), done(3), replayed(3)]));
    const opening = useComposer.getState().attach("wf-1");
    await vi.advanceTimersByTimeAsync(1_000);
    await opening;
    expect(composerAttach.mock.calls.map(([where]) => where.lastEventSeq)).toEqual([0, 2]);
    expect(said()).toEqual(["user: Count", "text: One"]);
    expect(useComposer.getState().failure).toBeNull();
  });

  it("before any of the history came starts it from the beginning", async () => {
    composerAttach
      .mockImplementationOnce(cut([session(3)]))
      .mockImplementationOnce(
        scripted([session(3), { event: "user_message", data: { text: "Count" }, seq: 1 }, text("One", 2), done(3), replayed(3)]),
      );
    const opening = useComposer.getState().attach("wf-1");
    await vi.advanceTimersByTimeAsync(1_000);
    await opening;
    expect(composerAttach.mock.calls[1]![0].lastEventSeq).toBe(0);
    expect(said()).toEqual(["user: Count", "text: One"]);
  });

  it("on a page that joined a running answer says when that one never came to its end", async () => {
    composerAttach
      .mockImplementationOnce(
        cut([session(2), { event: "user_message", data: { text: "Count" }, seq: 1 }, replayed(1), text("One", 2)]),
      )
      .mockImplementationOnce(scripted([session(2), replayed(2)]));
    const opening = useComposer.getState().attach("wf-1");
    await vi.advanceTimersByTimeAsync(1_000);
    await opening;
    expect(useComposer.getState().failure).toBe("The composer stopped before it was done. Send a message to carry on.");
  });

  it("is not picked up on a page that was left meanwhile", async () => {
    composerStream.mockImplementation(cut([session(0), text("One", 2)]));
    const sending = useComposer.getState().send("Count", "wf-1");
    await vi.advanceTimersByTimeAsync(500);
    useComposer.getState().reset();
    await vi.advanceTimersByTimeAsync(120_000);
    await sending;
    expect(composerAttach).not.toHaveBeenCalled();
    expect(useComposer.getState()).toMatchObject({ failure: null, thread: [] });
  });

  it("is not what a refusal is: its own words are shown", async () => {
    composerStream.mockImplementation(async function* () {
      yield session(0);
      throw new Error("Something went wrong on our side.");
    });
    await useComposer.getState().send("Count", "wf-1");
    expect(composerAttach).not.toHaveBeenCalled();
    expect(useComposer.getState().failure).toBe("Something went wrong on our side.");
  });
});

describe("each unsaved workflow's own chat", () => {
  const A = "0f0f0f0f-0000-4000-8000-000000000001";
  const B = "0f0f0f0f-0000-4000-8000-000000000002";
  const answered = (id: string): agent.SequencedComposerEvent[] => [
    { event: "session", data: { session_id: id }, seq: 0 },
    { event: "done", data: { session_id: id, duration_ms: 1 }, seq: 1 },
  ];
  beforeEach(() => sessionStorage.clear());

  it("is opened and written to by the draft's name, and stays its own", async () => {
    composerAttach.mockImplementation(scripted([]));
    await useComposer.getState().attach(undefined, A);
    composerStream.mockImplementation(scripted(answered("s-a")));
    await useComposer.getState().send("A digest");
    expect(composerAttach.mock.calls[0]![0]).toMatchObject({ scratch: true, draftId: A });
    expect(composerStream.mock.calls[0]![0]).toMatchObject({ draftId: A, sessionId: undefined });

    useComposer.getState().reset();
    await useComposer.getState().attach(undefined, B);
    await useComposer.getState().send("Another");
    expect(composerStream.mock.calls[1]![0]).toMatchObject({ draftId: B, sessionId: undefined });

    useComposer.getState().reset();
    composerAttach.mockClear();
    await useComposer.getState().attach(undefined, A);
    expect(composerAttach.mock.calls[0]![0]).toMatchObject({ draftId: A, sessionId: "s-a" });
  });

  it("names no draft once the workflow is saved", async () => {
    composerAttach.mockImplementation(scripted([]));
    await useComposer.getState().attach("wf-1", undefined);
    await useComposer.getState().send("Go on", "wf-1");
    expect(composerStream.mock.calls[0]![0].draftId).toBeUndefined();
  });
});
