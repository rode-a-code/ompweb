import type { JobSchedule } from "./types";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const formatters = new Map<string, Intl.DateTimeFormat>();

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

function wallClock(timeZone: string, at: number): WallClock {
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of formatterFor(timeZone).formatToParts(new Date(at))) {
    switch (part.type) {
      case "year": year = Number(part.value); break;
      case "month": month = Number(part.value); break;
      case "day": day = Number(part.value); break;
      case "hour": hour = Number(part.value); break;
      case "minute": minute = Number(part.value); break;
      case "second": second = Number(part.value); break;
    }
  }
  return { year, month, day, hour, minute, second };
}

function wallAsUtcMs(parts: WallClock): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

function offsetMinutesAt(timeZone: string, at: number): number {
  const wholeSeconds = Math.floor(at / 1000) * 1000;
  return (wallAsUtcMs(wallClock(timeZone, wholeSeconds)) - wholeSeconds) / MINUTE_MS;
}

/** The first instant a local wall time exists, or the first moment after a spring gap. */
function wallTimeInstant(timeZone: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const wallMs = Date.UTC(year, month - 1, day, hour, minute);
  const offsets = new Set<number>();
  for (const delta of [-DAY_MS, 0, DAY_MS]) offsets.add(offsetMinutesAt(timeZone, wallMs + delta));
  let first: number | null = null;
  for (const offset of offsets) {
    const candidate = wallMs - offset * MINUTE_MS;
    if (wallAsUtcMs(wallClock(timeZone, candidate)) === wallMs && (first === null || candidate < first)) first = candidate;
  }
  if (first !== null) return first;
  // No exact match: a spring gap. Its transition instant is the first moment after the gap.
  const sorted = [...offsets].sort((a, b) => a - b);
  const before = sorted[0];
  const after = sorted[sorted.length - 1];
  let lo = wallMs - after * MINUTE_MS;
  let hi = wallMs - before * MINUTE_MS;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsetMinutesAt(timeZone, mid) === before) lo = mid;
    else hi = mid;
  }
  return hi;
}

function nextDaysRun(timeZone: string, days: number[], time: string, after: number): number | null {
  const [hourText, minuteText] = time.split(":");
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const local = wallClock(timeZone, after);
  const start = Date.UTC(local.year, local.month - 1, local.day);
  for (let offset = 0; offset <= 7; offset++) {
    const date = new Date(start + offset * DAY_MS);
    if (!days.includes(date.getUTCDay())) continue;
    const runAt = wallTimeInstant(timeZone, date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour, minute);
    if (runAt > after) return runAt;
  }
  return null;
}

export function nextRunAt(schedule: JobSchedule, timeZone: string, after: number, anchor: number): number | null {
  if (schedule.kind === "days") return nextDaysRun(timeZone, schedule.days, schedule.time, after);
  if (schedule.kind === "every") {
    const step = schedule.minutes * MINUTE_MS;
    const n = Math.max(0, Math.floor((after - anchor) / step) + 1);
    return anchor + n * step;
  }
  return schedule.at > after ? schedule.at : null;
}

export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(value)) return false;
  try {
    formatterFor(value);
    return true;
  } catch {
    return false;
  }
}
