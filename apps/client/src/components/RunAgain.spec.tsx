import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { AgainUnknown, RunAgainButton, RunAgainLinks, WhyNotAgain } from "@/components/RunAgain";

vi.mock("@/api/client", async (importOriginal) => ({ ...(await importOriginal<typeof api>()), runAgain: vi.fn() }));
const runAgain = vi.mocked(api.runAgain);

const PLAIN = { changed: [], added: [], gone: [], asked_again: [] };
const version = (number: number, over: Partial<api.AgainVersion> = {}): api.AgainVersion => ({
  ...{ version_id: `v${number}`, version_number: number, live: true, goes_on: PLAIN, in_the_way: null, variables: [], cannot_start: null },
  ...over,
});
const offer = (over: Partial<api.AgainOffer> = {}): api.AgainOffer => ({
  ...{ refusal: null, at_work: [], versions: [version(3)], done: [{ name: "Charge", rounds: null }], failed: [] },
  ...{ from: { name: "Post to Slack", round: null }, unsure: [], called: [], agents: [] },
  ...over,
});

const onStarted = vi.fn();
const onStale = vi.fn(() => Promise.resolve());
async function ask(over: Partial<api.AgainOffer> = {}) {
  const user = userEvent.setup();
  render(<RunAgainButton runId="u-ada:old" offer={offer(over)} onStarted={onStarted} onStale={onStale} />);
  await user.click(screen.getByRole("button", { name: "Run again" }));
  await screen.findByRole("dialog");
  const press = (name: string) => user.click(within(screen.getByRole("dialog")).getByRole("button", { name }));
  return { user, press };
}

describe("a failed run that can't be run again", () => {
  const run = { id: "u-ada:old", workflow_id: "w", source: "workflow" } as api.ListedRun;
  const why = (over: Partial<api.AgainOffer>) => render(<WhyNotAgain offer={offer(over)} run={run} />).container;

  it("leads to where its workflow is switched on", () => {
    expect(why({ refusal: "switched_off" })).toHaveTextContent(/^This workflow is switched off\. Switch it on to run this again\.$/);
    expect(screen.getByRole("link", { name: "Switch it on" })).toHaveAttribute("href", "/workflows/w/overview");
  });

  it("names the step it waits for, and says nothing where that goes without saying", () => {
    expect(why({ refusal: "at_work", at_work: ["Ask Ben"] })).toHaveTextContent('"Ask Ben" is still working. Once it is done, you can run this again.');
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(why({ refusal: "no_right" })).toBeEmptyDOMElement();
    expect(why({})).toBeEmptyDOMElement();
  });

  it("says so where it couldn't be checked, and checks again when asked to", async () => {
    let answer = () => {};
    const onRetry = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));
    render(<AgainUnknown onRetry={onRetry} />);
    expect(screen.getByRole("status")).toHaveTextContent(/^Couldn't check whether this can be run again\. Try again$/);
    const retry = screen.getByRole("button", { name: "Try again" });
    await userEvent.setup().click(retry);
    expect(retry).toHaveAttribute("aria-busy", "true");
    await act(async () => answer());
    expect(retry).not.toHaveAttribute("aria-busy");
    expect(onRetry).toHaveBeenCalledOnce();
  });
});

describe("running a failed run again", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runAgain.mockResolvedValue({ run_id: "new" });
  });

  it("goes on from the step that failed, with the live version, and opens the new run", async () => {
    const { press } = await ask();
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(/^This step is done and won't run again:\s*Charge$/);
    await press("Run again");
    expect(runAgain).toHaveBeenCalledExactlyOnceWith("u-ada:old", { version_id: "v3", from: "failure", variables: [] });
    await waitFor(() => expect(onStarted).toHaveBeenCalledExactlyOnceWith("new"));
  });

  it("asks once more before it starts over, with Back in focus and what happens twice in the warning", async () => {
    const { press } = await ask();
    expect(screen.queryByTestId("run-again-twice")).not.toBeInTheDocument();
    await press("From the beginning");
    expect(runAgain).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Run again from the beginning?" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Back" })).toHaveFocus();
    expect(screen.getByTestId("run-again-twice")).toHaveTextContent("This one happens twice: Charge");
    await press("Back");
    expect(screen.getByRole("dialog", { name: 'Run again from "Post to Slack"?' })).toBeInTheDocument();
    await press("From the beginning");
    await press("Run all again");
    expect(runAgain).toHaveBeenCalledExactlyOnceWith("u-ada:old", { version_id: "v3", from: "beginning", variables: [] });
  });

  it("asks once where nothing is done", async () => {
    const { press } = await ask({ done: [], from: null, versions: [version(3, { goes_on: null })] });
    expect(screen.queryByRole("button", { name: "From the beginning" })).not.toBeInTheDocument();
    await press("Run again");
    expect(runAgain).toHaveBeenCalledExactlyOnceWith("u-ada:old", { version_id: "v3", from: "beginning", variables: [] });
  });

  it("asks which way where a step failed and led on, though none is done", async () => {
    const failed = [{ name: "Charge", app: "HTTP", may_have_worked: true, no_answer: true, parts: [] }];
    const { press } = await ask({ done: [], failed });
    expect(screen.getByTestId("run-again-notes")).toHaveTextContent('"Charge" won\'t run again: it failed, and the run went on without it. It may still have worked, so check that.');
    expect(screen.queryByTestId("run-again-twice")).not.toBeInTheDocument();
    await press("From the beginning");
    expect(screen.getByTestId("run-again-twice")).toHaveTextContent(/^"Charge" got no answer, but it may have worked\. Check that first\.$/);
    await press("Run all again");
    expect(runAgain).toHaveBeenCalledExactlyOnceWith("u-ada:old", { version_id: "v3", from: "beginning", variables: [] });
  });

  it("only starts over where a step's result was too large to keep, and says that it worked", async () => {
    const { press } = await ask({ from: null, versions: [version(3, { goes_on: null, in_the_way: { why: "too_large", step: "Charge", rounds: null } })] });
    const dialog = screen.getByRole("dialog", { name: "Run again from the beginning?" });
    expect(dialog).toHaveTextContent('"Charge" worked, but its result was too large to keep. Unless it returns less now, the run stops there again.');
    expect(screen.getByTestId("run-again-twice")).toHaveTextContent("This one happens twice: Charge");
    await press("Run all again");
    expect(runAgain).toHaveBeenCalledExactlyOnceWith("u-ada:old", { version_id: "v3", from: "beginning", variables: [] });
  });

  it("warns of what may have worked alone; what was changed stands apart", async () => {
    await ask({
      versions: [version(3, { goes_on: { ...PLAIN, changed: ["Charge"] } })],
      unsure: [{ name: "Post to Slack", app: "Slack", no_answer: true, too_large: false }],
    });
    expect(screen.getByTestId("run-again-twice")).toHaveTextContent(/^Slack didn't answer, but it may have worked\. Look there first\.$/);
    expect(screen.getByTestId("run-again-notes")).toHaveTextContent(/^"Charge" was changed since\. It keeps its old result\.$/);
  });

  it("goes on with the version that is chosen", async () => {
    const { user, press } = await ask({ versions: [version(3), version(2, { live: false })] });
    await user.click(screen.getByText("As before, v2"));
    await press("Run again");
    expect(runAgain).toHaveBeenCalledExactlyOnceWith("u-ada:old", { version_id: "v2", from: "failure", variables: [] });
  });

  it("goes on with the earlier version where the live one can't, and starts over with the live one", async () => {
    const live = version(3, { goes_on: null, in_the_way: { why: "changed", step: "Charge", rounds: null } });
    const { press } = await ask({ versions: [live, version(2, { live: false })] });
    expect(screen.queryByText("As before, v2")).not.toBeInTheDocument();
    await press("From the beginning");
    await press("Run all again");
    expect(runAgain).toHaveBeenCalledExactlyOnceWith("u-ada:old", { version_id: "v3", from: "beginning", variables: [] });
  });

  it("names five steps, and the rest once asked", async () => {
    const names = Array.from({ length: 31 }, (_, i) => `Step ${i + 1}`);
    const { press } = await ask({ done: names.map((name) => ({ name, rounds: null })) });
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Step 1, Step 2, Step 3, Step 4, Step 5 and 26 more");
    expect(dialog).not.toHaveTextContent("Step 6");
    await press("and 26 more");
    expect(dialog).toHaveTextContent("Step 30, Step 31");
  });

  it("can't start while a variable has no value, and says so", async () => {
    await ask({ versions: [version(3, { cannot_start: "Production has no value for the variable \"channel\"." })] });
    expect(screen.getByRole("dialog")).toHaveTextContent('Production has no value for the variable "channel".');
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Run again" })).toBeDisabled();
  });

  it("opens the run a colleague's press started just before", async () => {
    runAgain.mockRejectedValue(new api.ApiError("This run was run again already.", 409, "run_again_already", { run_id: "theirs" }));
    const { press } = await ask();
    await press("Run again");
    await waitFor(() => expect(onStarted).toHaveBeenCalledExactlyOnceWith("theirs"));
    expect(onStale).toHaveBeenCalledOnce();
  });

  it("asks what it would do now before it says so, and only then opens", async () => {
    let answer = () => {};
    const drawn = (variables: string[]) => (
      <RunAgainButton
        runId="u-ada:old"
        offer={offer({ versions: [version(3, { variables })] })}
        onStarted={onStarted}
        onStale={() => new Promise<void>((resolve) => (answer = resolve))}
      />
    );
    const { rerender } = render(drawn([]));
    const button = screen.getByRole("button", { name: "Run again" });
    await userEvent.setup().click(button);
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    rerender(drawn(["channel"]));
    await act(async () => answer());
    expect(screen.getByRole("dialog")).toHaveTextContent('Variable "channel" was changed since');
  });

  it.each([
    [new api.ApiError("Couldn't run it again. Nothing was started.", 500, "run_again_not_started"), "Couldn't run it again. Nothing was started."],
    [new api.ApiError("Internal server error (ref 1a2b3c4d)", 500), "Something went wrong, but it may have started. Press again to see: it never starts twice."],
    [new Error("Can't reach the Sarati server."), "Something went wrong, but it may have started. Press again to see: it never starts twice."],
  ])("says that nothing was started only where that is certain", async (thrown, words) => {
    runAgain.mockRejectedValue(thrown);
    const { press } = await ask();
    await press("Run again");
    expect(await screen.findByText(words)).toBeInTheDocument();
    expect(onStarted).not.toHaveBeenCalled();
  });

  describe("once a variable was changed while it was open", () => {
    const changedSince = new api.ApiError("A variable has another value now. Look again before you run it.", 409, "run_again_variables_changed");
    const old = [version(3), version(2, { live: false })];
    /** Presses in vain, and is then offered `versions`. */
    async function pressAt(versions: api.AgainVersion[], choose?: string) {
      const user = userEvent.setup();
      let now = old;
      const drawn = () => <RunAgainButton runId="u-ada:old" offer={offer({ versions: now })} onStarted={onStarted} onStale={() => Promise.resolve(rerender(drawn()))} />;
      const { rerender } = render(drawn());
      const press = (name: string) => user.click(within(screen.getByRole("dialog")).getByRole("button", { name }));
      await user.click(screen.getByRole("button", { name: "Run again" }));
      await screen.findByRole("dialog");
      now = versions;
      if (choose) await user.click(screen.getByText(choose));
      runAgain.mockRejectedValueOnce(changedSince);
      await press("Run again");
      expect(await screen.findByText(changedSince.message)).toBeInTheDocument();
      return { press };
    }

    it("says what is new of the version that was chosen, and starts it with what it says now", async () => {
      const now = { variables: ["amount"], goes_on: { ...PLAIN, asked_again: ["Ask Nina"] } };
      const { press } = await pressAt([version(3), version(2, { live: false, ...now })], "As before, v2");
      expect(runAgain).toHaveBeenLastCalledWith("u-ada:old", { version_id: "v2", from: "failure", variables: [] });
      expect(screen.getByTestId("run-again-notes")).toHaveTextContent('"Ask Nina" will ask again, because something after it was changed.Variable "amount" was changed since: the remaining steps use the new value.');
      await press("Run again");
      expect(runAgain).toHaveBeenLastCalledWith("u-ada:old", { version_id: "v2", from: "failure", variables: ["amount"] });
    });

    const stuck = { goes_on: null, in_the_way: { why: "new_value" as const, step: "Support agent", rounds: null }, variables: ["amount"] };

    it("goes on with the other version where the chosen one can't any more, and never starts over unasked", async () => {
      const { press } = await pressAt([version(3), version(2, { live: false, ...stuck })], "As before, v2");
      await press("Run again");
      expect(runAgain).toHaveBeenLastCalledWith("u-ada:old", { version_id: "v3", from: "failure", variables: [] });
    });

    it("asks before it starts over where no version can go on any more", async () => {
      const { press } = await pressAt([version(3, stuck), version(2, { live: false, ...stuck })]);
      expect(screen.getByRole("dialog", { name: "Run again from the beginning?" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
      expect(screen.getByTestId("run-again-twice")).toHaveTextContent("This one happens twice: Charge");
      expect(runAgain).toHaveBeenCalledOnce();
      await press("Run all again");
      expect(runAgain).toHaveBeenLastCalledWith("u-ada:old", { version_id: "v3", from: "beginning", variables: ["amount"] });
    });
  });

  it("says why it couldn't, and asks anew what can be done since", async () => {
    runAgain.mockRejectedValue(new api.ApiError("Another version is live since.", 409, "run_again_version_changed"));
    const { press } = await ask();
    await press("Run again");
    expect(await screen.findByText("Another version is live since.")).toBeInTheDocument();
    expect(onStale).toHaveBeenCalledTimes(2);
    expect(onStarted).not.toHaveBeenCalled();
  });
});

describe("the runs one belongs with", () => {
  const step = (taken_over: boolean) => ({ taken_over }) as api.RunDetail["steps"][number];
  const said = (steps: api.RunDetail["steps"], status: api.RunStatus) => {
    const again_of = { run_id: "old", status: "error" as const, started_at: null };
    const detail = { workflow_id: "wf", steps, status, again_of, run_again: null } as unknown as api.RunDetail;
    const { unmount } = render(<RunAgainLinks detail={detail} onOpen={() => true} />);
    const text = screen.getByTestId("run-again-links").textContent;
    unmount();
    return text;
  };

  it("says how it follows the earlier one, also where it never began", () => {
    expect(said([step(true), step(false)], "completed")).toMatch(/^Goes on from the run that failed/);
    expect(said([step(false)], "error")).toMatch(/^Started over after the run that failed/);
    expect(said([], "running")).toMatch(/^Started over after the run that failed/);
    expect(said([], "error")).toMatch(/^Meant to run again the run that failed/);
  });
});
