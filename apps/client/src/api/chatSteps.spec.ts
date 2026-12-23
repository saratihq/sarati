import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, chatFailureOf, setActiveOrgId, streamChatEvents, type AgentStep } from "@/api/client";
import { LOCAL_SESSION_COOKIE } from "@/lib/localSession";

const API = "http://localhost:8001/api";
const FIXED = "This workflow couldn't answer. Its owner can see why in its runs.";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

// A stream the test feeds piece by piece, as a network would cut it.
function fedStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  return {
    response: new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    feed: (bytes: Uint8Array) => controller.enqueue(bytes),
    end: () => controller.close(),
  };
}

const bytes = (text: string) => new TextEncoder().encode(text);
const frame = (id: number, step: Partial<AgentStep>) => `id: ${id}\ndata: ${JSON.stringify(step)}\n\n`;

beforeEach(() => {
  document.cookie = `${LOCAL_SESSION_COOKIE}=caller-jwt; Path=/`;
});

afterEach(() => {
  setActiveOrgId(null);
  vi.useRealTimers();
});

describe("listening to a chat's agent steps", () => {
  it("asks as the signed-in person, in the active workspace, with the session id in the query", async () => {
    setActiveOrgId("org-1");
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(fedStream().response));
    vi.stubGlobal("fetch", fetchMock);

    const stream = streamChatEvents("wf 1", "production", "a&b", () => {});
    await stream.opened;

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`${API}/chat/wf%201/production/events?session_id=a%26b`);
    expect(init?.headers).toMatchObject({ Authorization: "Bearer caller-jwt", "X-Org-Id": "org-1", Accept: "text/event-stream" });
    stream.close();
  });

  it("hands over each step once it is whole, however the bytes are cut, and no keepalive", async () => {
    const source = fedStream();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(source.response)));
    const steps: AgentStep[] = [];
    const stream = streamChatEvents("wf1", "production", "s1", (step) => steps.push(step));
    await stream.opened;

    const sent = bytes(`\n${frame(1, { kind: "tool", tool: "lookup", output: "José" })}event: ping\ndata: 1\n\n${frame(2, { kind: "final", text: "done" })}`);
    for (const byte of sent) source.feed(Uint8Array.of(byte));
    source.end();

    await vi.waitFor(() => expect(steps).toHaveLength(2));
    expect(steps).toEqual([
      { kind: "tool", tool: "lookup", output: "José" },
      { kind: "final", text: "done" },
    ]);
  });

  it("hands over nothing once it is closed, not even a step that came with the one before", async () => {
    const source = fedStream();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(source.response)));
    const steps: AgentStep[] = [];
    const stream = streamChatEvents("wf1", "production", "s1", (step) => {
      steps.push(step);
      stream.close();
    });
    await stream.opened;
    source.feed(bytes(frame(1, { kind: "model" }) + frame(2, { kind: "final" })));
    source.end();

    await vi.waitFor(() => expect(steps).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(steps).toHaveLength(1);
  });

  it.each([
    ["is refused", () => Promise.resolve(json(404, { detail: "Workflow wf1 not found" }))],
    ["can't reach the server", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("says it opened, with no step and no error, when it %s", async (_name, answer) => {
    vi.stubGlobal("fetch", vi.fn(answer));
    const onStep = vi.fn();
    await expect(streamChatEvents("wf1", "production", "s1", onStep).opened).resolves.toBeUndefined();
    expect(onStep).not.toHaveBeenCalled();
  });

  it("keeps the message waiting two seconds at most when the stream is slow to open", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const opened = vi.fn();
    void streamChatEvents("wf1", "production", "s1", () => {}).opened.then(opened);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(opened).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).toHaveBeenCalled();
  });
});

describe("why a chat failed", () => {
  const failed = () => new ApiError(FIXED, 422, undefined, { detail: FIXED, run_id: "run-1" });

  it("is the run's own reason for someone who may read the run", async () => {
    const fetchMock = vi.fn((_url: string) => Promise.resolve(json(200, { run_id: "run-1", error: "Code node threw: no card" })));
    vi.stubGlobal("fetch", fetchMock);
    await expect(chatFailureOf(failed())).resolves.toBe("Code node threw: no card");
    expect(fetchMock.mock.calls[0]![0]).toBe(`${API}/runs/run-1`);
  });

  it("is the last failed step's reason when the run went on past it", async () => {
    const steps = [{ node_id: "a", error: "first" }, { node_id: "b", error: "no card for Ann" }, { node_id: "c", error: null }];
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json(200, { run_id: "run-1", status: "completed", error: null, steps }))));
    await expect(chatFailureOf(failed())).resolves.toBe("no card for Ann");
  });

  it("is what the chat address said when the run can't be read, or no run is named", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(json(404, { detail: "Run run-1 not found" })));
    vi.stubGlobal("fetch", fetchMock);
    await expect(chatFailureOf(failed())).resolves.toBe(FIXED);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(chatFailureOf(new ApiError("Chat workflow not found", 404, undefined, { detail: "Chat workflow not found" }))).resolves.toBe(
      "Chat workflow not found",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
