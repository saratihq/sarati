import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KeyAttempt } from "@/lib/issueApiKey";
import { dropAttempt, eachLeftover, keepAttempt } from "@/lib/keptAttempts";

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

const attempt = (idempotencyKey: string): KeyAttempt => ({ name: `Key ${idempotencyKey}`, scopes: ["workflow:read"], idempotencyKey, before: new Set(["old"]) });
const record = (id: string) => localStorage.getItem(`sarati:key-attempt:${id}`);
const leaveBehind = (id: string) => localStorage.setItem(`sarati:key-attempt:${id}`, JSON.stringify({ name: `Key ${id}`, scopes: ["workflow:read"], before: ["old"] }));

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
    expect(JSON.parse(record("a")!)).toEqual({ name: "Key a", scopes: ["workflow:read"], before: ["old"] });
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

  it("leaves alone what this page is still sending", async () => {
    await keepAttempt(attempt("mine"));
    const settle = vi.fn(() => Promise.resolve());
    await eachLeftover(settle);
    expect(settle).not.toHaveBeenCalled();
  });
});
