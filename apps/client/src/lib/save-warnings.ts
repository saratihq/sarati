import type { SaveWarning } from "@/api/client";
import { formatCount } from "@/lib/format";
import { toast } from "@/lib/toast";

/** How many problems an entry stands for: one, or as many as the service says it left out of a long list. */
export function countOf(message: string): number {
  const leftOut = /^And ([\d,]+) more\.$/.exec(message)?.[1];
  return leftOut ? Number(leftOut.replaceAll(",", "")) : 1;
}

/** The first of what the service flagged, and how many more there are. */
export function firstAndMore([first = "", ...rest]: readonly string[]): string {
  const more = rest.reduce((sum, message) => sum + countOf(message), 0);
  return more > 0 ? `${first} (+${formatCount(more)} more)` : first;
}

/** A warning of `messages`, the first of them shown and the rest a click away. */
export function warnOf(title: string, messages: readonly string[]): number {
  const said = firstAndMore(messages);
  return messages.length > 1 ? toast.warning(title, said, messages) : toast.warning(title, said);
}

/** The save or merge went through — but say what the service flagged about what it wrote. Returns the toast's id, if it said anything. */
export function warnSaved(title: string, warnings: readonly SaveWarning[] | undefined): number | undefined {
  if (!warnings?.length) return undefined;
  return warnOf(title, warnings.map(({ message }) => message));
}
