import { describe, expect, it, vi } from "vitest";
import { connectAppWithFeedback } from "@/lib/managedConnect";
import { useToasts } from "@/lib/toast";

describe("connectAppWithFeedback", () => {
  it("opens the sign-in popup before it returns to the click, so a blocker still sees the click", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);

    const connecting = connectAppWithFeedback("slack", "Slack");
    expect(open).toHaveBeenCalledOnce();

    await expect(connecting).resolves.toBeNull();
    expect(useToasts.getState().toasts.map((t) => t.title)).toEqual(["Sign-in popup was blocked"]);
  });
});
