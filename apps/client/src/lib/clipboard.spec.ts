import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText, manualCopyOf } from "@/lib/clipboard";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const IPAD = "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

const realClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const setClipboard = (value: unknown) => Object.defineProperty(navigator, "clipboard", { configurable: true, value });

afterEach(() => {
  if (realClipboard) Object.defineProperty(navigator, "clipboard", realClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

describe("clipboard: copyText", () => {
  it("puts the text on the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    expect(await copyText("hello")).toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello");
  });

  it("says it failed when the browser refuses", async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new DOMException("denied", "NotAllowedError")) });
    expect(await copyText("hello")).toBe(false);
  });

  it("says it failed on a page with no clipboard, as plain http off localhost has", async () => {
    setClipboard(undefined);
    expect(await copyText("hello")).toBe(false);
  });
});

describe("clipboard: how a device copies by hand", () => {
  it.each([
    ["a Mac", MAC, false, { by: "keys", keys: "⌘C" }],
    ["Windows", WINDOWS, false, { by: "keys", keys: "Ctrl+C" }],
    ["an iPad with a keyboard and pointer", IPAD, false, { by: "keys", keys: "⌘C" }],
    ["a touch screen", IPAD, true, { by: "touch" }],
    ["a touch laptop", WINDOWS, true, { by: "touch" }],
  ] as const)("on %s", (_, userAgent, coarse, expected) => {
    expect(manualCopyOf(userAgent, coarse)).toEqual(expected);
  });
});
