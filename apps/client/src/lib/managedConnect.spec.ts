import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { connectAppWithFeedback } from "@/lib/managedConnect";
import { useToasts } from "@/lib/toast";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  createManagedLink: vi.fn(),
}));

describe("connectAppWithFeedback", () => {
  beforeEach(() => useToasts.setState({ toasts: [] }));

  it("says what stopped the last try of an app, not of every try", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    await connectAppWithFeedback("slack", "Slack");
    await connectAppWithFeedback("slack", "Slack");
    await connectAppWithFeedback("gmail", "Gmail");
    expect(useToasts.getState().toasts.map(({ title }) => title)).toEqual([
      "Sign-in popup was blocked",
      "Sign-in popup was blocked",
    ]);
  });

  it("takes back what it said of the last try once the next one is under way", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await connectAppWithFeedback("slack", "Slack");
    expect(useToasts.getState().toasts).toHaveLength(1);
    open.mockReturnValue({ close: vi.fn() } as never);
    vi.mocked(api.createManagedLink).mockReturnValue(new Promise(() => undefined));
    void connectAppWithFeedback("slack", "Slack");
    await vi.waitFor(() => expect(api.createManagedLink).toHaveBeenCalled());
    expect(useToasts.getState().toasts).toEqual([]);
  });
});
