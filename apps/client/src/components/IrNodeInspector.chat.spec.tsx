import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import IrNodeInspector from "@/components/IrNodeInspector";
import { LOCAL_SESSION_COOKIE } from "@/lib/localSession";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("./NodeCatalogPanel", () => ({ catalogEntryFor: vi.fn(() => Promise.resolve(null)) }));

const FIXED = "This workflow couldn't answer. Its owner can see why in its runs.";
const STEPS = [
  { step_index: 0, kind: "tool", tool: "lookup", input: { id: 7 }, output: "tool-ran" },
  { step_index: 1, kind: "final", text: "here you go" },
];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const streamed = () =>
  new Response(STEPS.map((step, i) => `id: ${i + 1}\ndata: ${JSON.stringify(step)}\n\n`).join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });

// The service over `fetch`: `answers` by "METHOD /path", every other call a 404. Returns what was asked, in order.
function service(answers: Record<string, () => Response>) {
  const asked: { call: string; authorization: string | undefined; session: string | null }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      const { pathname, searchParams } = new URL(url);
      const call = `${init?.method ?? "GET"} ${pathname}`;
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, string>) : {};
      asked.push({
        call,
        authorization: (init?.headers as Record<string, string> | undefined)?.Authorization,
        session: searchParams.get("session_id") ?? body.sessionId ?? body.session_id ?? null,
      });
      return Promise.resolve(answers[call]?.() ?? json(404, { detail: "Not Found" }));
    }),
  );
  return asked;
}

function open(node: Record<string, unknown>): void {
  const doc = { version: "1", name: "chat", nodes: [{ type_version: 1, parameters: {}, position: { x: 0, y: 0 }, metadata: {}, ...node }], edges: [] };
  useWorkflow.setState({ workflowId: "wf1", workflowJson: doc, workflowIr: structuredClone(doc) });
  render(<IrNodeInspector nodeId={node.id as string} onClose={() => {}} />);
}

beforeEach(() => {
  document.cookie = `${LOCAL_SESSION_COOKIE}=caller-jwt; Path=/`;
});

describe("trying a live chat in the editor", () => {
  async function say(text: string): Promise<HTMLElement> {
    open({ id: "trigger", name: "Chat", node_type: "orchestr:chat" });
    const panel = await screen.findByTestId("chat-tryit");
    await userEvent.type(within(panel).getByLabelText("Chat message"), `${text}{Enter}`);
    return panel;
  }

  it("listens as the signed-in person before it sends the message, and shows the steps and the reply", async () => {
    const asked = service({
      "GET /api/workflows/wf1": () => json(200, { id: "wf1", live_version: 1 }),
      "GET /api/chat/wf1/production/events": streamed,
      "POST /api/chat/wf1/production": () => json(200, { run_id: "r1", session_id: "s", reply: "here you go" }),
    });
    const panel = await say("hello");
    expect(await within(panel).findByTestId("chat-tryit-reply")).toHaveTextContent("here you go");
    expect(within(panel).getByTestId("agent-step-tool")).toHaveTextContent("tool-ran");

    const chat = asked.filter(({ call }) => call.includes("/api/chat/"));
    expect(chat.map(({ call }) => call)).toEqual(["GET /api/chat/wf1/production/events", "POST /api/chat/wf1/production"]);
    expect(chat[0]!.authorization).toBe("Bearer caller-jwt");
    expect(chat[0]!.session).toBeTruthy();
    expect(chat[1]!.session).toBe(chat[0]!.session);
  });

  it("says that a switched-off workflow answers nobody, and takes no message", async () => {
    const asked = service({
      "GET /api/workflows/wf1": () => json(200, { id: "wf1", live_version: 1, off_since: "2026-12-25T11:52:00.000Z" }),
    });
    open({ id: "trigger", name: "Chat", node_type: "orchestr:chat" });
    const panel = await screen.findByTestId("chat-tryit");
    expect(await within(panel).findByTestId("chat-tryit-switched-off")).toHaveTextContent(
      "This workflow is switched off, so its chat answers nobody. Switch it on, on the Overview page, to try it here.",
    );
    expect(within(panel).getByLabelText("Chat message")).toBeDisabled();
    expect(within(panel).getByRole("button", { name: "Send" })).toBeDisabled();
    expect(asked.filter(({ call }) => call.includes("/api/chat/"))).toEqual([]);
  });

  it("shows the run's own reason when the chat address says only that it failed", async () => {
    service({
      "GET /api/workflows/wf1": () => json(200, { id: "wf1", live_version: 1 }),
      "GET /api/chat/wf1/production/events": () => new Response("", { status: 200 }),
      "POST /api/chat/wf1/production": () => json(422, { detail: FIXED, run_id: "r1" }),
      "GET /api/runs/r1": () => json(200, { run_id: "r1", status: "error", error: "Code node threw: no card" }),
    });
    const panel = await say("hello");
    expect(await within(panel).findByTestId("chat-tryit-error")).toHaveTextContent("Code node threw: no card");
  });
});

describe("testing one agent in the editor", () => {
  it("listens as the signed-in person before the test starts", async () => {
    const asked = service({
      "GET /api/chat/wf1/draft/events": streamed,
      "POST /api/runs/test-agent": () => json(200, { outputs: { agent: { text: "here you go", steps: STEPS } } }),
    });
    open({ id: "agent", name: "Agent", node_type: "orchestr:agent" });
    await userEvent.click(await screen.findByTestId("agent-test-run"));
    expect(await screen.findByTestId("agent-step-tool")).toHaveTextContent("tool-ran");

    const test = asked.filter(({ call }) => call.includes("/draft/events") || call.includes("test-agent"));
    expect(test.map(({ call }) => call)).toEqual(["GET /api/chat/wf1/draft/events", "POST /api/runs/test-agent"]);
    expect(test[0]!.authorization).toBe("Bearer caller-jwt");
    expect(test[1]!.session).toBe(test[0]!.session);
  });
});
