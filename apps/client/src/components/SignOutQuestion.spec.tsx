import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { useSignOut } from "@/components/SignOutQuestion";
import { draftKeyOf, editedWorkflows, newWorkflowDrafts, saveDraft } from "@/lib/drafts";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";
import { toast } from "@/lib/toast";
import { useAuth } from "@/store/useAuth";

vi.mock("@/api/client", async (importOriginal) => ({ ...(await importOriginal<typeof api>()), signOut: vi.fn() }));
vi.mock("@/lib/toast", () => ({ toast: { error: vi.fn() } }));

function Page() {
  const { signOutHere, question } = useSignOut();
  return (
    <main>
      <button onClick={() => void signOutHere()}>Leave</button>
      {question}
    </main>
  );
}

let kept = 0;
const keep = (name: string, workflowId: string | null = `wf_${name}`) =>
  saveDraft("u1", draftKeyOf("u1", workflowId, `tab${++kept}`), {
    ir: { nodes: [] },
    name,
    savedAt: new Date(Date.parse("2026-12-22T09:00:00.000Z") - kept * 60_000).toISOString(),
  });
const leave = async () => {
  const user = userEvent.setup();
  render(<Page />);
  await user.click(screen.getByRole("button", { name: "Leave" }));
  return user;
};

const signedInAs = (sub: string) =>
  writeLocalSession(`h.${btoa(JSON.stringify({ sub })).replace(/=+$/, "")}.s`, new Date(Date.now() + 3_600_000).toISOString());
/** The page loaded while u1 was signed in. */
const pageOfU1 = () => useAuth.setState({ user: { id: "u1", email: "xenia@example.com", name: "Xenia" } });
// jsdom refuses to reload, so the whole object is swapped.
const reload = vi.fn();
const { location } = window;

beforeEach(() => {
  signedInAs("u1");
  reload.mockClear();
  Object.defineProperty(window, "location", { configurable: true, value: { ...location, reload } });
  vi.mocked(api.signOut).mockResolvedValue();
});
afterEach(() => {
  Object.defineProperty(window, "location", { configurable: true, value: location });
  useAuth.setState({ user: null });
  clearLocalSession();
  localStorage.clear();
});

const aloud = () => document.querySelector('[aria-live="polite"]')!.textContent;

describe("signing out on purpose", () => {
  it("asks nothing without unsaved edits", async () => {
    await leave();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(api.signOut).toHaveBeenCalledTimes(1);
  });

  it("asks once with them, focus on Cancel, and does nothing until it is answered", async () => {
    keep("Invoice sync");
    keep("Lead router");
    const user = await leave();
    const dialog = screen.getByRole("dialog", { name: "Sign out?" });
    expect(dialog).toHaveTextContent("Your unsaved edits to “Invoice sync” and “Lead router” will be deleted from this browser.");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(api.signOut).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Leave" })).toHaveFocus();
    expect(api.signOut).not.toHaveBeenCalled();
    expect(editedWorkflows("u1")).toHaveLength(2);
  });

  it("signs out and deletes them on a yes, held as busy until the service answers", async () => {
    keep("Invoice sync");
    let answer = () => {};
    vi.mocked(api.signOut).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const user = await leave();
    const yes = screen.getByRole("button", { name: "Sign out and delete" });
    expect(aloud()).toBe("");
    await user.click(yes);
    expect(yes).toHaveAttribute("aria-disabled", "true");
    expect([yes.textContent, aloud()]).toEqual(["Signing out…", "Signing out…"]);
    await user.click(yes);
    expect(api.signOut).toHaveBeenCalledTimes(1);
    expect(editedWorkflows("u1")).toHaveLength(1);
    await act(async () => answer());
    expect(editedWorkflows("u1")).toHaveLength(0);
  });

  it("keeps them, and says why, when the service didn't confirm it", async () => {
    keep("Invoice sync");
    vi.mocked(api.signOut).mockRejectedValue(new Error("Can't reach the Sarati server."));
    const user = await leave();
    await user.click(screen.getByRole("button", { name: "Sign out and delete" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(toast.error).toHaveBeenCalledWith("Couldn't sign out", "Can't reach the Sarati server.");
    expect(editedWorkflows("u1")).toEqual(["Invoice sync"]);
  });

  it("still deletes them when another tab ended the session while it asked", async () => {
    keep("Invoice sync");
    const user = await leave();
    clearLocalSession();
    await user.click(screen.getByRole("button", { name: "Sign out and delete" }));
    expect(editedWorkflows("u1")).toEqual([]);
    expect(api.signOut).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it("asks, and deletes them, on a page whose session has already ended", async () => {
    keep("Invoice sync");
    pageOfU1();
    clearLocalSession();
    const user = await leave();
    expect(screen.getByRole("dialog", { name: "Sign out?" })).toHaveTextContent("“Invoice sync”");
    await user.click(screen.getByRole("button", { name: "Sign out and delete" }));
    expect(editedWorkflows("u1")).toEqual([]);
    expect(api.signOut).toHaveBeenCalledTimes(1);
  });

  it.each([["while it asked", true], ["before it was asked", false]])(
    "leaves somebody else's session and edits alone when they signed in from another tab %s",
    async (_, asked) => {
      keep("Invoice sync");
      saveDraft("u2", draftKeyOf("u2", "wf_2", "tab"), { ir: { nodes: [] }, name: "Yann's", savedAt: "2026-12-22T09:00:00.000Z" });
      pageOfU1();
      if (!asked) signedInAs("u2");
      const user = await leave();
      signedInAs("u2");
      expect(screen.getByRole("dialog", { name: "Sign out?" })).toHaveTextContent("“Invoice sync” will");
      await user.click(screen.getByRole("button", { name: "Sign out and delete" }));

      expect(api.signOut).not.toHaveBeenCalled();
      expect(reload).toHaveBeenCalledTimes(1);
      expect([editedWorkflows("u1"), editedWorkflows("u2")]).toEqual([[], ["Yann's"]]);
    },
  );

  it("names an edit another tab keeps while the question is up", async () => {
    keep("Invoice sync");
    await leave();
    keep("Lead router");
    act(() => void window.dispatchEvent(new Event("storage")));
    expect(screen.getByRole("dialog")).toHaveTextContent("“Invoice sync” and “Lead router”");
  });

  it.each<[string, Array<[string, string | null]>, string]>([
    ["a draft", [["Late payments", null]], "Your draft “Late payments” will be deleted. It's only in this browser."],
    ["a draft without a name", [["", null]], "Your draft “Untitled workflow” will be deleted. It's only in this browser."],
    ["several drafts", [["A", null], ["B", null], ["C", null]], "Your 3 drafts will be deleted. They're only in this browser."],
    ["a draft and edits", [["A", null], ["B", "b"]], "Your draft “A” and your unsaved edits to “B” will be deleted. They're only in this browser."],
    ["edits to three", [["A", "a"], ["B", "b"], ["C", "c"]], "Your unsaved edits to “A”, “B”, and “C” will be deleted from this browser."],
    ["one more than it names", [["A", "a"], ["B", "b"], ["C", "c"], ["D", "d"]], "to “A”, “B”, “C”, and 1 more workflow will"],
    ["many", [["A", "a"], ["B", "b"], ["C", "c"], ["D", "d"], ["E", "e"]], "to “A”, “B”, “C”, and 2 more workflows will"],
  ])("says it as the dashboard calls it for %s", async (_, drafts, words) => {
    for (const [name, id] of drafts) keep(name, id);
    await leave();
    expect(screen.getByRole("dialog")).toHaveTextContent(words);
  });

  it("asks about a draft too, and deletes it on a yes", async () => {
    keep("Late payments", null);
    const user = await leave();
    expect(api.signOut).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Sign out and delete" }));
    await waitFor(() => expect(newWorkflowDrafts("u1")).toEqual([]));
  });
});
