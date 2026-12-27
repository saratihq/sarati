import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthScheme, NodeTypeEntry } from "@/api/client";
import { connectByoOAuth, keyAppIn, loadByoApps, shapeDirectCredential } from "@/lib/byoConnect";

const { listNodeTypes, startIntegrationOAuth, getConnectionCapabilities, listManagedApps } = vi.hoisted(() => ({
  listNodeTypes: vi.fn(),
  startIntegrationOAuth: vi.fn(),
  getConnectionCapabilities: vi.fn(),
  listManagedApps: vi.fn(),
}));
vi.mock("@/api/client", () => ({ listNodeTypes, startIntegrationOAuth, getConnectionCapabilities, listManagedApps }));

const apiKey: AuthScheme = { type: "apiKey", in: "header", name: "Authorization", prefix: "Bearer" };

/** Must match the service's `toDirectCredential`, or a stored credential is unreadable at run time. */
describe("shapeDirectCredential", () => {
  it.each([apiKey, { type: "custom" }, { type: "oauth2", scopes: [] }] as AuthScheme[])("wraps a pasted key as { value } for $type", (scheme) => {
    expect(shapeDirectCredential(scheme, { token: "sk-123" })).toEqual({ value: "sk-123" });
  });

  it("trims the pasted key — a copied newline must not be stored", () => {
    expect(shapeDirectCredential(apiKey, { token: "  sk-123\n" })).toEqual({ value: "sk-123" });
  });

  it.each([
    { label: "no token", fields: {} },
    { label: "a blank token", fields: { token: "   " } },
    { label: "an empty token", fields: { token: "" } },
  ])("refuses to store $label", ({ fields }) => {
    expect(shapeDirectCredential(apiKey, fields)).toBeNull();
  });

  it("shapes basic auth as { username, password }", () => {
    expect(shapeDirectCredential({ type: "basic" }, { username: " ada ", password: " s3cret " })).toEqual({
      username: "ada",
      // The password is NOT trimmed — leading/trailing spaces can be part of it.
      password: " s3cret ",
    });
  });

  it.each([
    { label: "no username", fields: { password: "p" } },
    { label: "no password", fields: { username: "ada" } },
    { label: "an empty password", fields: { username: "ada", password: "" } },
  ])("refuses incomplete basic auth with $label", ({ fields }) => {
    expect(shapeDirectCredential({ type: "basic" }, fields)).toBeNull();
  });

  it("has nothing to shape for an app without credentials", () => {
    expect(shapeDirectCredential({ type: "none" }, { token: "sk-123", username: "a", password: "b" })).toBeNull();
  });
});

const entry = (category: string, authScheme?: AuthScheme): NodeTypeEntry => ({
  name: `${category} action`,
  type: `${category}.do`,
  category,
  description: "",
  auth: "connection",
  parameters: {},
  authScheme,
});

describe("keyAppIn", () => {
  const oauth: AuthScheme = { type: "oauth2", scopes: [] };
  const catalog = [entry("claude", apiKey), entry("sheets", oauth), entry("asana", oauth), entry("twilio", { type: "basic" }), entry("weather")];
  const found = async (slug: string, managed: boolean, oneClick: string[] = ["sheets", "asana", "twilio"]) => {
    getConnectionCapabilities.mockResolvedValue({ managed_available: managed });
    listManagedApps.mockResolvedValue({ apps: oneClick.map((one) => ({ slug: one })) });
    return (await keyAppIn(catalog, slug))?.name ?? null;
  };

  it.each([
    ["claude", true, "Claude"],
    ["claude", false, "Claude"],
    ["twilio", true, null],
    ["twilio", false, "Twilio"],
    ["asana", true, null],
    ["asana", false, "Asana"],
    ["sheets", false, null],
    ["weather", false, null],
    ["unheard-of", true, null],
  ])("%s, where one-click sign-in is there: %s, asks for a key as %s", async (slug, managed, name) => {
    expect(await found(slug, managed)).toBe(name);
  });
});

describe("loadByoApps", () => {
  it("lists one app per slug with a human name", async () => {
    listNodeTypes.mockResolvedValue({ node_types: [entry("slack", apiKey), entry("google-sheets", { type: "basic" })] });
    await expect(loadByoApps()).resolves.toEqual([
      { slug: "google-sheets", name: "Google Sheets", scheme: { type: "basic" } },
      { slug: "slack", name: "Slack", scheme: apiKey },
    ]);
  });

  it("drops rows a user cannot bring their own credential for", async () => {
    listNodeTypes.mockResolvedValue({
      node_types: [entry("composio-app"), entry("public-api", { type: "none" }), entry("slack", apiKey)],
    });
    await expect(loadByoApps()).resolves.toEqual([{ slug: "slack", name: "Slack", scheme: apiKey }]);
  });

  it("keeps the FIRST scheme per slug — catalog rows are per action", async () => {
    listNodeTypes.mockResolvedValue({
      node_types: [entry("slack", apiKey), { ...entry("slack", { type: "basic" }), type: "slack.other" }],
    });
    await expect(loadByoApps()).resolves.toEqual([{ slug: "slack", name: "Slack", scheme: apiKey }]);
  });

  it("asks only for the first-party rail, the only one that publishes auth shapes", async () => {
    listNodeTypes.mockResolvedValue({ node_types: [] });
    await loadByoApps();
    expect(listNodeTypes).toHaveBeenCalledWith("orchestr");
  });
});

describe("connectByoOAuth", () => {
  const post = (data: unknown, origin = window.location.origin) =>
    window.dispatchEvent(new MessageEvent("message", { data, origin }));

  const start = async (state: string) => {
    const popup = { closed: false, close: vi.fn(), focus: vi.fn(), location: { href: "" } };
    vi.spyOn(window, "open").mockReturnValue(popup as never);
    startIntegrationOAuth.mockResolvedValue({ authorize_url: "https://asana.example.com/authorize", state });
    const outcome = connectByoOAuth("asana");
    await vi.waitFor(() => expect(popup.focus).toHaveBeenCalled());
    return { popup, outcome };
  };
  afterEach(() => vi.useRealTimers());

  it("answers with the connection its popup made, and hears no other page and no other sign-in", async () => {
    const { popup, outcome } = await start("s");
    post({ type: "orchestr-oauth", state: "s", ok: true, connection: { id: "theirs" } }, "https://elsewhere.example.com");
    post({ type: "something-else", state: "s", ok: true, connection: { id: "other" } });
    post({ type: "orchestr-oauth", state: "earlier", ok: true, connection: { id: "earlier" } });
    post({ type: "orchestr-oauth", ok: true, connection: { id: "unnamed" } });
    post({ type: "orchestr-oauth", state: "s", ok: true, connection: { id: "new" } });
    await expect(outcome).resolves.toEqual({ ok: true, connection: { id: "new" } });
    expect(popup.close).toHaveBeenCalledOnce();
  });

  it("ends once a later sign-in has the window, and never closes it on that one", async () => {
    vi.useFakeTimers();
    const first = await start("1");
    const waiting = vi.getTimerCount();
    const second = await start("2");
    await expect(first.outcome).resolves.toEqual({ ok: false, reason: "superseded" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(waiting);
    await vi.advanceTimersByTimeAsync(170_000);
    expect(first.popup.close).not.toHaveBeenCalled();
    post({ type: "orchestr-oauth", state: "2", ok: true, connection: { id: "new" } });
    await expect(second.outcome).resolves.toEqual({ ok: true, connection: { id: "new" } });
  });

  it("goes on where the browser blocks the later one's window", async () => {
    const { outcome } = await start("1");
    vi.spyOn(window, "open").mockReturnValue(null);
    await expect(connectByoOAuth("hubspot")).resolves.toEqual({ ok: false, reason: "blocked" });
    post({ type: "orchestr-oauth", state: "1", ok: true, connection: { id: "new" } });
    await expect(outcome).resolves.toEqual({ ok: true, connection: { id: "new" } });
  });
});
