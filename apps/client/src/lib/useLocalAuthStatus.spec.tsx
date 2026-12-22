import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import LocalAuthGate from "@/components/LocalAuthGate";
import { dueForRefresh } from "@/api/session";
import { AUTH_STATUS_DEADLINE_MS, getLocalAuthStatus } from "@/api/client";
import { clearLocalSession, writeLocalSession } from "@/lib/localSession";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));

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
  await act(() => vi.advanceTimersByTimeAsync(AUTH_STATUS_DEADLINE_MS - 100));
  expect(screen.getByText(CHECKING)).toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(screen.getByRole("heading", { name: "Can't reach your instance" })).toBeInTheDocument();
  expect(screen.getByText("Can't reach the Sarati server. Check your connection, or try again in a moment.")).toBeInTheDocument();
  await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("heading", { name: "Welcome back" })).toBeInTheDocument();
});

it("holds an answer that starts and never finishes to the same deadline", async () => {
  fetchMock.mockImplementation(async (_url, init) => {
    const body = new ReadableStream({
      start: (stream) => init?.signal?.addEventListener("abort", () => stream.error(init.signal?.reason)),
    });
    return new Response(body);
  });
  const asked = expect(getLocalAuthStatus()).rejects.toThrow("Can't reach the Sarati server.");
  await vi.advanceTimersByTimeAsync(AUTH_STATUS_DEADLINE_MS + 100);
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
