import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KeyAttempt } from "@/lib/issueApiKey";
import { dropAttempt, eachLeftover, heldAttempts, isHeld, keepAttempt, releaseAttempt } from "@/lib/keptAttempts";

type Grant = (lock: { name: string } | null) => unknown;

class TabLocks {
  readonly otherTabs = new Set<string>();
  readonly mine = new Set<string>();

  request(name: string, options: { ifAvailable?: boolean } | Grant, grant?: Grant): Promise<unknown> {
    const [ifAvailable, run] = typeof options === "function" ? [false, options] : [options.ifAvailable === true, grant!];
    if (this.otherTabs.has(name) || this.mine.has(name)) {
      if (ifAvailable) return Promise.resolve(run(null));
      throw new Error(`${name} is held: the spec never waits for a lock`);
    }
    this.mine.add(name);
    return Promise.resolve(run({ name })).finally(() => this.mine.delete(name));
  }
}

const attempt = (idempotencyKey: string): KeyAttempt => ({
  name: `Key ${idempotencyKey}`,
  scopes: ["workflow:read"],
  idempotencyKey,
  user: "user-a",
});
const record = (id: string) => localStorage.getItem(`sarati:key-attempt:${id}`);
const leaveBehind = (id: string, over: Record<string, unknown> = {}) =>
  localStorage.setItem(
    `sarati:key-attempt:${id}`,
    JSON.stringify({ name: `Key ${id}`, scopes: ["workflow:read"], user: "user-a", ...over }),
  );

let locks: TabLocks;

beforeEach(() => {
  locks = new TabLocks();
  Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
});

afterEach(() => {
  Reflect.deleteProperty(navigator, "locks");
  localStorage.clear();
  sessionStorage.clear();
});

describe("keptAttempts, where a lock can tell an open tab from a closed one", () => {
  it("keeps an attempt where every tab sees it, holding it against them until it is dropped", async () => {
    await keepAttempt(attempt("a"));
    expect(JSON.parse(record("a")!)).toEqual({ name: "Key a", scopes: ["workflow:read"], user: "user-a" });
    expect(sessionStorage.length).toBe(0);
    expect(locks.mine).toEqual(new Set(["sarati:key-attempt:a"]));

    dropAttempt(attempt("a"));
    await vi.waitFor(() => expect(locks.mine.size).toBe(0));
    expect(record("a")).toBeNull();
  });

  it("settles what a closed tab left, holding it while it does, and leaves alone what an open tab still holds", async () => {
    leaveBehind("closed");
    leaveBehind("open");
    locks.otherTabs.add("sarati:key-attempt:open");
    const settled: string[] = [];

    await eachLeftover(async (left) => {
      expect(locks.mine.has(`sarati:key-attempt:${left.idempotencyKey}`)).toBe(true);
      settled.push(left.idempotencyKey);
    });

    expect(settled).toEqual(["closed"]);
  });

  it("reads back who began each leftover, one an earlier build kept with fields it no longer reads too, and forgets one that doesn't say", async () => {
    leaveBehind("mine");
    leaveBehind("signed-out-begun", { user: null });
    leaveBehind("earlier-build", { before: ["old"], startedAt: 1 });
    leaveBehind("no-user", { user: undefined });
    leaveBehind("no-scopes", { scopes: "workflow:read" });
    const settled: KeyAttempt[] = [];

    await eachLeftover(async (left) => void settled.push(left));

    expect(settled.sort((a, b) => a.idempotencyKey.localeCompare(b.idempotencyKey))).toEqual([
      { name: "Key earlier-build", scopes: ["workflow:read"], idempotencyKey: "earlier-build", user: "user-a" },
      { name: "Key mine", scopes: ["workflow:read"], idempotencyKey: "mine", user: "user-a" },
      { name: "Key signed-out-begun", scopes: ["workflow:read"], idempotencyKey: "signed-out-begun", user: null },
    ]);
    expect(record("no-user")).toBeNull();
    expect(record("no-scopes")).toBeNull();
  });

  it("leaves alone what this page is still sending", async () => {
    await keepAttempt(attempt("mine"));
    const settle = vi.fn(() => Promise.resolve());
    await eachLeftover(settle);
    expect(settle).not.toHaveBeenCalled();
    releaseAttempt(attempt("mine"));
  });

  it("names what this page holds until it lets go of it, kept or dropped", async () => {
    await keepAttempt(attempt("kept"));
    await keepAttempt(attempt("dropped"));
    expect(heldAttempts()).toEqual([attempt("kept"), attempt("dropped")]);
    expect([isHeld(attempt("kept")), isHeld(attempt("dropped"))]).toEqual([true, true]);

    releaseAttempt(attempt("kept"));
    dropAttempt(attempt("dropped"));
    expect(heldAttempts()).toEqual([]);
    expect([isHeld(attempt("kept")), isHeld(attempt("dropped"))]).toEqual([false, false]);
    expect(record("kept")).not.toBeNull();
    expect(record("dropped")).toBeNull();
  });
});
