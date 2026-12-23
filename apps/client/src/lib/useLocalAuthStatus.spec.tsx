import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import JoinPage from "@/app/join/[token]/page";
import LocalAuthGate from "@/components/LocalAuthGate";
import { dueForRefresh } from "@/api/session";
import { ANSWER_DEADLINE_MS, getLocalAuthStatus } from "@/api/client";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";

vi.mock("next/navigation", () => ({ useParams: () => ({ token: "inv-1" }), useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));

const CHECKING = "Checking how this instance signs you in...";

/** A request whose connection stays open unanswered, ending only as its signal does. */
const unanswered = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));

const answer = () =>
  new Response(JSON.stringify({ enabled: true, awaiting_bootstrap: false, providers: [], email_delivery: false, password_reset: false }));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  // The browser's own timer, which the fake clock doesn't move.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(new DOMException("signal timed out", "TimeoutError")), ms);
    return deadline.signal;
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
  clearLocalSession();
});

it("offers to try again once the service has not answered within the deadline, and signs in when it then does", async () => {
  fetchMock.mockImplementationOnce((_url, init) => unanswered(init)).mockImplementation(async () => answer());
  render(<LocalAuthGate variant="signin" />);
  await act(() => vi.advanceTimersByTimeAsync(ANSWER_DEADLINE_MS - 100));
  expect(screen.getByText(CHECKING)).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(screen.getByRole("heading", { name: "Can't reach your instance" })).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("Check your connection, then try again.");
  await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
  expect(screen.getByLabelText("Email")).toHaveFocus();
});

it("holds an answer that starts and never finishes to the same deadline", async () => {
  fetchMock.mockImplementation(async (_url, init) => {
    const body = new ReadableStream({
      start: (stream) => init?.signal?.addEventListener("abort", () => stream.error(init.signal?.reason)),
    });
    return new Response(body);
  });
  const asked = expect(getLocalAuthStatus()).rejects.toThrow("Can't reach the Sarati server.");
  await vi.advanceTimersByTimeAsync(ANSWER_DEADLINE_MS + 100);
  await asked;
});

it("asks signed out, so a session about to lapse is not renewed first", async () => {
  const lapses = Date.now() + 30_000;
  writeLocalSession(`h.${btoa(JSON.stringify({ exp: Math.floor(lapses / 1000) }))}.s`, new Date(lapses).toISOString());
  expect(dueForRefresh()).toBe(true);
  fetchMock.mockImplementation(async () => answer());
  await getLocalAuthStatus();
  expect(fetchMock.mock.calls.map(([url]) => String(url).replace(/^.*\/api/, ""))).toEqual(["/auth/local/status"]);
  expect(fetchMock.mock.calls[0][1]?.headers).not.toHaveProperty("Authorization");
});

it.each([
  ["signin", { enabled: false, providers: ["google"] }, "Welcome back"],
  ["signup", { enabled: false, providers: ["google"] }, "This instance is invite-only"],
  ["reset", { enabled: true, password_reset: true }, "Reset your password"],
  ["reset", { enabled: true }, "Password reset isn't available"],
] as const)("hands focus to what the %s screen shows once a retry is answered", async (variant, offered, title) => {
  fetchMock
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockImplementation(async () => Response.json({ awaiting_bootstrap: false, providers: [], email_delivery: false, password_reset: false, ...offered }));
  render(<LocalAuthGate variant={variant} />);
  await act(() => vi.advanceTimersByTimeAsync(10));
  await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole("button", { name: "Try again" }));
  const heading = await screen.findByRole("heading", { name: title });
  expect(variant === "reset" && "password_reset" in offered ? screen.getByLabelText("Email") : heading).toHaveFocus();
});

describe("the invite page, whose preview answers at once while the status does not", () => {
  const UNREACHABLE = "Can't reach your instance";
  const preview = () => Response.json({ org_id: "org-1", org_name: "Acme", role: "member" });

  /** The status answered by each of `statuses` in turn, the invite's preview at once. */
  const serve = (...statuses: ((init?: RequestInit) => Promise<Response>)[]) =>
    fetchMock.mockImplementation((url, init) => {
      if (String(url).endsWith("/membership")) return Promise.resolve(Response.json({ detail: "Invite not found or expired" }, { status: 404 }));
      return String(url).includes("/orgs/invites/") ? Promise.resolve(preview()) : (statuses.shift() ?? unanswered)(init);
    });

  it("tells a signed-out invitee it can't reach the instance, never offering Join, and asks again until the form can show", async () => {
    serve(unanswered, unanswered, async () => answer());
    render(<JoinPage />);
    await act(() => vi.advanceTimersByTimeAsync(ANSWER_DEADLINE_MS - 100));
    expect(screen.getByText("Loading invitation...")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(screen.getByRole("heading", { name: UNREACHABLE })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Join Acme" })).toBeNull();

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByText("Loading invitation...")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(ANSWER_DEADLINE_MS));
    expect(screen.getByRole("heading", { name: UNREACHABLE })).toHaveFocus();

    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Join Acme" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create account & join" })).toBeInTheDocument();
  });

  it("tells a signed-out invitee the same when the status fails outright", async () => {
    serve(() => Promise.reject(new TypeError("Failed to fetch")));
    render(<JoinPage />);
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByRole("heading", { name: UNREACHABLE })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Join Acme" })).toBeNull();
  });

  it("drops what an earlier try's preview says once a later one was asked for", async () => {
    let failFirst: (reason: unknown) => void = () => undefined;
    const previews = [new Promise<Response>((_, reject) => (failFirst = reject)), Promise.resolve(preview())];
    const statuses = [Promise.reject(new TypeError("Failed to fetch")), Promise.resolve(answer())];
    fetchMock.mockImplementation((url) => (String(url).includes("/orgs/invites/") ? previews : statuses).shift()!);
    render(<JoinPage />);
    await act(() => vi.advanceTimersByTimeAsync(10));
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Join Acme" })).toBeInTheDocument();
    await act(async () => failFirst(new TypeError("Failed to fetch")));
    expect(screen.getByRole("heading", { name: "Join Acme" })).toBeInTheDocument();
  });

  it("offers a signed-in person Join without waiting for a status it doesn't need", async () => {
    writeLocalSession("a.b.c", new Date(Date.now() + 3_600_000).toISOString());
    serve(unanswered);
    render(<JoinPage />);
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByRole("button", { name: "Join Acme" })).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(ANSWER_DEADLINE_MS));
    expect(screen.getByRole("button", { name: "Join Acme" })).toBeInTheDocument();
  });
});

it("hands focus back and reads the reason out each time trying again by keyboard gets no answer", async () => {
  fetchMock.mockImplementation((_url, init) => unanswered(init));
  render(<LocalAuthGate variant="signin" />);
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  for (let tries = 0; tries < 2; tries++) {
    await act(() => vi.advanceTimersByTimeAsync(ANSWER_DEADLINE_MS));
    expect(screen.getByRole("heading", { name: "Can't reach your instance" })).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("Check your connection, then try again.");
    screen.getByRole("button", { name: "Try again" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("alert")).toBeNull();
  }
});
