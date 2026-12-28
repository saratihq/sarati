import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeTypeEntry } from "@/api/client";
import IrNodeInspector from "@/components/IrNodeInspector";
import { LOCAL_SESSION_COOKIE } from "@/lib/localSession";
import { useStepSamples } from "@/store/useStepSamples";
import { sampleScopeOf, useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn() }));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const { catalogEntryFor } = await import("./NodeCatalogPanel");

const SEND = "slack.send_channel_message";
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** The tests sent, each with the data it took along. */
let sent: { path: string; scope: unknown }[];
let refusal: Response | undefined;
const opened = vi.fn();

type Step = { id: string; name?: string; node_type?: string; parameters?: Record<string, unknown> };

/** Opens the last of `steps`, which run one after another; `tools` hang on it. */
async function open(steps: Step[], tools: Step[] = []): Promise<void> {
  const nodes = [...steps, ...tools].map((n) => ({ node_type: SEND, type_version: 1, parameters: {}, position: { x: 0, y: 0 }, metadata: {}, ...n }));
  const last = steps.at(-1)!.id;
  const edges = [
    ...steps.slice(1).map((n, i) => ({ id: `e${i}`, source_node_id: steps[i]!.id, target_node_id: n.id })),
    ...tools.map((n) => ({ id: `t-${n.id}`, source_node_id: last, target_node_id: n.id, port_type: "tool" })),
  ];
  const doc = { version: "1", name: "doc", nodes, edges };
  useWorkflow.setState({ workflowId: null, workflowJson: doc, workflowIr: structuredClone(doc) });
  render(<IrNodeInspector nodeId={last} onClose={() => {}} onOpenStep={opened} />);
  await waitFor(() => expect(testButton()).toBeEnabled());
}

const testButton = () => screen.queryByTestId("test-step-button") ?? screen.getByTestId("agent-test-run");
const question = () => screen.queryByTestId("empty-values-question");
const asks = () => within(question()!).getByRole("alert").textContent;
const choices = () => within(question()!).getAllByRole("button").map((b) => b.textContent);
const answer = (name: string | RegExp) => userEvent.click(within(question()!).getByRole("button", { name }));
const got = (id: string, output: unknown) => act(() => useStepSamples.getState().setSample(sampleScopeOf(useWorkflow.getState()), id, output));

const START = { id: "start", name: "Start", node_type: "orchestr:webhook" };
const FETCH = { id: "fetch", name: "Fetch orders" };
const send = (text: string) => ({ id: "send", name: "Send", parameters: { text } });

beforeEach(() => {
  sent = [];
  refusal = undefined;
  opened.mockClear();
  useStepSamples.getState().clear();
  document.cookie = `${LOCAL_SESSION_COOKIE}=live; Path=/`;
  vi.mocked(catalogEntryFor).mockResolvedValue({ type: SEND, name: "Send", parameters: { text: { type: "SHORT_TEXT", label: "Message" } } } as unknown as NodeTypeEntry);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const { pathname } = new URL(url);
      if (!/\/test-(step|agent)$/.test(pathname)) return Promise.resolve(json(404, { detail: "Not Found" }));
      sent.push({ path: pathname.split("/").at(-1)!, scope: (JSON.parse(String(init?.body)) as { sample_scope: unknown }).sample_scope });
      if (refusal) return Promise.resolve(refusal);
      return Promise.resolve(json(200, { outputs: { send: { ok: true }, agent: { text: "done", steps: [] } } }));
    }),
  );
});

describe("testing a step with a required field left empty", () => {
  it("names the field as the form does, in the hint and in the line below the button", async () => {
    const parameters = { sendUpdates: { type: "SHORT_TEXT", label: "Notify guests", required: true }, calendar_id: { type: "SHORT_TEXT", required: true } };
    vi.mocked(catalogEntryFor).mockResolvedValue({ type: SEND, name: "Send", parameters } as unknown as NodeTypeEntry);
    const doc = { version: "1", name: "doc", nodes: [{ ...START, position: { x: 0, y: 0 } }, { ...send(""), node_type: SEND, parameters: {}, position: { x: 0, y: 0 } }], edges: [{ id: "e", source_node_id: "start", target_node_id: "send" }] };
    useWorkflow.setState({ workflowId: null, workflowJson: doc, workflowIr: structuredClone(doc) });
    render(<IrNodeInspector nodeId="send" onClose={() => {}} onOpenStep={opened} />);

    expect(await screen.findByTestId("test-step-required-block")).toHaveTextContent("Fill Notify guests, Calendar ID before testing this step.");
    expect(testButton()).toHaveAttribute("title", "Fill the required fields first: Notify guests, Calendar ID");
    for (const name of ["Notify guests", "Calendar ID"]) expect(screen.getByText(name, { exact: false, selector: "label" })).toBeInTheDocument();
  });
});

describe("testing a step that reads one with no data yet", () => {
  it("sends nothing and asks", async () => {
    await open([START, FETCH, send("{{fetch.total}}")]);
    await userEvent.click(testButton());
    expect(asks()).toBe("There's no data from Fetch orders yet, so this step would run with empty values.");
    expect(choices()).toEqual(["Test Fetch orders first", "Run with empty values"]);
    expect(testButton()).toHaveFocus();
    expect(sent).toEqual([]);
  });

  it("goes to that step", async () => {
    await open([START, FETCH, send("{{fetch.total}}")]);
    await userEvent.click(testButton());
    await answer("Test Fetch orders first");
    expect(opened.mock.calls).toEqual([["fetch"]]);
    expect(sent).toEqual([]);
  });

  it("runs with empty values when told to, says so afterwards, and asks again the next time", async () => {
    await open([START, FETCH, send("{{fetch.total}}")]);
    await userEvent.click(testButton());
    await answer("Run with empty values");
    expect(await screen.findByText(/^Empty values were used for Fetch orders/)).toBeInTheDocument();
    expect(sent).toEqual([{ path: "test-step", scope: { fetch: {} } }]);
    expect(question()).toBeNull();
    await userEvent.click(testButton());
    expect(question()).not.toBeNull();
    expect(screen.queryByText(/^Empty values were used/)).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("keeps the focus where the test is once it is answered", async () => {
    await open([START, FETCH, send("{{fetch.total}}")]);
    await userEvent.click(testButton());
    const around = question()!.parentElement!;
    await answer("Run with empty values");
    expect(around).toHaveFocus();
  });

  it("names them all in the order they run, and the button goes to the earliest", async () => {
    await open([START, FETCH, { id: "price", name: "Price" }, send("{{price.sum}} {{fetch.total}}")]);
    await userEvent.click(testButton());
    expect(asks()).toMatch(/^There's no data from Fetch orders and Price yet/);
    expect(choices()[0]).toBe("Test Fetch orders first");
  });

  it("doesn't ask when nothing is missing", async () => {
    got("fetch", { total: 5 });
    await open([START, FETCH, send("{{fetch.total}}")]);
    await userEvent.click(testButton());
    await screen.findByTestId("test-step-output");
    expect(question()).toBeNull();
    expect(sent).toEqual([{ path: "test-step", scope: { fetch: { total: 5 } } }]);
  });

  it("stops asking once the data is there or is no longer read", async () => {
    await open([START, FETCH, send("{{fetch.total}}")]);
    await userEvent.click(testButton());
    got("fetch", { total: 5 });
    expect(question()).toBeNull();
    act(() => useStepSamples.getState().clearSample("fetch"));
    expect(question()).toBeNull();
    await userEvent.click(testButton());
    act(() => useWorkflow.getState().updateIrNode("send", { parameters: { text: "hello" } }));
    expect(question()).toBeNull();
    expect(sent).toEqual([]);
  });

  it("offers no step for the item of a loop", async () => {
    await open([START, { id: "each", name: "Each", node_type: "orchestr:loop" }, send("{{item.id}}")]);
    await userEvent.click(testButton());
    expect(asks()).toMatch(/^There's no data from {{item}} yet/);
    expect(choices()).toEqual(["Run with empty values"]);
  });
});

describe("testing a step that reads the trigger before it has a sample event", () => {
  it.each(["orchestr:webhook", "orchestr:schedule"])("leads to the sample of a trigger that has one: %s", async (node_type) => {
    await open([{ ...START, node_type }, send("{{trigger.email}}")]);
    await userEvent.click(testButton());
    expect(asks()).toBe("There's no data from Start yet, so this step would run with empty values.");
    expect(choices()).toEqual(["Load a sample event first", "Run with empty values"]);
    await answer("Load a sample event first");
    expect(opened.mock.calls).toEqual([["start"]]);
  });

  it.each(["orchestr:trigger", "orchestr:chat", "orchestr:tool_trigger"])("takes a pasted one for a trigger that has none: %s", async (node_type) => {
    await open([{ ...START, node_type }, send("{{trigger.email}}")]);
    await userEvent.click(testButton());
    expect(asks()).toMatch(/empty values\. Paste a sample event to run it with\.$/);
    expect(choices()).toEqual(["Use as sample", "Run with empty values"]);
    await userEvent.click(within(question()!).getByLabelText("Sample event JSON"));
    await userEvent.paste('{"email": "sara@acme.com"}');
    const around = question()!.parentElement!;
    await answer("Use as sample");
    expect(question()).toBeNull();
    expect(around).toHaveFocus();
    expect(sent).toEqual([]);
    await userEvent.click(testButton());
    await screen.findByTestId("test-step-output");
    expect(sent).toEqual([{ path: "test-step", scope: { trigger: { email: "sara@acme.com" } } }]);
  });
});

it("goes on to the next step once the trigger's event is pasted, with the focus still in the question", async () => {
  await open([{ ...START, node_type: "orchestr:trigger" }, FETCH, send("{{trigger.email}} {{fetch.total}}")]);
  await userEvent.click(testButton());
  expect(asks()).toMatch(/^There's no data from Start and Fetch orders yet/);
  await userEvent.click(within(question()!).getByLabelText("Sample event JSON"));
  await userEvent.paste("{}");
  await answer("Use as sample");
  expect(asks()).toBe("There's no data from Fetch orders yet, so this step would run with empty values.");
  expect(choices()).toEqual(["Test Fetch orders first", "Run with empty values"]);
  expect(question()).toHaveFocus();
});

describe("testing an agent", () => {
  const AGENT = { id: "agent", name: "Agent", node_type: "orchestr:agent", parameters: { input: "Sum up {{fetch.total}}" } };
  const task = () => screen.getByTestId("agent-test-task");

  it("asks the same, by the button and by Enter", async () => {
    await open([START, FETCH, AGENT]);
    await userEvent.click(testButton());
    expect(asks()).toBe("There's no data from Fetch orders yet, so this step would run with empty values.");
    await answer("Test Fetch orders first");
    expect(opened.mock.calls).toEqual([["fetch"]]);
    got("fetch", 1);
    act(() => useStepSamples.getState().clearSample("fetch"));
    expect(question()).toBeNull();
    await userEvent.type(task(), "{Enter}");
    expect(question()).not.toBeNull();
    expect(sent).toEqual([]);
    await answer("Run with empty values");
    expect(await screen.findByTestId("agent-test-answer")).toHaveTextContent("done");
    expect(sent).toEqual([{ path: "test-agent", scope: { fetch: {} } }]);
  });

  it("doesn't need what its own task reads once another is typed", async () => {
    await open([START, FETCH, AGENT]);
    await userEvent.type(task(), "Say hello{Enter}");
    await screen.findByTestId("agent-test-answer");
    expect(sent).toEqual([{ path: "test-agent", scope: {} }]);
  });

  it("needs what its tools read whatever its task is", async () => {
    await open([START, FETCH, AGENT], [{ id: "lookup", name: "Look up", parameters: { text: "{{trigger.id}}" } }]);
    await userEvent.type(task(), "Say hello{Enter}");
    expect(asks()).toMatch(/^There's no data from Start yet/);
    expect(sent).toEqual([]);
  });
});

describe("a test the service refuses", () => {
  const TOO_LARGE = "The earlier steps' data is too large for a test of one step. Use Run to try the whole workflow.";
  const AGENT = { id: "agent", name: "Agent", node_type: "orchestr:agent", parameters: { input: "Hi", model: { provider: "claude", model: "claude-sonnet-5" } } };

  it.each([
    ["a step", send("Hi")],
    ["an agent", AGENT],
  ])("says what to do about data that is too large for %s", async (_, tested) => {
    await open([START, tested]);
    refusal = json(413, { detail: "Request body too large" });
    await userEvent.click(testButton());
    expect(await screen.findByText(TOO_LARGE)).toBeInTheDocument();
  });

  it("says anything else as the service does", async () => {
    await open([START, send("Hi")]);
    refusal = json(422, { detail: "HTTP 413: file too big for this app" });
    await userEvent.click(testButton());
    expect(await screen.findByText("HTTP 413: file too big for this app")).toBeInTheDocument();
  });
});

describe("the Test button while its test runs", () => {
  it("keeps the focus, says it is off, and starts no second test", async () => {
    let answer = (): void => undefined;
    const service = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url, init) =>
      String(url).endsWith("/test-step") ? new Promise((resolve) => (answer = () => resolve(service(url, init) as Promise<Response>))) : service(url, init),
    );
    await open([send("hello")]);
    act(() => testButton().focus());
    await userEvent.keyboard("{Enter}");
    expect(testButton()).toHaveFocus();
    expect(testButton()).toHaveAttribute("aria-disabled", "true");
    await userEvent.keyboard("{Enter}");
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/test-step"))).toHaveLength(1);
    await act(async () => answer());
    await waitFor(() => expect(testButton()).not.toHaveAttribute("aria-disabled"));
    expect(testButton()).toHaveFocus();
  });

  it.each([
    ["result", () => screen.getByTestId("test-step-output")],
    ["error", () => screen.getByRole("alert")],
  ])("brings its %s into view", async (kind, box) => {
    const seen: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      seen.push(this);
    };
    try {
      const service = vi.mocked(fetch).getMockImplementation()!;
      if (kind === "error")
        vi.mocked(fetch).mockImplementation((url, init) =>
          String(url).endsWith("/test-step") ? Promise.resolve(new Response(JSON.stringify({ detail: "No such channel" }), { status: 400 })) : service(url, init),
        );
      await open([send("hello")]);
      await userEvent.click(testButton());
      await waitFor(() => expect(box()).toBeInTheDocument());
      expect(seen.some((el) => el.contains(box()))).toBe(true);
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });
});
