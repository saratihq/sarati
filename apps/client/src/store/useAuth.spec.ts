import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import { ASK_AGAIN_MS } from "@/lib/askAgain";
import { useAuth } from "@/store/useAuth";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  authMe: vi.fn(),
}));

const ME = { id: "user-1", email: "huzefa@acme.test", name: "Huzefa" };
const READ: api.MeResponse = {
  user: ME,
  email_verified: true,
  email_vouched: false,
  sign_in: { password: true, providers: {}, two_step: { on: false, backup_codes_left: 0 } },
};
const authMe = vi.mocked(api.authMe);
const unreachable = () => new Error("Can't reach the Sarati server. Check your connection, or try again in a moment.");

beforeEach(() => {
  authMe.mockReset();
  useAuth.getState().clearProfile();
});

describe("useAuth.loadMe", () => {
  it("a load that fails leaves no profile and stops loading", async () => {
    authMe.mockRejectedValueOnce(unreachable());

    await useAuth.getState().loadMe();

    expect(useAuth.getState()).toMatchObject({ user: null, isProfileLoading: false });
  });

  it("an older load that fails after a newer one loaded the profile keeps that profile", async () => {
    const older = Promise.withResolvers<api.MeResponse>();
    authMe.mockReturnValueOnce(older.promise).mockResolvedValueOnce(READ);

    const first = useAuth.getState().loadMe();
    await useAuth.getState().loadMe();
    expect(useAuth.getState().user).toEqual(ME);

    older.reject(unreachable());
    await first;

    expect(useAuth.getState()).toMatchObject({ user: ME, isProfileLoading: false });
  });
});

describe("useAuth without a profile", () => {
  const { most } = ASK_AGAIN_MS;
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const load = () => useAuth.getState().loadMe();

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("asks again by itself until it has one, without saying it loads", async () => {
    authMe.mockRejectedValue(unreachable());
    await load();
    const said: boolean[] = [];
    const stop = useAuth.subscribe((s) => said.push(s.isProfileLoading));
    await pass(most);
    const asked = authMe.mock.calls.length;
    expect(asked).toBeGreaterThan(1);
    expect(useAuth.getState().user).toBeNull();
    authMe.mockResolvedValue(READ);
    await pass(most);
    stop();
    expect([useAuth.getState().user, said]).toEqual([ME, [false]]);
    await pass(10 * most);
    expect(authMe).toHaveBeenCalledTimes(asked + 1);
  });

  it("waits for one answer at a time, however many asked", async () => {
    authMe.mockRejectedValueOnce(unreachable()).mockRejectedValueOnce(unreachable()).mockReturnValue(new Promise(() => {}));
    await Promise.all([load(), load()]);
    expect(vi.getTimerCount()).toBe(1);
    void load();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["the session has ended", new api.ApiError("Your session has ended", 401), () => undefined],
    ["the page got one another way", unreachable(), () => useAuth.setState({ user: ME })],
    ["they signed out", unreachable(), () => useAuth.getState().clearProfile()],
  ])("doesn't ask again once %s", async (_what, failure, then) => {
    authMe.mockRejectedValueOnce(failure);
    await load();
    then();
    await pass(10 * most);
    expect(authMe).toHaveBeenCalledTimes(1);
  });
});
