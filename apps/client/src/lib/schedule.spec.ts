import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clocksChange, cronOf, dayTimeOf, nextRunInWords, scheduleInWords, scheduleOf, scheduleOnCard } from "@/lib/schedule";

const cron = (cron: string, timezone = "Asia/Dubai") => ({ cron, interval_minutes: null, timezone });
const every = (interval_minutes: number) => ({ cron: null, interval_minutes, timezone: "UTC" });

describe("a cron read as a time on days", () => {
  it.each<[string, string, number[] | null]>([
    ["0 9 * * *", "09:00", null],
    ["  5   17 * * * ", "17:05", null],
    ["0 9 * * 1", "09:00", [1]],
    ["0 9 * * 1-5", "09:00", [1, 2, 3, 4, 5]],
    ["0 9 * * MON,wed", "09:00", [1, 3]],
    ["0 9 * * 5-7", "09:00", [0, 5, 6]],
    ["0 0 * * 0-6", "00:00", [0, 1, 2, 3, 4, 5, 6]],
  ])("%s", (text, time, days) => {
    expect(dayTimeOf(text)).toEqual({ time, days });
  });

  it.each([
    "", "0 9 * *", "0 9 1 * *", "0 9 * 1 *", "*/5 9 * * *", "0 9,17 * * *", "0 9-17 * * *", "60 9 * * *", "0 24 * * *",
    "0 9 * * 8", "0 9 * * 1/2", "0 9 * * 5-1", "0 9 * * 1-2-3", "0 9 * * 5L", "0 9 * * 1#2", "0 9 * * ?", "0 9 * * 1,", "0 0 9 * * *", "@daily",
  ])("leaves %j to the cron field", (text) => {
    expect(dayTimeOf(text)).toBeNull();
  });
});

describe("a time on days written as a cron", () => {
  it.each<[string, string, number[] | null]>([
    ["0 9 * * *", "09:00", null],
    ["5 17 * * 1", "17:05", [1]],
    ["0 9 * * 1-5", "09:00", [5, 4, 3, 2, 1]],
    ["0 9 * * 0,6", "09:00", [6, 0]],
    ["0 9 * * 0,2-4,6", "09:00", [0, 2, 3, 4, 6]],
    ["0 9 * * 0-6", "09:00", [0, 1, 2, 3, 4, 5, 6]],
  ])("%s, and reads back the same", (text, time, days) => {
    expect(cronOf({ time, days })).toBe(text);
    expect(dayTimeOf(text)).toEqual({ time, days: days && [...days].sort() });
  });
});

describe("a schedule in words", () => {
  it.each([
    [cron("0 9 * * *"), "Every day at 9:00 AM, Asia/Dubai"],
    [cron("0 9 * * 0-6"), "Every day at 9:00 AM, Asia/Dubai"],
    [cron("30 7 * * 1", "UTC"), "Every Monday at 7:30 AM, UTC"],
    [cron("0 9 * * 1-5"), "Every Monday to Friday at 9:00 AM, Asia/Dubai"],
    [cron("0 9 * * 6,0"), "Every Saturday and Sunday at 9:00 AM, Asia/Dubai"],
    [cron("0 9 * * 1,3,5-7"), "Every Monday, Wednesday and Friday to Sunday at 9:00 AM, Asia/Dubai"],
    [cron("0 0 * * *"), "Every day at 12:00 AM, Asia/Dubai"],
    [cron("8 13 * * *"), "Every day at 1:08 PM, Asia/Dubai"],
    [cron("0 9 1 * *"), "On the cron schedule 0 9 1 * *, Asia/Dubai"],
    [every(1), "Every minute"],
    [every(15), "Every 15 minutes"],
    [every(60), "Every hour"],
    [every(90), "Every 90 minutes"],
    [every(120), "Every 2 hours"],
  ])("%j", (schedule, words) => {
    expect(scheduleInWords(schedule)).toBe(words);
  });
});

describe("a schedule on its step's card", () => {
  it.each([
    [{ cron: "0 9 * * *" }, "Every day at 9:00 AM"],
    [{ cron: "0 9 * * *", timezone: "UTC" }, "Every day at 9:00 AM"],
    [{ cron: "0 9 * * *", timezone: "Africa/Abidjan" }, "Every day at 9:00 AM"],
    [{ cron: "0 9 * * *", timezone: "Europe/London" }, "Every day 9:00 AM London"],
    [{ cron: "0 9 * * 1-5", timezone: "America/New_York" }, "Weekdays 9:00 AM New York"],
    [{ cron: "0 9 * * *", timezone: "Nowhere/Known" }, "Every day 9:00 AM Known"],
    [{ cron: "0 9 * * 1-5" }, "Weekdays at 9:00 AM"],
    [{ cron: "0 9 * * 3" }, "Wednesdays at 9:00 AM"],
    [{ cron: "0 9 * * 1,3,5" }, "Mon, Wed, Fri at 9:00 AM"],
    [{ cron: "0 9 * * 0,6" }, "Sat, Sun at 9:00 AM"],
    [{ cron: "0 9 * * 1-4" }, "Mon to Thu at 9:00 AM"],
    [{ cron: "0 9 * * 1-3,5" }, "Mon to Wed, Fri at 9:00 AM"],
    [{ cron: "0 9 * * 0,1,3,5" }, "4 days a week at 9:00 AM"],
    [{ cron: "0 9 * * 0-3,5,6" }, "6 days a week at 9:00 AM"],
    [{ cron: "0 9 1 * *", timezone: "Asia/Dubai" }, "On a cron schedule"],
    [{ cron: "" }, "On a cron schedule"],
    [{ interval_minutes: 5, timezone: "Asia/Dubai" }, "Every 5 minutes"],
    [{}, "Every 15 minutes"],
  ])("%j", (parameters, words) => {
    expect(scheduleOnCard(scheduleOf(parameters))).toBe(words);
  });

  it("names a zone whose clocks are the same today and not in summer", () => {
    vi.useFakeTimers({ now: new Date("2026-12-27T12:00:00Z") });
    expect(scheduleOnCard(scheduleOf({ cron: "0 9 * * *", timezone: "Europe/Lisbon" }))).toBe("Every day 9:00 AM Lisbon");
    vi.useRealTimers();
  });
});

it.each([
  ["Europe/London", true],
  ["America/New_York", true],
  ["Africa/Cairo", true],
  ["Asia/Dubai", false],
  ["Asia/Kolkata", false],
  ["UTC", false],
  ["Nowhere/Known", false],
])("the clocks of %s change: %s", (timezone, change) => {
  expect(clocksChange(timezone)).toBe(change);
});

// The suite's own clock is UTC.
describe("the next run in words", () => {
  beforeEach(() => void vi.useFakeTimers({ now: new Date("2026-12-27T12:00:00Z") }));
  afterEach(() => void vi.useRealTimers());

  it.each([
    ["2026-12-28T09:00:00Z", cron("0 9 * * *", "UTC"), "Next run Dec 28, 9:00 AM"],
    ["2026-12-28T05:00:00Z", cron("0 9 * * *"), "Next run Dec 28, 5:00 AM, your time"],
    ["2026-12-27T12:15:00Z", { ...every(15), timezone: "Asia/Dubai" }, "Next run Dec 27, 12:15 PM"],
    ["2026-12-27T12:00:00Z", cron("0 12 * * *", "UTC"), "Next run within a minute"],
  ])("%s", (at, schedule, words) => {
    expect(nextRunInWords(at, schedule)).toBe(words);
  });
});
