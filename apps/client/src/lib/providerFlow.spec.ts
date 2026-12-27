import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/api/client";
import {
  FlowBrowserError,
  beginProviderFlow,
  bindingHash,
  createBinding,
  takePending,
  writePending,
} from "@/lib/providerFlow";

vi.mock("@/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof api>()),
  startProviderSignIn: vi.fn(),
  startProviderLink: vi.fn(),
  startProviderReverify: vi.fn(),
}));

const startSignIn = vi.mocked(api.startProviderSignIn);
const startLink = vi.mocked(api.startProviderLink);
const startReverify = vi.mocked(api.startProviderReverify);

const PENDING_KEY = "sarati:oidc-pending";
const realLocation = window.location;
let navigatedTo: string[];

beforeEach(() => {
  navigatedTo = [];
  // jsdom's `location.assign` is unforgeable and refuses to navigate, so swap the whole object.
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { origin: realLocation.origin, assign: (url: string) => void navigatedTo.push(url) },
  });
  startSignIn.mockResolvedValue({ authorize_url: "https://idp.example/authorize?x=1", state: "st-1" });
  startLink.mockResolvedValue({ authorize_url: "https://idp.example/authorize?x=2", state: "st-2" });
  startReverify.mockResolvedValue({ authorize_url: "https://idp.example/authorize?x=3", state: "st-3" });
});

afterEach(() => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: realLocation });
});

async function sha256Base64url(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

describe("the binding", () => {
  it("is 32 random bytes as 43 base64url characters, fresh every time", () => {
    const a = createBinding();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(createBinding()).not.toBe(a);
  });

  it("hashes to base64url(sha256), the shape the service checks", async () => {
    expect(await bindingHash("abc")).toBe("ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
  });
});

describe("the pending record", () => {
  it("is read once: a reload or a second tab finds nothing to replay", () => {
    writePending({ provider: "github", binding: "b", purpose: "sign_in", return_to: "/x", state: "s" });
    expect(takePending()).toEqual({ provider: "github", binding: "b", purpose: "sign_in", return_to: "/x", state: "s" });
    expect(takePending()).toBeNull();
  });

  it("reads a single sign-on flow a tab began before this release, which named no provider, so it still finishes", () => {
    window.sessionStorage.setItem(PENDING_KEY, JSON.stringify({ binding: "b", purpose: "link", return_to: "/settings", state: "s" }));
    expect(takePending()).toEqual({ provider: "oidc", binding: "b", purpose: "link", return_to: "/settings", state: "s" });
  });

  it("ignores a record that is not one of ours", () => {
    window.sessionStorage.setItem(PENDING_KEY, JSON.stringify({ provider: "oidc", binding: 1, purpose: "sign_in", return_to: "/" }));
    expect(takePending()).toBeNull();
    window.sessionStorage.setItem(PENDING_KEY, JSON.stringify({ provider: "gitlab", binding: "b", purpose: "sign_in", return_to: "/" }));
    expect(takePending()).toBeNull();
    window.sessionStorage.setItem(PENDING_KEY, "{not json");
    expect(takePending()).toBeNull();
    window.sessionStorage.setItem(PENDING_KEY, "null");
    expect(takePending()).toBeNull();
  });

  it("says plainly when storage is blocked, instead of starting a flow that can never finish", () => {
    vi.spyOn(window.sessionStorage, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(() => writePending({ provider: "oidc", binding: "b", purpose: "sign_in", return_to: "/" })).toThrow(FlowBrowserError);
  });
});

describe("beginProviderFlow", () => {
  it("sends only the binding's hash, keeps the binding and its provider in this tab, and leaves for the provider", async () => {
    await beginProviderFlow("github", { purpose: "sign_in", returnTo: "/workflows/w1", inviteToken: "inv-1" });

    const [provider, sentHash, options] = startSignIn.mock.calls[0];
    const pending = JSON.parse(window.sessionStorage.getItem(PENDING_KEY)!);
    expect(provider).toBe("github");
    expect(sentHash).toBe(await sha256Base64url(pending.binding));
    expect(sentHash).not.toBe(pending.binding);
    expect(options).toEqual({ inviteToken: "inv-1", chooseAccount: undefined });
    expect(pending).toMatchObject({
      provider: "github",
      purpose: "sign_in",
      return_to: "/workflows/w1",
      invite_token: "inv-1",
      state: "st-1",
    });
    expect(navigatedTo).toEqual(["https://idp.example/authorize?x=1"]);
  });

  it("asks the provider to let the person pick another account when told to", async () => {
    await beginProviderFlow("google", { purpose: "sign_in", returnTo: "/", chooseAccount: true });
    expect(startSignIn).toHaveBeenCalledWith("google", expect.any(String), { inviteToken: undefined, chooseAccount: true });
  });

  it("starts a link flow on the link route, remembered for its return", async () => {
    await beginProviderFlow("google", { purpose: "link", returnTo: "/settings" });
    expect(startLink).toHaveBeenCalledWith("google", expect.stringMatching(/^[A-Za-z0-9_-]{43}$/));
    expect(JSON.parse(window.sessionStorage.getItem(PENDING_KEY)!)).toMatchObject({
      provider: "google",
      purpose: "link",
      state: "st-2",
    });
  });

  it("starts a flow confirming it's you on the reverify route, remembered for its return", async () => {
    await beginProviderFlow("oidc", { purpose: "reverify", returnTo: "/settings?delete=1" });
    expect(startReverify).toHaveBeenCalledWith("oidc", expect.stringMatching(/^[A-Za-z0-9_-]{43}$/));
    expect(startSignIn).not.toHaveBeenCalled();
    expect(takePending()).toMatchObject({ provider: "oidc", purpose: "reverify", return_to: "/settings?delete=1", state: "st-3" });
    expect(navigatedTo).toEqual(["https://idp.example/authorize?x=3"]);
  });

  it("remembers the way back of a flow confirming it's you begun outside Settings, and none for a sign-in", async () => {
    await beginProviderFlow("oidc", { purpose: "reverify", returnTo: "/?connect-agent=1", back: { to: "/?connect-agent-back=1", label: "Back to Connect your AI assistant" } });
    expect(takePending()).toMatchObject({ return_to: "/?connect-agent=1", back_to: "/?connect-agent-back=1", back_label: "Back to Connect your AI assistant" });

    await beginProviderFlow("oidc", { purpose: "reverify", returnTo: "/settings" });
    expect(takePending()).not.toHaveProperty("back_to");
  });

  it("leaves nothing pending and stays put when the service refuses to start", async () => {
    startSignIn.mockRejectedValue(new api.ApiError("down", 502, "oidc_unavailable"));
    await expect(beginProviderFlow("oidc", { purpose: "sign_in", returnTo: "/" })).rejects.toThrow("down");
    expect(window.sessionStorage.getItem(PENDING_KEY)).toBeNull();
    expect(navigatedTo).toEqual([]);
  });

  it("sends nothing when storage is blocked", async () => {
    vi.spyOn(window.sessionStorage, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    await expect(beginProviderFlow("oidc", { purpose: "sign_in", returnTo: "/" })).rejects.toThrow(FlowBrowserError);
    expect(startSignIn).not.toHaveBeenCalled();
  });
});
