import * as api from "@/api/client";
import type { Connection } from "@/api/client";
import { ConnectionInUseError, deleteConnection, type ConnectionReference } from "@/api/environments";
import { accountLabel, activeConnections } from "@/lib/connections";
import { timeAgo } from "@/lib/format";
import { toast } from "@/lib/toast";

/** How a sentence points at a connection of an app the reader already knows: by its name or account, else by its age. */
export function pointAt({ display_name, account, created_at }: Connection): string {
  const name = display_name || (account ? accountLabel(account) : "");
  if (name) return `“${name}”`;
  return created_at ? `the connection added ${timeAgo(created_at)}` : "the old connection";
}

/** Removes the connection a working new one takes the place of, and says so where it stays: it works again itself, or an environment uses it. */
export async function retireReplaced(old: Connection, appName: string): Promise<void> {
  const why = await reasonToStay(old.id);
  if (why) toast.warning(`The old ${appName} connection is still there`, why);
}

async function reasonToStay(id: string): Promise<string | null> {
  try {
    const { connections } = await api.listConnections();
    // Read again: a Test may have found it working since Reconnect was pressed, and its key can't be had back.
    const old = connections.find((c) => c.id === id);
    if (!old) return null;
    if (activeConnections([old]).length > 0) {
      return "It works again, so it wasn't removed. You now have both: remove the one you don't need.";
    }
    await deleteConnection(id);
    return null;
  } catch (e) {
    if (e instanceof ConnectionInUseError) return stillUsed(e.references);
    return "It couldn't be removed just now. Remove it under Connected.";
  }
}

function stillUsed(references: ConnectionReference[]): string {
  const names = new Intl.ListFormat("en").format(references.map(({ environment }) => environment));
  const who = `${names || "An environment"} still ${references.length > 1 ? "use" : "uses"} it`;
  return `${who}. Steps there fail until an owner assigns the new one under Integrations → Environments.`;
}
