/** Puts `text` on the clipboard: false when this page has none (plain http off localhost) or the browser refused. */
export async function copyText(text: string): Promise<boolean> {
  if (!navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** How a person copies a selection on this device by hand: holding it on a touch screen, else the keyboard's shortcut. */
export type ManualCopy = { by: "touch" } | { by: "keys"; keys: "⌘C" | "Ctrl+C" };

/** How `userAgent`'s device copies by hand, `coarse` when its main pointer is a finger. */
export function manualCopyOf(userAgent: string, coarse: boolean): ManualCopy {
  if (coarse) return { by: "touch" };
  return { by: "keys", keys: /Macintosh|Mac OS X|iPhone|iPad/.test(userAgent) ? "⌘C" : "Ctrl+C" };
}
