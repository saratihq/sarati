import { describe, expect, it } from "vitest";
import { describeDevice, isMobileDevice } from "@/lib/device";

const MAC_CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAC_SAFARI =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
const WINDOWS_EDGE =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const LINUX_FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";

describe("describeDevice", () => {
  it.each([
    [MAC_CHROME, "Chrome on macOS"],
    [MAC_SAFARI, "Safari on macOS"],
    [WINDOWS_EDGE, "Edge on Windows"],
    [IPHONE_SAFARI, "Safari on iPhone"],
    [ANDROID_CHROME, "Chrome on Android"],
    [LINUX_FIREFOX, "Firefox on Linux"],
  ])("names %s", (agent, named) => {
    expect(describeDevice(agent)).toBe(named);
  });

  it("names a client that is no browser by its first word, and an unknown one as such", () => {
    expect(describeDevice("curl/8.7.1")).toBe("curl/8.7.1");
    expect(describeDevice(null)).toBe("Unknown device");
    expect(describeDevice("  ")).toBe("Unknown device");
  });
});

describe("isMobileDevice", () => {
  it("is a phone or tablet's agent only", () => {
    expect(isMobileDevice(IPHONE_SAFARI)).toBe(true);
    expect(isMobileDevice(ANDROID_CHROME)).toBe(true);
    expect(isMobileDevice(MAC_CHROME)).toBe(false);
    expect(isMobileDevice(null)).toBe(false);
  });
});
