import { onTestFinished } from "vitest";

/** The text of each alert put up in the page from now on: what a screen reader announces again. */
export function alertsAdded(): string[] {
  const added: string[] = [];
  const watch = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        const alerts = node.matches('[role="alert"]') ? [node] : [...node.querySelectorAll('[role="alert"]')];
        added.push(...alerts.map((alert) => alert.textContent ?? ""));
      }
    }
  });
  watch.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => watch.disconnect());
  return added;
}
