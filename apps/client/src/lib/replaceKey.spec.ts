import { describe, expect, it } from "vitest";
import type { AccountIdentity, KeyQuestion, KeyReplaced } from "@/api/client";
import type { ConnectionUse } from "@/api/environments";
import { keyQuestionText, keyReplacedText, startsTriggers, whereUsed } from "@/lib/replaceKey";

const person = (id: string, email: string): AccountIdentity => ({ subject: "user", id, email, name: null, handle: null });
const [NINA, OMAR] = [person("1", "nina@e2e.local"), person("2", "omar@e2e.local")];
const NEW_START = /[Ii]ts triggers start from now, and events still waiting for them are dropped\.$/;

describe("keyQuestionText", () => {
  const ask = (question: Partial<KeyQuestion> & Pick<KeyQuestion, "code">, triggers = true) =>
    keyQuestionText({ confirm: "x", account: null, was: null, mode: null, ...question }, "Stripe", triggers);

  it.each<[Partial<KeyQuestion> & Pick<KeyQuestion, "code">, string, RegExp]>([
    [
      { code: "CONFIRM_ACCOUNT", account: OMAR, was: NINA },
      "Use another Stripe account?",
      /^This key belongs to omar@e2e\.local, not to nina@e2e\.local\. Everything that uses this connection acts as omar@e2e\.local from now on\. /,
    ],
    [
      { code: "CONFIRM_ACCOUNT", account: OMAR },
      "Use another Stripe account?",
      /^This key belongs to omar@e2e\.local, and Stripe can’t say whose the old one was\. /,
    ],
    [
      { code: "CONFIRM_ACCOUNT", account: { ...OMAR, email: NINA.email }, was: NINA },
      "Use another Stripe account?",
      /^This key belongs to nina@e2e\.local \(2\), not to nina@e2e\.local \(1\)\. /,
    ],
    [
      { code: "KEY_MODE", mode: { was: "test", now: "live" } },
      "Go from test to live data?",
      /^This is a live key, and the old one a test key\. Everything that uses this connection works on your live data from now on\. /,
    ],
    [{ code: "ACCOUNT_UNKNOWN" }, "Is this key for the same Stripe account?", /^Stripe doesn’t say which account a key belongs to\. If it is another one, /],
    [{ code: "KEY_UNCHECKED" }, "Use a key nobody could check?", /^Stripe gave no clear answer about this key, so it may not work, or belong to another account\. /],
  ])("says what isn't the same or isn't known, and what follows: %o", (question, title, message) => {
    const text = ask(question);
    expect(text.title).toBe(title);
    expect(text.message).toMatch(message);
    expect(text.message).toMatch(NEW_START);
    expect(ask(question, false).message).toMatch(message.source.endsWith(" ") ? new RegExp(message.source.trimEnd()) : message);
    expect(ask(question, false).message).not.toMatch(/trigger|event/);
  });
});

describe("keyReplacedText", () => {
  const after = (more: Partial<Omit<KeyReplaced, "webhooks">> & { webhooks?: Partial<KeyReplaced["webhooks"]> }) =>
    keyReplacedText({
      connection: { id: "c1", provider: "stripe", display_name: "Sales" } as never,
      detail: null,
      key_revision: 1,
      same_account: true,
      events: null,
      ...more,
      webhooks: { listening: 0, failed: [], failed_unlisted: 0, setting_up: [], setting_up_unlisted: 0, ...more.webhooks },
    });
  const hook = (workflow_name: string, reason: string | null) => ({ workflow_id: workflow_name, workflow_name, environment: "prod", reason });

  it("says no more than that where nothing is open", () => {
    expect(after({ webhooks: { listening: 2 } })).toEqual({ kind: "success", title: "Key of “Sales” replaced", text: undefined, each: [] });
  });

  it("says what becomes of events", () => {
    expect(after({ events: "catching_up" }).text).toBe("Events since the old key stopped working come in now.");
    expect(after({ events: "from_now" }).text).toBe("Its triggers start from now, and events that were waiting are dropped.");
  });

  it("never calls it a success where the check left something open", () => {
    expect(after({ detail: "We can't check this key.", events: "from_now" })).toMatchObject({
      kind: "info",
      text: "We can't check this key. Its triggers start from now, and events that were waiting are dropped.",
    });
  });

  it("names each trigger the key can't start, why, and counts those it may not name", () => {
    const refused = "github: the app answered HTTP 403";
    expect(after({ webhooks: { failed: [hook("Deploys", refused)] } })).toMatchObject({
      kind: "warning",
      title: "Key of “Sales” replaced, but 1 trigger can’t start runs with it",
      each: [`Deploys in prod: ${refused}`],
    });
    expect(after({ webhooks: { failed: [hook("Deploys", refused)], failed_unlisted: 2 } })).toMatchObject({
      title: "Key of “Sales” replaced, but 3 triggers can’t start runs with it",
      each: [`Deploys in prod: ${refused}`, "2 in workflows you can’t open"],
    });
  });

  it("says how many are still being set up, which is no trouble yet", () => {
    expect(after({ webhooks: { setting_up: [hook("Deploys", null)] } })).toMatchObject({ kind: "success", text: "1 trigger is still being set up." });
    expect(after({ webhooks: { setting_up: [hook("Deploys", null)], setting_up_unlisted: 1 } }).text).toBe("2 triggers are still being set up.");
  });
});

describe("whereUsed", () => {
  const use = (environment: string, workspace: string, ...names: string[]): ConnectionUse["references"][number] => ({
    environment_id: `${environment} ${workspace}`,
    environment,
    workspace,
    workflows_affected: names.length,
    workflows: names.map((name) => ({ id: name, name })),
  });

  it("names each environment with its first workflows, its workspace where the name comes up twice, and counts the rest", () => {
    expect(
      whereUsed({
        references: [use("prod", "Acme", "A", "B", "C", "D", "E"), use("prod", "Personal", "F"), use("staging", "Acme")],
        unlisted: 1,
      }),
    ).toEqual(["prod in Acme: A, B, C, 2 more", "prod in Personal: F", "staging", "1 environment in workspaces you can’t open"]);
    expect(whereUsed({ references: [], unlisted: 0 })).toEqual([]);
  });

  it("may start triggers where a workflow runs there, or where nobody here can see", () => {
    expect(startsTriggers({ references: [use("prod", "Acme"), use("staging", "Acme", "A")], unlisted: 0 })).toBe(true);
    expect(startsTriggers({ references: [], unlisted: 1 })).toBe(true);
    expect(startsTriggers({ references: [use("prod", "Acme")], unlisted: 0 })).toBe(false);
  });
});
