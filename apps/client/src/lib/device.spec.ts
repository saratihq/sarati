import { describe, expect, it } from "vitest";
import { describeDevice, isMobileDevice } from "@/lib/device";

const MAC_CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

describe("describeDevice", () => {
  it("shows the service's name for it", () => {
    expect(describeDevice({ device: "Chrome on macOS", user_agent: MAC_CHROME })).toBe("Chrome on macOS");
  });

  it("names a client the service has no name for by its first word, and an unknown one as such", () => {
    expect(describeDevice({ device: null, user_agent: "curl/8.7.1 extra" })).toBe("curl/8.7.1");
    expect(describeDevice({ device: null, user_agent: null })).toBe("Unknown device");
    expect(describeDevice({ device: null, user_agent: "  " })).toBe("Unknown device");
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
