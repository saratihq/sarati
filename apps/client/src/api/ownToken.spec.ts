import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as agent from "@/api/agent";
import * as api from "@/api/client";
import { signedOutKey } from "@/lib/drafts";
import { clearLocalSession, localSessionUserId, writeLocalSession } from "@/lib/localSession";
import { keepToOneAccount } from "@/lib/ownPage";
import { itsPersonLeft, pageLoads } from "@/lib/pageAccount";

const LATER = () => new Date(Date.now() + 86_400_000).toISOString();
const tokenOf = (sub: string, inSeconds = 600) =>
  `h.${btoa(JSON.stringify({ sub, sid: `s-${sub}`, method: "password", exp: Math.floor(Date.now() / 1000) + inSeconds })).replace(/=+$/, "")}.s`;
const hold = (sub: string, inSeconds?: number) => writeLocalSession(tokenOf(sub, inSeconds), LATER());

const realLocation = window.location;
let reload: ReturnType<typeof vi.fn<() => void>>;
let assign: ReturnType<typeof vi.fn<(url: string) => void>>;
let asked: { path: string; as: string | null }[];
let answers: Record<string, () => Response | Promise<Response>>;

beforeEach(() => {
  asked = [];
  answers = {};
  [reload, assign] = [vi.fn(), vi.fn()];
  const { origin, protocol, href } = realLocation;
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin, protocol, href, reload, assign } });
  vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
    const path = url.replace(/^.*\/api/, "");
    const token = (init.headers as Record<string, string> | undefined)?.Authorization?.split(".")[1];
    asked.push({ path, as: token ? (JSON.parse(atob(token)) as { sub: string }).sub : null });
    return Promise.resolve(answers[path]?.() ?? new Response("{}", { status: 200 }));
  });
  hold("xenia");
  pageLoads();
});

afterEach(() => {
  clearLocalSession();
  pageLoads();
  Object.defineProperty(globalThis, "location", { configurable: true, value: realLocation });
  vi.unstubAllGlobals();
});

/** What came of `work` once everything already answered has reached the page: nothing at all, not even an error, while it waits. */
async function outcome(work: Promise<unknown>): Promise<string> {
  const idle = new Promise((resolve) => setTimeout(resolve, 20)).then(() => "nothing");
  return Promise.race([work.then(() => "an answer", () => "an error"), idle]);
}

const SENDS: [string, () => Promise<unknown>][] = [
  ["a list", () => api.listOrgs()],
  ["a save", () => api.request("/deploy", { method: "POST", body: "{}" })],
  ["a read that shows its own refusal", () => api.request("/account/sessions", undefined, { redirectOn401: false })],
  ["a new password", () => api.changePassword({ new_password: "a-new-passphrase" })],
  ["whether the composer is on", () => agent.composerStatus()],
  ["a message to the composer", () => Array.fromAsync(agent.composerStream({ message: "build it", workflowId: "w" }))],
];

describe("a page loaded for one person, once somebody else is signed in here", () => {
  it.each(SENDS)("sends nothing for %s, says nothing, and loads again", async (_what, send) => {
    hold("yann");
    expect(await outcome(send())).toBe("nothing");
    expect(asked).toEqual([]);
    expect([reload.mock.calls.length, itsPersonLeft()]).toEqual([1, true]);
  });

  it("loads again once, however many ask and whoever looks", async () => {
    const stop = keepToOneAccount();
    hold("yann");
    const all = SENDS.map(([, send]) => outcome(send()));
    window.dispatchEvent(new Event("focus"));
    expect(new Set(await Promise.all(all))).toEqual(new Set(["nothing"]));
    window.dispatchEvent(new Event("focus"));
    stop();
    expect([asked, reload.mock.calls.length]).toEqual([[], 1]);
  });

  it("sends nothing with the token a renewal brought, when that is the other's", async () => {
    hold("xenia", 60);
    answers["/auth/session/refresh"] = () => {
      hold("yann");
      return new Response(JSON.stringify({ token: tokenOf("xenia"), session_expires_at: LATER() }));
    };
    expect(await outcome(api.listOrgs())).toBe("nothing");
    expect(asked.map(({ path }) => path)).toEqual(["/auth/session/refresh"]);
    expect([reload.mock.calls.length, localSessionUserId()]).toEqual([1, "yann"]);
  });

  it("sends nothing again, once refused, with the other's token", async () => {
    answers["/orgs"] = () => {
      hold("yann");
      return new Response(JSON.stringify({ code: "token_rejected" }), { status: 401 });
    };
    expect(await outcome(api.listOrgs())).toBe("nothing");
    expect(asked).toEqual([{ path: "/orgs", as: "xenia" }]);
    expect([reload.mock.calls.length, assign.mock.calls]).toEqual([1, []]);
  });

  it("knows whom it was loaded for from its first script on, before anything on it asks", async () => {
    vi.resetModules();
    const { pageAccount } = await import("@/lib/pageAccount");
    hold("yann");
    expect(pageAccount()).toBe("xenia");
  });

  it.each([
    ["an answer", () => new Response("{}")],
    ["a refusal, nobody being signed in now", () => new Response(JSON.stringify({ code: "no_credentials" }), { status: 401 })],
    ["no answer, cut off by the load", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("hears nothing more, and isn't sent to sign in, when what it had asked gets %s", async (_what, answer) => {
    const stop = keepToOneAccount();
    const onItsWay = Promise.withResolvers<void>();
    answers["/orgs"] = async () => (await onItsWay.promise, answer());
    const lists = outcome(api.listOrgs().finally(() => assign("settled")));
    await Promise.resolve();
    clearLocalSession();
    window.dispatchEvent(new StorageEvent("storage", { key: signedOutKey("xenia") }));
    onItsWay.resolve();
    expect(await lists).toBe("nothing");
    stop();
    expect([asked.length, reload.mock.calls.length, assign.mock.calls]).toEqual([1, 1, []]);
  });

  it("signs out nobody but its own person: the other's session stays, and the page loads again", async () => {
    hold("yann");
    expect(await outcome(api.signOut())).toBe("an answer");
    expect([asked, localSessionUserId()]).toEqual([[], "yann"]);
    expect([reload.mock.calls.length, assign.mock.calls]).toEqual([1, []]);
  });
});

describe("what a page still sends", () => {
  it("everything of its own person's, under each new token of theirs", async () => {
    for (const inSeconds of [600, 601, 602]) {
      hold("xenia", inSeconds);
      expect(await outcome(api.listOrgs())).toBe("an answer");
    }
    expect(asked).toEqual(Array(3).fill({ path: "/orgs", as: "xenia" }));
    expect(reload).not.toHaveBeenCalled();
  });

  it("as whoever signs in elsewhere, from a page loaded for nobody", async () => {
    clearLocalSession();
    pageLoads();
    hold("yann");
    expect(await outcome(api.listOrgs())).toBe("an answer");
    expect([asked, reload.mock.calls.length]).toEqual([[{ path: "/orgs", as: "yann" }], 0]);
  });

  it("as whoever signed in on it, which no look takes from under them on their way to their own", async () => {
    const stop = keepToOneAccount();
    answers["/auth/local/login"] = () => new Response(JSON.stringify({ token: tokenOf("yann"), session_expires_at: LATER() }));
    await api.localLogin("yann@check.example", "a-passphrase");
    window.dispatchEvent(new Event("focus"));
    expect(await outcome(api.listOrgs())).toBe("an answer");
    stop();
    expect([asked.at(-1), reload.mock.calls.length]).toEqual([{ path: "/orgs", as: "yann" }, 0]);
  });
});

describe("where the client sends a token", () => {
  const src = `${process.cwd()}/src/`;
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file) && !/\.(spec|testing)\./.test(file));
  const counted = (what: RegExp) =>
    Object.fromEntries(files.map((file) => [file, readFileSync(src + file, "utf8").match(what)?.length ?? 0] as const).filter(([, times]) => times));

  it("is the one that checks whose it is, a sign-out, and the end of a session nobody holds", () => {
    expect(counted(/authorization["'`]?\]?\s*[:=,]/gi)).toEqual({
      "api/client.ts": 3,
      // An API key, in the lines a person copies into their agent.
      "lib/mcpConnect.ts": 2,
    });
  });

  it("goes along by cookie only with a request that checks, a sign-out and a renewal", () => {
    expect(counted(/credentials: "include"|withCredentials/g)).toEqual({ "api/client.ts": 2, "api/session.ts": 1 });
  });
});
