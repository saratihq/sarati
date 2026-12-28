import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { RunSteps, StoppedByARound } from "@/components/RunSteps";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  getLoopRounds: vi.fn(),
  getStepOutput: vi.fn(),
}));
const getLoopRounds = vi.mocked(api.getLoopRounds);

const at = (second: number) => new Date(Date.UTC(2026, 11, 25, 9, 0, second)).toISOString();
const step = (step_key: string, name: string, over: Partial<api.RunStepInfo> = {}): api.RunStepInfo => ({
  step_key,
  node_id: step_key.slice(step_key.lastIndexOf("/") + 1),
  name,
  status: "completed",
  started_at: at(0),
  finished_at: at(1),
  ...over,
});
const failed = (step_key: string, name: string, error: string, over: Partial<api.RunStepInfo> = {}) =>
  step(step_key, name, { status: "error", error, continued: true, ...over });
const detail = (steps: api.RunStepInfo[], over: Partial<api.RunDetail> = {}): api.RunDetail =>
  ({ status: "completed", error: null, loop_names: { each: "Each order", line: "Each line" }, loops_ended: ["each", "each#0/line", "each#1/line"], steps, ...over }) as api.RunDetail;

const orders = (count: number) => Array.from({ length: count }, (_, i) => step(`each#${i}/send`, "Send the email"));
/** A service that knows each round by the email of its order. */
const knows = (rounds: number) =>
  getLoopRounds.mockImplementation(async (_, __, asked) => ({
    rounds,
    words: Object.fromEntries((asked.rounds ?? []).map((round) => [round, `c${round}@example.com`])),
    ...(asked.text ? { found: Array.from({ length: rounds }, (_, i) => i).filter((i) => `c${i}@example.com`.includes(asked.text!)) } : {}),
  }));

const loopRow = () => screen.getByRole("button", { name: /^Each order/ });
const roundRows = () => screen.queryAllByRole("button", { name: /^Round / }).map((row) => row.textContent);
const show = (run: api.RunDetail) => {
  const { rerender } = render(<RunSteps detail={run} runId="r-1" />);
  return { user: userEvent.setup(), again: (next: api.RunDetail) => rerender(<RunSteps detail={next} runId="r-1" />) };
};

beforeEach(() => knows(3));
afterEach(() => {
  vi.useRealTimers();
  getLoopRounds.mockReset();
});

describe("a loop in a run's step log", () => {
  it("is one row, closed, with its name, how many rounds it had, how many failed and how long it took", async () => {
    show(detail([step("get", "Get the orders"), ...orders(2), failed("each#2/send", "Send the email", "No such address", { finished_at: at(62) }), step("post", "Post the total")]));
    await waitFor(() => expect(loopRow().textContent).toBe("Each order3 rounds1 failed1m 2s"));
    expect(loopRow()).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Get the orders")).toBeInTheDocument();
    expect(screen.getByText("Post the total")).toBeInTheDocument();
    expect(screen.queryByText("Send the email")).not.toBeInTheDocument();
    expect(getLoopRounds.mock.calls).toEqual([["r-1", "each", { rounds: [] }]]);
  });

  it("opens onto its rounds, the failed one first with its step and the whole reason, each with what it worked on", async () => {
    const { user } = show(detail([...orders(2), failed("each#2/send", "Send the email", "No such address")]));
    await user.click(loopRow());
    await waitFor(() =>
      expect(roundRows()).toEqual(["Round 3, failedc2@example.com1.0s", "Round 1c0@example.com1.0s", "Round 2c1@example.com1.0s"]),
    );
    expect(screen.getByText("Send the email: No such address")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(getLoopRounds.mock.calls.at(-1)).toEqual(["r-1", "each", { rounds: [2, 0, 1] }]);

    await user.click(screen.getByRole("button", { name: /^Round 3/ }));
    expect(screen.getByText("Send the email")).toBeInTheDocument();
    expect(screen.getByText("No such address")).toBeInTheDocument();
    expect(screen.queryByText("Send the email: No such address")).not.toBeInTheDocument();
  });

  it("says of a round in which no step ran that none did", async () => {
    const { user } = show(detail([step("each#0/send", "Send the email"), step("each#2/send", "Send the email")]));
    await user.click(loopRow());
    expect((await screen.findByText("no step ran")).closest("li")!.textContent).toBe("Round 2c1@example.comno step ran");
  });

  it("holds a loop of its own in each round, and names the round inside where a step failed", async () => {
    const { user } = show(detail([step("each#0/line#0/check", "Check"), failed("each#0/line#1/check", "Check", "Sold out"), ...orders(3).slice(1)]));
    await user.click(loopRow());
    expect(await screen.findByText("Check, round 2: Sold out")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Round 1/ }));
    const inner = screen.getByRole("button", { name: /^Each line/ });
    await waitFor(() => expect(inner.textContent).toBe("Each line3 rounds1 failed1.0s"));
    expect(getLoopRounds).toHaveBeenCalledWith("r-1", "each#0/line", { rounds: [] });
  });

  it("shows two reasons of a round at most and counts the others", async () => {
    const { user } = show(detail([1, 2, 3, 4].map((n) => failed(`each#0/s${n}`, `Step ${n}`, "no"))));
    await user.click(loopRow());
    expect((await screen.findByText("Step 1: no")).parentElement!.textContent).toBe("Step 1: noStep 2: noAnd 2 more steps that failed.");
  });
});

describe("a loop of more rounds than are shown at once", () => {
  const many = async (rounds = 120) => {
    knows(rounds);
    const { user } = show(detail(orders(rounds)));
    await user.click(loopRow());
    const field = await screen.findByRole("textbox", { name: "Find a round" });
    await waitFor(() => expect(roundRows()[0]).toContain("c0@example.com"));
    return { user, field };
  };

  it("shows 50, then 50 more at a press, and asks only for the words of those it shows", async () => {
    const { user } = await many();
    expect(roundRows()).toHaveLength(50);
    expect(screen.getByText("50 of 120")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show 50 more" }));
    expect(roundRows()).toHaveLength(100);
    await waitFor(() => expect(roundRows()[99]).toContain("c99@example.com"));
    await user.click(screen.getByRole("button", { name: "Show 20 more" }));
    expect(roundRows()).toHaveLength(120);
    expect(screen.queryByRole("button", { name: /^Show / })).not.toBeInTheDocument();
    await waitFor(() => expect(roundRows()[119]).toContain("c119@example.com"));
    expect(getLoopRounds.mock.calls.map(([, , asked]) => asked.rounds?.length)).toEqual([0, 50, 50, 20]);
  });

  it("finds a round by its number at once, and by its word once the typing pauses, asked for once", async () => {
    const { user, field } = await many();
    getLoopRounds.mockClear();
    await user.type(field, "117");
    expect(roundRows()[0]).toMatch(/^Round 117/);
    await waitFor(() => expect(roundRows()).toEqual(["Round 117c116@example.com1.0s", "Round 118c117@example.com1.0s"]));
    expect(getLoopRounds.mock.calls.filter(([, , asked]) => asked.text).map(([, , asked]) => asked.text)).toEqual(["117"]);
    await user.clear(field);
    expect(roundRows()).toHaveLength(50);
  });

  it("shows nothing it found for another text while it looks", async () => {
    const { user, field } = await many();
    await user.type(field, "c7@");
    await waitFor(() => expect(roundRows()).toEqual(["Round 8c7@example.com1.0s"]));
    await user.clear(field);
    await user.type(field, "c9@");
    expect(roundRows()).toEqual([]);
    expect(screen.getByRole("status").textContent).toBe("Looking…");
    await waitFor(() => expect(roundRows()).toEqual(["Round 10c9@example.com1.0s"]));
  });

  it("says when no round has the text, or the number", async () => {
    const { user, field } = await many();
    await user.type(field, "zoe@");
    expect(screen.getByRole("status").textContent).toBe("Looking…");
    expect(await screen.findByText('No round with "zoe@".')).toBeInTheDocument();
    await user.clear(field);
    await user.type(field, "4,000");
    expect(await screen.findByText("No round 4,000. The last one is round 120.")).toBeInTheDocument();
  });

  it("says when the search failed, and Retry searches again", async () => {
    const { user, field } = await many();
    getLoopRounds.mockRejectedValueOnce(new Error("offline"));
    await user.type(field, "c7@");
    expect((await screen.findByRole("alert")).textContent).toBe("The rounds couldn't be searched. Retry");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(roundRows()).toEqual(["Round 8c7@example.com1.0s"]));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("can only be asked for a number where nobody knows its list, and counts the rounds that left a step", async () => {
    getLoopRounds.mockResolvedValue({ rounds: null, words: {} });
    const { user } = show(detail(orders(60)));
    expect(loopRow().textContent).toBe("Each order60 rounds1.0s");
    await user.click(loopRow());
    const field = await screen.findByPlaceholderText("Round number");
    await user.type(field, "ana");
    expect(screen.getByRole("status").textContent).toBe('No round with "ana".');
    await user.clear(field);
    await user.type(field, "60");
    expect(roundRows()).toEqual(["Round 601.0s"]);
    // Asked once for the row and once for the opened list, and never again for words nobody has.
    expect(getLoopRounds).toHaveBeenCalledTimes(2);
  });
});

describe("a loop while its run goes on", () => {
  it("counts up, and what was opened stays open", async () => {
    knows(10);
    const { user, again } = show(detail(orders(2), { status: "running", loops_ended: [] }));
    await waitFor(() => expect(loopRow().textContent).toBe("Each orderround 2 of 10"));
    await user.click(loopRow());
    await user.click(await screen.findByRole("button", { name: /^Round 2/ }));
    expect(screen.getByText("Send the email")).toBeInTheDocument();

    again(detail([...orders(2), step("each#2/send", "Send the email", { status: "running", finished_at: null })], { status: "running", loops_ended: [] }));
    await waitFor(() => expect(loopRow().textContent).toBe("Each orderround 3 of 10"));
    expect(screen.getByRole("button", { name: /^Round 2/ })).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(roundRows()).toEqual(["Round 1c0@example.com1.0s", "Round 2c1@example.com1.0s", "Round 3c2@example.com"]));
  });

  const approval = step("ask", "Ask Ana", { status: "waiting", finished_at: null });
  const pulses = () => loopRow().querySelector(".animate-pulse") !== null;

  it("is through once the step after it waits, or failed, though no step ran in its last rounds", async () => {
    knows(10);
    const { user, again } = show(detail([...orders(7), approval], { status: "waiting", loops_ended: ["each"] }));
    await waitFor(() => expect(loopRow().textContent).toBe("Each order10 rounds1.0s"));
    expect(pulses()).toBe(false);
    await user.click(loopRow());
    expect(screen.getAllByText("no step ran")).toHaveLength(3);

    again(detail([...orders(7), failed("ask", "Ask Ana", "No such person", { continued: false })], { status: "error", loops_ended: ["each"] }));
    expect(loopRow().textContent).toBe("Each order10 rounds1.0s");
    expect(screen.getAllByText("no step ran")).toHaveLength(3);
  });

  it("says only how many rounds there were beside something else that waits, where nobody knows whether it ended", async () => {
    knows(10);
    const { again } = show(detail([...orders(7), approval], { status: "waiting", loops_ended: [] }));
    await waitFor(() => expect(loopRow().textContent).toBe("Each order7 rounds so far"));
    expect(pulses()).toBe(false);
    again(detail([...orders(7), failed("ask", "Ask Ana", "No", { continued: false })], { status: "error", loops_ended: [] }));
    expect(loopRow().textContent).toBe("Each order7 of 10 rounds ran1.0s");
  });

  it("puts what its condition could not read in the round it was asked after", async () => {
    getLoopRounds.mockResolvedValue({ rounds: null, words: {} });
    const asked = [0, 1].map((n) => step(`each#${n}:condition`, "Each order", { node_id: "each", warnings: [`{{get.ready}} resolved to nothing, ${n}`] }));
    const { user } = show(detail(asked));
    await waitFor(() => expect(loopRow().textContent).toBe("Each order2 rounds1.0s"));
    await user.click(loopRow());
    await user.click(screen.getByRole("button", { name: /^Round 2/ }));
    expect(screen.getByText("Condition")).toBeInTheDocument();
    expect(screen.getByTestId("run-step-warnings").textContent).toBe("{{get.ready}} resolved to nothing, 1");
  });

  it("asks three times for how many rounds there are, then says what the steps tell", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    getLoopRounds.mockRejectedValue(new Error("offline"));
    show(detail(orders(2)));
    for (let i = 0; i < 5; i++) await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(getLoopRounds).toHaveBeenCalledTimes(3);
    expect(loopRow().textContent).toBe("Each order2 rounds1.0s");
  });
});

describe("what is red in a run's rounds", () => {
  const RED = "var(--orchestr-danger)";
  const GREY = "var(--orchestr-ink-muted)";
  const colourOf = (text: string | RegExp) => screen.getByText(text).closest<HTMLElement>("[style*=color]")!.style.color;

  it("is only the one that ended the run: a failure it went on from is said in grey", async () => {
    const sent = failed("each#0/send", "Send the email", "No such address");
    const { user, again } = show(detail([sent, ...orders(2).slice(1)]));
    await user.click(loopRow());
    expect(colourOf("1 failed")).toBe(GREY);
    expect(colourOf("Send the email: No such address")).toBe(GREY);
    expect(colourOf("Round 1")).toBe(GREY);
    await user.click(screen.getByRole("button", { name: /^Round 1/ }));
    expect(screen.getByText("Failed, and the run went on.")).toBeInTheDocument();

    again(detail([{ ...sent, continued: false }], { status: "error", loops_ended: [] }));
    expect(colourOf("Round 1")).toBe(RED);
    expect(colourOf("Send the email")).toBe(RED);
    expect(colourOf("No such address")).toBe(RED);
    expect(screen.queryByText("Failed, and the run went on.")).toBeNull();
  });

  it("is nothing in a run somebody cancelled, whose round didn't fail", async () => {
    const stopped = step("each#1/send", "Send the email", { status: "error", error: "Stopped", cancelled: true });
    const { user } = show(detail([...orders(1), stopped], { status: "cancelled", loops_ended: [] }));
    await waitFor(() => expect(loopRow().textContent).toBe("Each orderstopped at round 2 of 31.0s"));
    await user.click(loopRow());
    expect(screen.queryByText(/failed/i)).toBeNull();
    await user.click(screen.getByRole("button", { name: /^Round 2/ }));
    expect(colourOf("Cancelled")).toBe(GREY);
  });
});

describe("a run that a round ended", () => {
  it("says on its loop's row how far it came, in red, without counting that one round", async () => {
    knows(10);
    show(detail([...orders(3), failed("each#3/send", "Send the email", "Too many emails today", { continued: false })], { status: "error", loops_ended: [] }));
    await waitFor(() => expect(loopRow().textContent).toBe("Each order, failedstopped at round 4 of 101.0s"));
  });

  it("names the step, each round it was in with its word, and the whole reason", async () => {
    render(<StoppedByARound runId="r-1" step={failed("each#811/line#1/check", "Check the stock", "Sold out.")} inEnvironment={false} />);
    await waitFor(() =>
      expect(screen.getByTestId("run-stopped-by").textContent).toBe(
        "Check the stock failed in round 812, c811@example.com, and there in round 2, c1@example.com. Sold out.",
      ),
    );
    expect(within(screen.getByTestId("run-stopped-by")).getByText(/failed in/).tagName).toBe("STRONG");
  });

  it("says of what a run took over that it is from the earlier one, a round and a loop at a time too", async () => {
    const before = { taken_over: true };
    const { user, again } = show(detail([step("get", "Get the orders", before), step("each#0/send", "Send the email", before), step("each#1/send", "Send the email"), step("post", "Post the total")]));
    await waitFor(() => expect(loopRow().textContent).toBe("Each order3 rounds1.0s"));
    expect(screen.getAllByText("from the earlier run")).toHaveLength(1);
    await user.click(loopRow());
    await waitFor(() => expect(roundRows().slice(0, 2)).toEqual([expect.stringMatching(/^Round 1.*from the earlier run$/), expect.stringMatching(/^Round 2.*1\.0s$/)]));
    // A phone leaves out only how long a round took.
    for (const said of screen.getAllByText("from the earlier run")) expect(said.closest(".hidden")).toBeNull();

    again(detail([...orders(3).map((one) => ({ ...one, ...before })), step("post", "Post the total")]));
    await waitFor(() => expect(loopRow().textContent).toBe("Each order3 roundsfrom the earlier run"));
  });

  it("leads from a refused key to a new one for its owner, there and in the round, and anyone else to the environments", async () => {
    const refused_key: api.RefusedKey = { connection_id: "c1", app: "GitHub", account: "you@e2e.local", trouble: "refused", replaced: false, note: null };
    const stopped = failed("each#1/open", "Open an issue", "GitHub refused the key.", { continued: false, fix: "key", refused_key });
    const { rerender } = render(<StoppedByARound runId="r-1" step={stopped} inEnvironment />);
    const above = screen.getByTestId("run-stopped-by");
    expect(above).toHaveTextContent("GitHub refused the key of you@e2e.local.Replace key");
    expect(screen.getByRole("button", { name: "Replace key" })).toHaveAttribute("data-slot", "button");
    expect(screen.queryByRole("link")).not.toBeInTheDocument();

    const theirs = { ...stopped, refused_key: null };
    rerender(<StoppedByARound runId="r-1" step={theirs} inEnvironment />);
    expect(above).toHaveTextContent("GitHub refused the key.");
    expect(within(above).getByRole("link", { name: "Open Environments" })).toHaveAttribute("href", "/integrations?picker=0#environments");
    rerender(<StoppedByARound runId="r-1" step={theirs} inEnvironment={false} />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();

    const { user } = show(detail([...orders(1), stopped], { status: "error", loops_ended: [], environment: "production" }));
    await user.click(loopRow());
    await user.click(await screen.findByRole("button", { name: /^Round 2/ }));
    expect(screen.getByRole("button", { name: "Replace key" })).not.toHaveAttribute("data-slot", "button");
  });
});
