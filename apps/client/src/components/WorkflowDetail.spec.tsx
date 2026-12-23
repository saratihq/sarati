import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import WorkflowDetail from "@/components/WorkflowDetail";
import { toast } from "@/lib/toast";

vi.mock("@/api/client", async (importOriginal) => ({ ...(await importOriginal<typeof api>()), getWorkflow: vi.fn() }));
vi.mock("@/lib/toast", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
let id: string;
const router = { push: vi.fn() };
vi.mock("next/navigation", () => ({ useParams: () => ({ id }), usePathname: () => `/workflows/${id}/runs`, useRouter: () => router }));

let asked: Record<string, { answer: (name: string) => void; refuse: () => void }>;

beforeEach(() => {
  id = "a";
  asked = {};
  vi.mocked(toast.error).mockClear();
  router.push.mockClear();
  vi.mocked(api.getWorkflow).mockImplementation(
    (wf) =>
      new Promise((resolve, reject) => {
        asked[wf] = { answer: (name) => resolve({ id: wf, name } as never), refuse: () => reject(new Error("Not Found")) };
      }),
  );
});

describe("WorkflowDetail", () => {
  it("says a workflow that can't be opened is not found and goes to the dashboard", async () => {
    render(<WorkflowDetail>page</WorkflowDetail>);
    await act(async () => asked.a!.refuse());
    expect(toast.error).toHaveBeenCalledWith("Workflow not found", expect.any(String));
    expect(router.push).toHaveBeenCalledWith("/");
  });

  it("does neither once the person has left for another page", async () => {
    const { unmount } = render(<WorkflowDetail>page</WorkflowDetail>);
    unmount();
    await act(async () => asked.a!.refuse());
    expect(toast.error).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("keeps the name of the workflow now open when the one before it answers late", async () => {
    const { rerender } = render(<WorkflowDetail>page</WorkflowDetail>);
    id = "b";
    rerender(<WorkflowDetail>page</WorkflowDetail>);
    await act(async () => asked.b!.answer("Second"));
    await act(async () => asked.a!.answer("First"));
    expect(screen.getByRole("link", { name: "Second" })).toBeInTheDocument();
  });
});
