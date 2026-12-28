import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { connectAppWithFeedback } from "@/lib/managedConnect";
import { openSignInWindow } from "@/lib/signInWindow";
import { useToasts } from "@/lib/toast";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  createManagedLink: vi.fn(),
  getConnectionStatus: vi.fn(),
  deleteConnection: vi.fn(),
  connectionAccount: vi.fn(async () => ({ account: null })),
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

  it("says which account it was, by the name its app gives it", async () => {
    vi.spyOn(window, "open").mockReturnValue({ closed: false, focus: vi.fn(), close: vi.fn(), location: { href: "" } } as never);
    vi.mocked(api.createManagedLink).mockResolvedValue({ connection_id: "linked", redirect_url: "https://slack.example.com/" } as never);
    vi.mocked(api.getConnectionStatus).mockResolvedValue({ status: "active" } as never);
    vi.mocked(api.connectionAccount).mockResolvedValueOnce({
      account: { subject: "user", email: "nina@example.com", handle: null, name: "Nina", id: "190477365" },
      detail: "",
    });
    vi.useFakeTimers();
    const outcome = connectAppWithFeedback("sheets", "Sheets");
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(outcome).resolves.toBe("linked");
    vi.useRealTimers();
    expect(useToasts.getState().toasts).toEqual([expect.objectContaining({ title: "Connected Sheets", description: "Connected as nina@example.com." })]);
  });

  describe("ends", () => {
    const popup = { closed: false, focus: vi.fn(), close: vi.fn(), location: { href: "" } };
    const MINUTES = 3 * 60_000;

    beforeEach(() => {
      vi.useFakeTimers();
      popup.closed = false;
      vi.spyOn(window, "open").mockReturnValue(popup as never);
      vi.mocked(api.createManagedLink).mockResolvedValue({ connection_id: "linked", redirect_url: "https://slack.example.com/" } as never);
    });
    afterEach(() => vi.useRealTimers());

    const ends: { by: string; until: api.ConnectionLinkStatus[]; end: () => unknown; wait: number; says: string }[] = [
      { by: "another sign-in that takes the window", until: ["pending"], end: openSignInWindow, wait: 0, says: "Slack sign-in stopped" },
      { by: "a closed window", until: Array(4).fill("pending"), end: () => (popup.closed = true), wait: 8_000, says: "Sign-in window closed" },
      { by: "the time limit", until: Array(91).fill("pending"), end: () => undefined, wait: MINUTES + 2_000, says: "Slack sign-in timed out" },
      { by: "the app's no", until: ["failed"], end: () => undefined, wait: 2_000, says: "Slack didn't connect" },
    ];
    const run = async ({ until, end, wait }: (typeof ends)[number], last: api.ConnectionLinkStatus) => {
      const answers = [...until, last];
      vi.mocked(api.getConnectionStatus).mockImplementation(async () => ({ status: answers.shift()! }));
      const outcome = connectAppWithFeedback("slack", "Slack");
      await vi.waitFor(() => expect(popup.focus).toHaveBeenCalled());
      end();
      await vi.advanceTimersByTimeAsync(wait);
      const id = await outcome;
      expect(answers).toEqual([]);
      return { id, titles: useToasts.getState().toasts.map(({ title }) => title) };
    };

    it.each(ends)("by $by, and takes the unfinished connection back", async (way) => {
      await expect(run(way, "pending")).resolves.toEqual({ id: null, titles: [way.says] });
      expect(api.deleteConnection).toHaveBeenCalledExactlyOnceWith("linked");
    });

    it.each(ends)("by $by, and still counts where the account is connected by then", async (way) => {
      await expect(run(way, "active")).resolves.toEqual({ id: "linked", titles: ["Connected Slack"] });
      expect(api.deleteConnection).not.toHaveBeenCalled();
    });
  });
});
