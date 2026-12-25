import { describe, expect, it } from "vitest";
import type { AccountIdentity, Connection } from "@/api/client";
import type { EnvironmentSlot } from "@/api/environments";
import {
  accountInWords,
  accountLabel,
  activeConnections,
  appDisplayName,
  connectionDetails,
  connectionHealth,
  connectionInSlot,
  connectionLabel,
  describeAccount,
  matchingConnections,
} from "@/lib/connections";

const person = (over: Partial<AccountIdentity> = {}): AccountIdentity => ({
  subject: "user",
  name: null,
  id: null,
  email: null,
  handle: null,
  ...over,
});

const conn = (over: Partial<Connection> & Pick<Connection, "id" | "provider">): Connection => ({
  display_name: null,
  auth_type: "oauth2",
  ...over,
});

describe("activeConnections", () => {
  const rows = [
    conn({ id: "1", provider: "slack", status: "active" }),
    conn({ id: "2", provider: "slack", status: "pending" }),
    conn({ id: "3", provider: "slack", status: "expired" }),
    conn({ id: "4", provider: "slack", status: "failed" }),
    conn({ id: "5", provider: "slack" }),
  ];

  it("keeps only rows a step can actually run as", () => {
    expect(activeConnections(rows).map((c) => c.id)).toEqual(["1", "5"]);
  });

  it("treats a status-less row as active — older rows carry none", () => {
    expect(activeConnections([conn({ id: "5", provider: "slack" })])).toHaveLength(1);
  });

  it("returns an empty list rather than a stale one when nothing is usable", () => {
    expect(activeConnections(rows.filter((c) => c.status && c.status !== "active"))).toEqual([]);
  });
});

describe("matchingConnections", () => {
  const rows = [
    conn({ id: "1", provider: "google" }),
    conn({ id: "2", provider: "google-sheets" }),
    conn({ id: "3", provider: "slack" }),
  ];

  it("matches the provider exactly", () => {
    expect(matchingConnections(rows, "slack").map((c) => c.id)).toEqual(["3"]);
  });

  it("matches a family credential — a google account serves google-sheets", () => {
    expect(matchingConnections(rows, "google-sheets").map((c) => c.id)).toEqual(["1", "2"]);
  });

  it("does not match a merely-similar slug", () => {
    expect(matchingConnections([conn({ id: "1", provider: "goog" })], "google")).toEqual([]);
  });

  it("returns nothing for a slug-less type", () => {
    expect(matchingConnections(rows, undefined)).toEqual([]);
  });
});

describe("connectionLabel", () => {
  it("names the account when there is one, so two of the same app are told apart", () => {
    expect(connectionLabel(conn({ id: "1", provider: "slack", display_name: "Work" }))).toBe("Slack · Work");
  });

  it("falls back to the provider alone", () => {
    expect(connectionLabel(conn({ id: "1", provider: "slack" }))).toBe("Slack");
    expect(connectionLabel(conn({ id: "1", provider: "slack", display_name: "" }))).toBe("Slack");
  });

  it("names the account the provider reported when nobody has named the connection", () => {
    const gmail = conn({ id: "1", provider: "gmail", account: person({ email: "me@e2e.local", id: "me@e2e.local" }) });
    expect(connectionLabel(gmail)).toBe("Gmail · me@e2e.local");
    expect(connectionLabel({ ...gmail, display_name: "Work" })).toBe("Gmail · Work");
  });
});

describe("accountLabel / describeAccount", () => {
  it("leads with what a person recognises — the email, else the handle, name or id", () => {
    expect(accountLabel(person({ email: "me@e2e.local", handle: "me", name: "Me" }))).toBe("me@e2e.local");
    expect(accountLabel(person({ handle: "eghuzefa", id: "190477365" }))).toBe("eghuzefa");
    expect(accountLabel(person())).toBe("an unnamed account");
  });

  it("adds the id when it says something the label does not", () => {
    expect(describeAccount(person({ handle: "eghuzefa", id: "190477365" }))).toBe("eghuzefa (190477365)");
    expect(describeAccount(person({ email: "me@e2e.local", id: "me@e2e.local" }))).toBe("me@e2e.local");
  });
});

describe("appDisplayName", () => {
  it.each([
    { slug: "google-sheets", name: "Google Sheets" },
    { slug: "slack", name: "Slack" },
    { slug: "microsoft_teams", name: "Microsoft Teams" },
    { slug: "google--drive", name: "Google Drive" },
    { slug: "github", name: "GitHub" },
    { slug: "openai", name: "OpenAI" },
    { slug: "hubspot", name: "HubSpot" },
    { slug: "clickup", name: "ClickUp" },
    { slug: "constructor", name: "Constructor" },
    { slug: "", name: "" },
  ])("renders $slug as $name", ({ slug, name }) => {
    expect(appDisplayName(slug)).toBe(name);
  });
});

describe("two accounts of one app", () => {
  const airtable = (id: string, created_at: string, over: Partial<Connection> = {}) => conn({ id, provider: "airtable", created_at, ...over });
  const first = airtable("1", "2026-12-20T12:00:00Z");
  const second = airtable("2", "2026-12-21T12:00:00Z");
  const sameDay = airtable("3", "2026-12-21T12:00:18Z");
  const told = person({ email: "nina@e2e.local" });

  it("are told apart by the day each was connected, and by the second on one day", () => {
    expect(connectionDetails(first, [first, second])).toEqual(["connected Dec 20, 2026"]);
    const [a, b] = [connectionDetails(second, [first, second, sameDay]), connectionDetails(sameDay, [first, second, sameDay])];
    expect(a[0]).toMatch(/^connected Dec 21, 2026, \d+:00:00/);
    expect(b[0]).toMatch(/^connected Dec 21, 2026, \d+:00:18/);
  });

  it("carry the account the app told us beside a name given to it, never twice", () => {
    expect(connectionDetails(airtable("4", first.created_at!, { display_name: "Orders", account: told }))).toEqual([
      "nina@e2e.local",
      "connected Dec 20, 2026",
    ]);
    expect(connectionDetails(airtable("4", first.created_at!, { account: told }))).toEqual(["connected Dec 20, 2026"]);
  });

  it("read apart in a list only where they would read the same", () => {
    expect(connectionLabel(first, [first])).toBe("Airtable");
    expect([first, second].map((c) => connectionLabel(c, [first, second]))).toEqual([
      "Airtable · connected Dec 20, 2026",
      "Airtable · connected Dec 21, 2026",
    ]);
  });

  it("are named in a sentence by name, account or day, in that order", () => {
    expect(accountInWords(airtable("4", first.created_at!, { display_name: "Orders", account: told }))).toBe(
      "“Orders” (nina@e2e.local, connected Dec 20, 2026)",
    );
    expect(accountInWords(airtable("4", first.created_at!, { account: told }))).toBe("nina@e2e.local (connected Dec 20, 2026)");
    expect(accountInWords(first)).toBe("the account connected Dec 20, 2026");
    expect(accountInWords(conn({ id: "5", provider: "airtable" }))).toBe("this account");
  });
});

describe("connectionInSlot", () => {
  const slot: EnvironmentSlot = {
    app: "zoho-crm",
    connection_id: "1",
    account_label: "zoho",
    owner_user_id: "u1",
    owner_label: "nina@e2e.local",
    status: "expired",
    status_reason: "Access has expired.",
    connected_at: "2026-12-20T12:00:00Z",
  };

  it("is the pool's own row where it is there", () => {
    const own = conn({ id: "1", provider: "zoho", display_name: "Mine" });
    expect(connectionInSlot(slot, [own])).toBe(own);
  });

  it.each([
    ["zoho", null],
    ["zoho-crm", null],
    ["Sam's", "Sam's"],
  ])("takes another member's label %s for the name %s, never the app's slug", (account_label, display_name) => {
    expect(connectionInSlot({ ...slot, account_label })).toMatchObject({
      display_name,
      status: "expired",
      status_reason: "Access has expired.",
      created_at: "2026-12-20T12:00:00Z",
    });
  });

  it("leaves the day out where the slot has none", () => {
    const dateless = connectionInSlot({ ...slot, connected_at: null });
    expect(connectionDetails(dateless)).toEqual([]);
    expect(accountInWords(dateless)).toBe("this account");
    expect(accountInWords(connectionInSlot({ ...slot, account_label: "Sam's", connected_at: null }))).toBe("“Sam's”");
  });
});

describe("connectionHealth", () => {
  it.each([
    [{ status: undefined, status_reason: null }, undefined, "success", undefined],
    [{ status: "active", status_reason: null, checkable: false }, undefined, "success", undefined],
    [{ status: "active", status_reason: "Not checked yet." }, undefined, "warning", "Not checked yet."],
    [{ status: "failed", status_reason: null }, "Failed", "danger", "This connection stopped working — reconnect to fix it"],
    [{ status: "failed", status_reason: "The app refuses this key." }, "Failed", "danger", "The app refuses this key."],
  ] as const)("of %o has the word %s and a %s dot", (health, label, colour, reason) => {
    const { trouble, dot, reason: why } = connectionHealth(health);
    expect([trouble?.label, dot, why]).toEqual([label, `var(--orchestr-${colour})`, reason]);
  });

  it("calls a key nobody can check, or has checked yet, saved and not connected, and lets a reason stand before both", () => {
    const says = (health: Parameters<typeof connectionHealth>[0]) => connectionHealth({ status: "active", status_reason: null, ...health }).says;
    expect(says({})).toBe("Connected and active");
    expect(says({ checkable: true, never_checked: false })).toBe("Connected and active");
    expect(says({ checkable: true, never_checked: true })).toBe("Saved — not checked yet");
    expect(says({ checkable: true, never_checked: true, status_reason: "This key couldn't be checked." })).toBe("This key couldn't be checked.");
    expect(says({ checkable: false })).toBe("Saved — its key can't be checked");
    expect(says({ checkable: false, status: "failed", status_reason: "It can no longer be read." })).toBe("It can no longer be read.");
  });
});
