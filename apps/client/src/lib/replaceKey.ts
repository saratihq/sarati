import type { KeyQuestion, KeyReplaced } from "@/api/client";
import type { ConnectionUse } from "@/api/environments";
import { accountLabel, namedApart } from "@/lib/connections";
import { environmentNames, pointAt } from "@/lib/replaceConnection";

const START_ANEW = " Its triggers start from now, and events still waiting for them are dropped.";

/** What a new key's question says: what isn't known or isn't the same, and what follows from a yes, for its triggers too where it may have some. */
export function keyQuestionText(
  { code, account, was, mode }: KeyQuestion,
  app: string,
  triggers: boolean,
): { title: string; message: string } {
  const anew = triggers ? START_ANEW : "";
  if (code === "CONFIRM_ACCOUNT" && account) {
    const whose = was ? namedApart(account, was).join(", not to ") : `${accountLabel(account)}, and ${app} can’t say whose the old one was`;
    return {
      title: `Use another ${app} account?`,
      message: `This key belongs to ${whose}. Everything that uses this connection acts as ${accountLabel(account)} from now on.${anew}`,
    };
  }
  if (code === "KEY_MODE" && mode) {
    return {
      title: `Go from ${mode.was} to ${mode.now} data?`,
      message: `This is a ${mode.now} key, and the old one a ${mode.was} key. Everything that uses this connection works on your ${mode.now} data from now on.${anew}`,
    };
  }
  if (code === "KEY_UNCHECKED") {
    return {
      title: "Use a key nobody could check?",
      message: `${app} gave no clear answer about this key, so it may not work, or belong to another account.${anew}`,
    };
  }
  return {
    title: `Is this key for the same ${app} account?`,
    message: `${app} doesn’t say which account a key belongs to. If it is another one, everything that uses this connection acts as that account from now on.${triggers ? " Either way: its triggers start from now, and events still waiting for them are dropped." : ""}`,
  };
}

const AFTER = {
  catching_up: "Events since the old key stopped working come in now.",
  from_now: "Its triggers start from now, and events that were waiting are dropped.",
};

const triggers = (count: number) => `${count} trigger${count === 1 ? "" : "s"}`;

/** What to say once the key of what the reader knows as `called` is replaced: what its check left open, what becomes of events, and which triggers it can't start. */
export function keyReplacedText({ connection, detail, events, webhooks }: KeyReplaced, called = pointAt(connection)): {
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
    title: `Key of ${called} replaced${failed > 0 ? `, but ${triggers(failed)} can’t start runs with it` : ""}`,
    text: text.filter(Boolean).join(" ") || undefined,
    each,
  };
}

/** Whether any trigger may listen with a connection: only an environment's workflows do. */
export function startsTriggers({ references, unlisted }: ConnectionUse): boolean {
  return unlisted > 0 || references.some(({ workflows }) => workflows.length > 0);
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
