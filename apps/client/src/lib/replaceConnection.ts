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

/** Removes the connection a new one takes the place of. Answers why where it stays: it works again itself, or an environment uses it. */
export async function retireReplaced(old: Connection): Promise<string | null> {
  const why = await reasonToStay(old.id);
  if (!why) toast.settled(old.id);
  return why;
}

const find = async (id: string) => (await api.listConnections()).connections.find((c) => c.id === id);

async function reasonToStay(id: string): Promise<string | null> {
  try {
    // Read again: a Test may have found it working since Reconnect was pressed, and its key can't be had back.
    let old = await find(id);
    if (old?.status_reason && activeConnections([old]).length > 0) {
      // What its last check left open may have an answer by now.
      await api.testConnection(id);
      old = await find(id);
    }
    if (!old) return null;
    if (activeConnections([old]).length > 0) {
      const why = old.status_reason ? "It still counts as connected" : "It works again";
      return `${why}, so it wasn't removed. You now have both: remove the one you don't need.`;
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
