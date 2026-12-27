import { formatDateTime, formatTimeOfDay } from "@/lib/format";

/** A cron that says one time of day, every day or on some days of the week. */
export interface DayTime {
  /** "09:00". */
  time: string;
  /** Sunday is 0; null is every day. */
  days: number[] | null;
}

/** The days of a week, Monday first, by a cron's number. */
export const WEEK = [1, 2, 3, 4, 5, 6, 0];

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const CRON_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

export const dayName = (day: number): string => DAY_NAMES[day];

const twoDigits = (n: number): string => String(n).padStart(2, "0");

/** The number `text` writes, up to `max`; null for anything else a cron field can hold. */
function numberUpTo(text: string, max: number): number | null {
  const n = /^\d{1,2}$/.test(text) ? Number(text) : NaN;
  return n <= max ? n : null;
}

function weekday(text: string): number | null {
  const named = CRON_NAMES.indexOf(text.toUpperCase());
  return named >= 0 ? named : numberUpTo(text, 7);
}

/** The days a cron's last field lists, such as "1-5" or "MON,WED"; null for any other form of it. */
function daysOf(field: string): number[] | null {
  const days = new Set<number>();
  for (const part of field.split(",")) {
    const [from, to = from, ...more] = part.split("-").map(weekday);
    if (from === null || to === null || more.length > 0 || from > to) return null;
    for (let day = from; day <= to; day++) days.add(day % 7);
  }
  return [...days].sort((a, b) => a - b);
}

/** What `cron` says as a time on days; null when only a cron says it. */
export function dayTimeOf(cron: string): DayTime | null {
  const [minuteField, hourField, dayOfMonth, month, dayOfWeek, ...more] = cron.trim().split(/\s+/);
  if (dayOfWeek === undefined || more.length > 0 || dayOfMonth !== "*" || month !== "*") return null;
  const minute = numberUpTo(minuteField, 59);
  const hour = numberUpTo(hourField, 23);
  const days = dayOfWeek === "*" ? null : daysOf(dayOfWeek);
  if (minute === null || hour === null || (days === null && dayOfWeek !== "*")) return null;
  return { time: `${twoDigits(hour)}:${twoDigits(minute)}`, days };
}

/** `days`, in the order of `order`, with three or more in a row told by the first and the last. */
function inRows<T>(days: number[], order: number[], one: (day: number) => T, row: (first: number, last: number) => T): T[] {
  const parts: T[] = [];
  let start = 0;
  while (start < order.length) {
    let end = start;
    while (end < order.length && days.includes(order[end])) end++;
    if (end - start >= 3) parts.push(row(order[start], order[end - 1]));
    else parts.push(...order.slice(start, end).map(one));
    start = end + 1;
  }
  return parts;
}

/** The cron of a time on days, as people write it: "0 9 * * 1-5". */
export function cronOf({ time, days }: DayTime): string {
  const [hour, minute] = time.split(":").map(Number);
  const field = days ? inRows(days, [0, 1, 2, 3, 4, 5, 6], String, (first, last) => `${first}-${last}`).join(",") : "*";
  return `${minute} ${hour} * * ${field}`;
}

function daysInWords(days: number[] | null): string {
  if (!days || days.length === WEEK.length) return "Every day";
  const parts = inRows(days, WEEK, dayName, (first, last) => `${dayName(first)} to ${dayName(last)}`);
  const last = parts.pop();
  return parts.length > 0 ? `Every ${parts.join(", ")} and ${last}` : `Every ${last}`;
}

const dayTimeInWords = ({ days, time }: DayTime): string => `${daysInWords(days)} at ${formatTimeOfDay(time)}`;

function intervalInWords(minutes: number): string {
  if (minutes === 1) return "Every minute";
  if (minutes === 60) return "Every hour";
  return minutes % 60 === 0 ? `Every ${minutes / 60} hours` : `Every ${minutes} minutes`;
}

/** When a schedule runs, as its trigger's health tells it. */
export interface Schedule {
  cron: string | null;
  interval_minutes: number | null;
  timezone: string;
}

/** "Every day at 9:00 AM, Asia/Dubai", "Every 15 minutes", or the cron itself where only it says it. */
export function scheduleInWords({ cron, interval_minutes, timezone }: Schedule): string {
  if (cron === null) return intervalInWords(interval_minutes ?? 0);
  const dayTime = dayTimeOf(cron);
  return dayTime ? `${dayTimeInWords(dayTime)}, ${timezone}` : `On the cron schedule ${cron}, ${timezone}`;
}

/** The same for a schedule step's card, which has no room for a zone or a cron. */
export function scheduleOnCard({ cron, interval_minutes }: Record<string, unknown>): string {
  if (typeof cron !== "string") return intervalInWords(Number(interval_minutes ?? 15));
  const dayTime = dayTimeOf(cron);
  return dayTime ? dayTimeInWords(dayTime) : "On a cron schedule";
}

/** Whether the clocks of `timezone` change within a year from now. */
export function clocksChange(timezone: string): boolean {
  try {
    const clock = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "longOffset" });
    const offsetAt = (at: number) => clock.formatToParts(at).find(({ type }) => type === "timeZoneName")?.value;
    return new Set(Array.from({ length: 12 }, (_, i) => offsetAt(Date.now() + i * 30 * 86_400_000))).size > 1;
  } catch {
    return false; // a zone this browser doesn't know
  }
}

/** "Next run Dec 28, 9:00 AM", which names whose time that is where the schedule's zone reads another. */
export function nextRunInWords(at: string, { cron, timezone }: Schedule): string {
  if (Date.parse(at) <= Date.now()) return "Next run within a minute";
  const here = formatDateTime(at);
  return `Next run ${here}${cron !== null && formatDateTime(at, timezone) !== here ? ", your time" : ""}`;
}
