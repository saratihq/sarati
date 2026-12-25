import type { KeyQuestion, KeyReplaced } from "@/api/client";
import type { ConnectionUse } from "@/api/environments";
import { accountLabel, describeAccount } from "@/lib/connections";
import { environmentNames } from "@/lib/replaceConnection";

const START_ANEW = "Its triggers start from now, and events still waiting for them are dropped.";

/** What a new key's question says: what isn't known or isn't the same, and what follows from a yes. */
export function keyQuestionText({ code, account, was, mode }: KeyQuestion, app: string): { title: string; message: string } {
  if (code === "CONFIRM_ACCOUNT" && account) {
    const instead = was ? `, not to ${describeAccount(was)}` : `, and ${app} can’t say whose the old one was`;
    return {
      title: `Use another ${app} account?`,
      message: `This key belongs to ${describeAccount(account)}${instead}. Everything that uses this connection acts as ${accountLabel(account)} from now on. ${START_ANEW}`,
    };
  }
  if (code === "KEY_MODE" && mode) {
    return {
      title: `Go from ${mode.was} to ${mode.now} data?`,
      message: `This is a ${mode.now} key, and the old one a ${mode.was} key. Everything that uses this connection works on your ${mode.now} data from now on. ${START_ANEW}`,
    };
  }
  if (code === "KEY_UNCHECKED") {
    return {
      title: "Use a key nobody could check?",
      message: `${app} gave no clear answer about this key, so it may not work, or belong to another account. ${START_ANEW}`,
    };
  }
  return {
    title: `Is this key for the same ${app} account?`,
    message: `${app} doesn’t say which account a key belongs to. If it is another one, everything that uses this connection acts as that account from now on. Either way: its triggers start from now, and events still waiting for them are dropped.`,
  };
}

const AFTER = {
  catching_up: "Events since the old key stopped working come in now.",
  from_now: "Its triggers start from now, and events that were waiting are dropped.",
};

const triggers = (count: number) => `${count} trigger${count === 1 ? "" : "s"}`;

/** What to say once a key is replaced: what its check left open, what becomes of events, and which triggers it can't start. */
export function keyReplacedText({ detail, events, webhooks }: KeyReplaced): {
  kind: "success" | "info" | "warning";
  title: string;
  text?: string;
  each: string[];
} {
  const failed = webhooks.failed.length + webhooks.failed_unlisted;
  const settingUp = webhooks.setting_up.length + webhooks.setting_up_unlisted;
  const text = [
    detail,
    events && AFTER[events],
    settingUp > 0 && `${triggers(settingUp)} ${settingUp === 1 ? "is" : "are"} still being set up.`,
  ];
  const each = webhooks.failed.map(({ workflow_name, environment, reason }) => `${workflow_name} in ${environment}: ${reason}`);
  if (webhooks.failed_unlisted > 0) each.push(`${webhooks.failed_unlisted} in workflows you can’t open`);
  return {
    kind: failed > 0 ? "warning" : detail ? "info" : "success",
    title: failed > 0 ? `Key replaced, but ${triggers(failed)} can’t start runs with it` : "Key replaced",
    text: text.filter(Boolean).join(" ") || undefined,
    each,
  };
}

const NAMED = 3;

/** Each environment that runs as a connection, with its first few workflows, and how many more there are. */
export function whereUsed({ references, unlisted }: ConnectionUse): string[] {
  const names = environmentNames(references);
  const lines = references.map(({ workflows }, i) => {
    const more = workflows.length - NAMED;
    const listed = workflows.slice(0, NAMED).map(({ name }) => name);
    if (more > 0) listed.push(`${more} more`);
    return listed.length > 0 ? `${names[i]}: ${listed.join(", ")}` : names[i]!;
  });
  if (unlisted > 0) lines.push(`${unlisted} environment${unlisted === 1 ? "" : "s"} in workspaces you can’t open`);
  return lines;
}
