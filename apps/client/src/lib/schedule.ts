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

function cronInWords(cron: string): string {
  const dayTime = dayTimeOf(cron);
  return dayTime ? dayTimeInWords(dayTime) : `On the cron schedule ${cron}`;
}

/** "Every day at 9:00 AM, Asia/Dubai", "Every 15 minutes", or the cron itself where only it says it. */
export function scheduleInWords({ cron, interval_minutes, timezone }: Schedule): string {
  return cron === null ? intervalInWords(interval_minutes ?? 0) : `${cronInWords(cron)}, ${timezone}`;
}

/** The same for one side of a comparison, from the fields that differ; null where it sets no schedule, undefined where words can't say it. */
export function scheduleChangeInWords(cron: unknown, interval: unknown, timezone: unknown): string | null | undefined {
  if (cron == null && interval == null) return null;
  if (cron == null) return typeof interval === "number" ? intervalInWords(interval) : undefined;
  if (typeof cron !== "string" || interval != null) return undefined;
  return timezone ? `${cronInWords(cron)}, ${String(timezone)}` : cronInWords(cron);
}

/** The schedule a schedule step's own parameters set; without a timezone, a cron runs in UTC. */
export function scheduleOf({ cron, interval_minutes, timezone }: Record<string, unknown>): Schedule {
  return {
    cron: typeof cron === "string" ? cron : null,
    interval_minutes: Number(interval_minutes ?? 15),
    timezone: typeof timezone === "string" && timezone ? timezone : "UTC",
  };
}

const shortDay = (day: number): string => dayName(day).slice(0, 3);

function daysOnCard(days: number[] | null): string {
  if (!days || days.length === WEEK.length) return "Every day";
  if (days.length === 1) return `${dayName(days[0])}s`;
  if (days.join() === "1,2,3,4,5") return "Weekdays";
  const named = inRows(days, WEEK, shortDay, (first, last) => `${shortDay(first)} to ${shortDay(last)}`).join(", ");
  return named.length <= "Mon to Wed, Fri".length ? named : `${days.length} days a week`;
}

/** The same for a schedule step's card, where little fits: only the city of a zone with other clocks than here, last, may be cut off. */
export function scheduleOnCard({ cron, interval_minutes, timezone }: Schedule): string {
  if (cron === null) return intervalInWords(interval_minutes ?? 0);
  const dayTime = dayTimeOf(cron);
  if (!dayTime) return "On a cron schedule";
  const [days, time] = [daysOnCard(dayTime.days), formatTimeOfDay(dayTime.time)];
  return clocksAsHere(timezone) ? `${days} at ${time}` : `${days} ${time} ${cityOf(timezone)}`;
}

const cityOf = (timezone: string): string => timezone.slice(timezone.lastIndexOf("/") + 1).replaceAll("_", " ");

/** How far the clocks of `timezone` are from UTC in each month from now on; none for a zone this browser doesn't know. */
function offsetsOf(timezone: string | undefined): Array<string | undefined> {
  try {
    const clock = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "longOffset" });
    const offsetAt = (at: number) => clock.formatToParts(at).find(({ type }) => type === "timeZoneName")?.value;
    return Array.from({ length: 12 }, (_, i) => offsetAt(Date.now() + i * 30 * 86_400_000));
  } catch {
    return [];
  }
}

const clocksAsHere = (timezone: string): boolean => offsetsOf(timezone).join() === offsetsOf(undefined).join();

/** Whether the clocks of `timezone` change within a year from now. */
export const clocksChange = (timezone: string): boolean => new Set(offsetsOf(timezone)).size > 1;

/** "Next run Dec 28, 9:00 AM", which names whose time that is where the schedule's zone reads another. */
export function nextRunInWords(at: string, { cron, timezone }: Schedule): string {
  if (Date.parse(at) <= Date.now()) return "Next run within a minute";
  const here = formatDateTime(at);
  return `Next run ${here}${cron !== null && formatDateTime(at, timezone) !== here ? ", your time" : ""}`;
}
