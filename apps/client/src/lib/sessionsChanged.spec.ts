import { afterEach, expect, it, vi } from "vitest";
import { announceSessionsChanged, onSessionsChanged, tellOtherTabs } from "@/lib/sessionsChanged";

const KEY = "sarati:sessions-changed";
/** What this tab hears when another stores `key`. */
const elsewhere = (key: string) => window.dispatchEvent(new StorageEvent("storage", { key, newValue: "1" }));

afterEach(() => vi.restoreAllMocks());

it("hears this tab's own word and another tab's, no other stored value, and nothing once stopped", () => {
  const heard = vi.fn();
  const stop = onSessionsChanged(heard);
  announceSessionsChanged();
  elsewhere(KEY);
  expect(heard).toHaveBeenCalledTimes(2);
  elsewhere("orchestr:active-org");
  expect(heard).toHaveBeenCalledTimes(2);
  stop();
  announceSessionsChanged();
  elsewhere(KEY);
  expect(heard).toHaveBeenCalledTimes(2);
});

it("tells the other tabs by a stored value, and fails nothing where none can be stored", () => {
  tellOtherTabs();
  expect(window.localStorage.getItem(KEY)).not.toBeNull();
  vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  expect(tellOtherTabs).not.toThrow();
});
