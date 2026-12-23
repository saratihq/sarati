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

/**
 * Removes the connection that `next`, the id of a new one, takes the place of; `named` gives `next` its name too.
 * Answers why where it stays: `next` is of another app, it works again itself or couldn't be tested, or an environment uses it.
 */
export async function retireReplaced(old: Connection, next: string, named = false): Promise<string | null> {
  const outcome = await remove(old, next);
  if ("stays" in outcome) return outcome.stays;
  toast.settled(old.id);
  if (named && outcome.name) await passOn(outcome.name, next);
  return null;
}

async function remove(before: Connection, next: string): Promise<{ stays: string } | { name: Connection["display_name"] }> {
  const { id } = before;
  try {
    // Whatever was last said of it, it may work by now, and its key can't be had back.
    const check = await api.testConnection(id).catch(() => null);
    const { connections } = await api.listConnections();
    if (connections.find((c) => c.id === next)?.provider !== before.provider) {
      return { stays: "No new connection of the same app was found, so it wasn't removed." };
    }
    const old = connections.find((c) => c.id === id);
    if (!old) return { name: before.display_name };
    if (activeConnections([old]).length > 0) {
      const why = check?.ok ? "It works again" : "It still counts as connected";
      return { stays: `${why}, so it wasn't removed. You now have both: remove the one you don't need.` };
    }
    if (!check) return { stays: "It couldn't be tested just now, so it wasn't removed. Remove it under Connected if it no longer works." };
    await deleteConnection(id);
    return { name: old.display_name };
  } catch (e) {
    if (e instanceof ConnectionInUseError) return { stays: stillUsed(e.references) };
    return { stays: "It couldn't be removed just now. Remove it under Connected." };
  }
}

async function passOn(name: string, heir: string): Promise<void> {
  try {
    await api.renameConnection(heir, name);
  } catch {
    toast.warning(
      `The new connection isn't named “${name}” yet`,
      "The old one is gone. Give the new one its name under Connected.",
    );
  }
}

/** What each environment is called: by its name, and with its workspace where that name comes up twice. */
export function environmentNames(references: ConnectionReference[]): string[] {
  const names = references.map(({ environment }) => environment);
  const twice = (name: string) => names.indexOf(name) !== names.lastIndexOf(name);
  return references.map(({ environment, workspace }) => (twice(environment) ? `${environment} in ${workspace}` : environment));
}

function stillUsed(references: ConnectionReference[]): string {
  const names = new Intl.ListFormat("en").format(environmentNames(references));
  const who = `${names || "An environment"} still ${references.length > 1 ? "use" : "uses"} it`;
  return `${who}. Steps there fail until you assign the new one under Integrations → Environments.`;
}
