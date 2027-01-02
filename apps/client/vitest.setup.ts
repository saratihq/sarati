import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterAll, afterEach, beforeEach } from "vitest";

// The default second is too short for a page to settle on a slow CI machine.
configure({ asyncUtilTimeout: 5_000 });

// Node ships its own no-op `localStorage` global, and it SHADOWS jsdom's inside the test environment
// — every setItem/removeItem call would throw. Install a real in-memory Storage instead.
function createStorage(): Storage {
  const entries = new Map<string, string>();
  return {
    get length() {
      return entries.size;
    },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(String(key)) ?? null,
    setItem: (key: string, value: string) => void entries.set(String(key), String(value)),
    removeItem: (key: string) => void entries.delete(String(key)),
    clear: () => entries.clear(),
  } as Storage;
}

for (const name of ["localStorage", "sessionStorage"] as const) {
  Object.defineProperty(globalThis, name, { configurable: true, value: createStorage() });
}

// Chromium drops focus to the page from a control the moment it is disabled; jsdom keeps it, and blurs only what can take focus.
new MutationObserver(() => {
  const focused = document.activeElement as (HTMLElement & { disabled?: boolean }) | null;
  if (!focused?.disabled) return;
  focused.disabled = false;
  focused.blur();
  focused.disabled = true;
}).observe(document, { attributes: true, attributeFilter: ["disabled"], subtree: true });

// Chromium blurs the focused control, firing focusout, as the node holding it is taken out; jsdom fires nothing.
const removeChild = Node.prototype.removeChild;
Node.prototype.removeChild = function <T extends Node>(this: Node, child: T): T {
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && focused !== document.body && child.contains(focused)) focused.blur();
  return removeChild.call(this, child) as T;
};

// Chromium's scroll calls answer with a promise, which React calls as a clean-up if an effect hands it back; jsdom answers nothing.
const scrolled = () => Promise.resolve();
Element.prototype.scrollIntoView = scrolled;
for (const target of [Element.prototype, window]) Object.assign(target, { scroll: scrolled, scrollTo: scrolled, scrollBy: scrolled });

// `globals` is off, so RTL's own auto-cleanup never registers.
afterEach(cleanup);

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  // jsdom keeps its cookie jar for the whole file; expire whatever the previous test left behind.
  for (const pair of document.cookie.split(";")) {
    const name = pair.split("=")[0]?.trim();
    if (name) document.cookie = `${name}=; Path=/; Max-Age=0`;
  }
});

// No test reaches a real server: one that brings no answer of its own gets a refused connection's, at once.
globalThis.fetch = () => Promise.reject(new TypeError("Failed to fetch"));

// The app leaves short timers behind ("Copied" for a moment): one that fires once a file's page is gone fails the whole run.
const { setTimeout: start } = globalThis;
const started = new Set<ReturnType<typeof start>>();
globalThis.setTimeout = Object.assign((...args: Parameters<typeof start>) => {
  const timer = start(...args);
  started.add(timer);
  return timer;
}, start);
afterAll(() => started.forEach((timer) => clearTimeout(timer)));
