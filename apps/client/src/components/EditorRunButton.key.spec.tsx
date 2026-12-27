import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import * as envApi from "@/api/environments";
import * as templatesApi from "@/api/templates";
import EditorRunButton from "@/components/EditorRunButton";
import { keyAppIn } from "@/lib/byoConnect";
import { useToasts } from "@/lib/toast";
import { useStepSamples } from "@/store/useStepSamples";
import { useWorkflow } from "@/store/useWorkflow";

vi.mock("@/components/NodeIcon", () => ({ default: () => null }));
vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  listNodeTypes: vi.fn(),
  runAsAccounts: vi.fn(),
  createTokenConnection: vi.fn(),
  listConnections: vi.fn(),
  testConnection: vi.fn(),
}));
vi.mock("@/api/environments", async (importOriginal) => ({ ...(await importOriginal<typeof envApi>()), deleteConnection: vi.fn() }));
vi.mock("@/api/templates", async (importOriginal) => ({ ...(await importOriginal<typeof templatesApi>()), getTemplate: vi.fn() }));
vi.mock("@/lib/byoConnect", async (importOriginal) => ({ ...(await importOriginal<object>()), keyAppIn: vi.fn() }));

const DRAFT = {
  name: "Which leads fit",
  nodes: [
    { id: "start", name: "Start", node_type: "orchestr:trigger", parameters: {} },
    { id: "ask", name: "Ask Claude", node_type: "claude.generate_text", parameters: { prompt: "Judge it" } },
  ],
  edges: [],
};
const CLAUDE = { slug: "claude", name: "Claude", scheme: { type: "apiKey", in: "header", name: "x-api-key" } as api.AuthScheme };

// The person's keys as the service holds them: one just saved counts as working until its app was asked.
let keys: Map<string, "active" | "error">;
let answers: PromiseWithResolvers<api.ConnectionTestResult>[];
let asked: Set<string>;
const verdict = (status: "active" | "error"): api.ConnectionTestResult =>
  status === "active" ? { ok: true, status } : { ok: false, status, detail: "invalid x-api-key" };
const answer = async (n: number, id: string, status: "active" | "error") => {
  keys.set(id, status);
  await act(async () => answers[n]!.resolve(verdict(status)));
};

const button = (name: string) => screen.queryByRole("button", { name });
const keyWindow = () => screen.queryByRole("dialog", { name: "Connect Claude" });
const enter = async (key: string) => {
  const field = within(keyWindow()!).getByTestId("byo-token");
  await userEvent.clear(field);
  await userEvent.type(field, key);
  await userEvent.click(within(keyWindow()!).getByRole("button", { name: "Connect" }));
};
const toasts = () => useToasts.getState().toasts.map(({ kind, title }) => [kind, title]);

let nth = 0;
beforeEach(async () => {
  vi.clearAllMocks();
  keys = new Map();
  answers = [];
  asked = new Set();
  useToasts.setState({ toasts: [] });
  useStepSamples.getState().clear();
  useWorkflow.getState().reset();
  useWorkflow.getState().resumeDraftIr(DRAFT);
  vi.mocked(keyAppIn).mockResolvedValue(CLAUDE);
  vi.mocked(api.listNodeTypes).mockResolvedValue({ node_types: [{ type: "claude.generate_text", category: "claude", parameters: {} }] as unknown as api.NodeTypeEntry[] });
  vi.mocked(api.runAsAccounts).mockImplementation(async () => {
    const id = [...keys].find(([, status]) => status === "active")?.[0] ?? null;
    return { steps: [{ node_id: "ask", node_name: "Ask Claude", app: "claude", state: id ? "only" : "none", connection_id: id, message: null } as api.StepAccount] };
  });
  vi.mocked(api.createTokenConnection).mockImplementation(async () => {
    const id = `key-${keys.size + 1}`;
    keys.set(id, "active");
    return { id, status: "active", provider: "claude" } as api.Connection;
  });
  vi.mocked(api.listConnections).mockImplementation(async () => ({ connections: [...keys].map(([id, status]) => ({ id, status, provider: "claude" }) as api.Connection) }));
  // The first answer for a key is the slow one; the old one is asked again before it is removed.
  vi.mocked(api.testConnection).mockImplementation((id) => {
    if (asked.has(id)) return Promise.resolve(verdict(keys.get(id)!));
    asked.add(id);
    answers.push(Promise.withResolvers());
    return answers.at(-1)!.promise;
  });
  vi.mocked(envApi.deleteConnection).mockImplementation(async (id) => {
    keys.delete(id);
    return undefined as never;
  });
  vi.mocked(templatesApi.getTemplate).mockResolvedValue({
    workflow: DRAFT,
    first_run: { does: [{ node_id: "ask", says: "Asks Claude about one lead" }] },
    setup: [],
  } as unknown as templatesApi.TemplateDetail);
  useWorkflow.setState({ templateSlug: `key-${++nth}`, ranForReal: false });
  render(<EditorRunButton onOpenStep={vi.fn()} />);
  await act(async () => {});
  await userEvent.click(button("Run")!);
  await waitFor(() => expect(button("Connect Claude")).toBeEnabled());
  await userEvent.click(button("Connect Claude")!);
});

it("keeps the key window until its key was checked, says in it that one doesn't work, and leaves only the one that does", async () => {
  await enter("wrong");
  await waitFor(() => expect(answers).toHaveLength(1));
  // Longer than the canvas waits before it asks again what its steps run as.
  await act(() => new Promise((r) => setTimeout(r, 400)));
  expect(keyWindow()).toBeInTheDocument();
  expect(button("Run now")).toBeNull();

  await answer(0, "key-1", "error");
  expect(within(keyWindow()!).getByText(/doesn't work/)).toBeInTheDocument();
  expect(within(keyWindow()!).getByText(/invalid x-api-key/)).toBeInTheDocument();
  expect(toasts()).toEqual([]);

  await enter("right");
  await waitFor(() => expect(answers).toHaveLength(2));
  expect(keyWindow()).toBeInTheDocument();
  await answer(1, "key-2", "active");
  await waitFor(() => expect(keyWindow()).toBeNull());
  expect([...keys]).toEqual([["key-2", "active"]]);
  expect(toasts()).toEqual([["success", "Connected Claude"]]);
  await waitFor(() => expect(button("Run now")).toBeEnabled());
  expect(button("Connect Claude")).toBeNull();
});

it("asks again what the step runs as when the window is closed before the answer, and once more when that comes", async () => {
  await enter("wrong");
  await waitFor(() => expect(answers).toHaveLength(1));
  await userEvent.keyboard("{Escape}");
  expect(keyWindow()).toBeNull();
  await waitFor(() => expect(button("Run now")).toBeEnabled());

  await answer(0, "key-1", "error");
  await waitFor(() => expect(button("Connect Claude")).toBeInTheDocument());
  expect(button("Run now")).toBeNull();
  expect(toasts()).toEqual([["error", "Claude is saved, but doesn't work"]]);
});

it("asks nothing again when the window is closed without a key", async () => {
  const before = vi.mocked(api.runAsAccounts).mock.calls.length;
  await userEvent.keyboard("{Escape}");
  expect(keyWindow()).toBeNull();
  expect(api.runAsAccounts).toHaveBeenCalledTimes(before);
  expect(button("Connect Claude")).toBeInTheDocument();
});
