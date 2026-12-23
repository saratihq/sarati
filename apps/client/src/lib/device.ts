import type { DeviceSession } from "@/api/client";

/** A signed-in device as its list names it: by the browser and system the service knows it by, e.g. "Chrome on macOS", else by its user agent's first word; for display only. */
export function describeDevice({ device, user_agent }: Pick<DeviceSession, "device" | "user_agent">): string {
  return device ?? (user_agent?.trim().split(/\s+/)[0].slice(0, 40) || "Unknown device");
}

/** Whether a user agent is a phone or tablet's. */
export function isMobileDevice(userAgent: string | null): boolean {
  return /iPhone|iPad|Android|Mobile/.test(userAgent ?? "");
}
