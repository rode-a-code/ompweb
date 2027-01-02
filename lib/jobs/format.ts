// Pure texts of the Scheduled page: no React, no fetch. Every function takes the translator and the clock it
// words things against; wall times of a schedule are the job's zone, runs and next runs the browser's.
import { formatCost, formatDuration } from "../subagent-format";
import { nextRunAt } from "./schedule";
import type { Job, JobRun, JobSchedule } from "./types";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** An "every" job due within this long is worded as a wait, not as a time. */
const SOON_MS = 12 * HOUR_MS;

export interface Translator {
  t: (key: string, vars?: Record<string, string | number>) => string;
  tn: (key: string, count: number, vars?: Record<string, string | number>) => string;
}

export interface JobFormatters {
  /** "5 Jan" in `timeZone`. */
  date(at: number, timeZone: string): string;
  /** 0 = Sunday. */
  weekday(day: number, width: "long" | "short"): string;
}

export interface JobClock {
  now: number;
  /** The browser's zone. */
  zone: string;
  fmt: JobFormatters;
}

export function jobFormatters(locale: string): JobFormatters {
  // English is written day first here ("5 Jan"), as the design does.
  const intlLocale = locale === "en" ? "en-GB" : locale;
  const dates = new Map<string, Intl.DateTimeFormat>();
  const weekdays = {
    long: new Intl.DateTimeFormat(intlLocale, { weekday: "long", timeZone: "UTC" }),
    short: new Intl.DateTimeFormat(intlLocale, { weekday: "short", timeZone: "UTC" }),
  };
  return {
    date(at, timeZone) {
      let format = dates.get(timeZone);
      if (!format) {
        format = new Intl.DateTimeFormat(intlLocale, { day: "numeric", month: "short", timeZone });
        dates.set(timeZone, format);
      }
      return format.format(at);
    },
    // 1 January 2023 was a Sunday.
    weekday: (day, width) => weekdays[width].format(Date.UTC(2023, 0, 1 + day)),
  };
}

const zonedFormats = new Map<string, Intl.DateTimeFormat>();

/** The wall clock of `at` in `timeZone`, as a date and a time input spell it. */
export function zonedDateTime(at: number, timeZone: string): { date: string; time: string } {
  let format = zonedFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA-u-ca-gregory-nu-latn", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });
    zonedFormats.set(timeZone, format);
  }
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const part of format.formatToParts(at)) parts[part.type] = part.value;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** The instant the wall clock of `timeZone` reads `date` `time`; null while either is not filled in. */
export function zonedInstant(date: string, time: string, timeZone: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match || !/^\d{2}:\d{2}$/.test(time)) return null;
  const midnightUtc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  // The first such weekday after a moment surely before that local day is that day (DST included).
  const day = new Date(midnightUtc).getUTCDay();
  return nextRunAt({ kind: "days", days: [day], time }, timeZone, midnightUtc - 36 * HOUR_MS, 0);
}

/** Calendar days from `now`'s day to `at`'s, in `timeZone`. */
function dayOffset(at: number, now: number, timeZone: string): number {
  return Math.round((Date.parse(zonedDateTime(at, timeZone).date) - Date.parse(zonedDateTime(now, timeZone).date)) / DAY_MS);
}

/** "today 18:00", "tomorrow 08:00", "Sun 20:00", "5 Jan 18:00". */
export function upcomingText({ t }: Translator, at: number, { now, zone, fmt }: JobClock): string {
  const { time } = zonedDateTime(at, zone);
  const days = dayOffset(at, now, zone);
  if (days === 0) return t("scheduled.today", { time });
  if (days === 1) return t("scheduled.tomorrow", { time });
  const day = days > 1 && days < 7 ? fmt.weekday(new Date(Date.parse(zonedDateTime(at, zone).date)).getUTCDay(), "short") : fmt.date(at, zone);
  return t("scheduled.dayTime", { day, time });
}

/** "Today 08:00", "Yesterday 08:00", "25 Dec 09:12". */
export function pastText({ t }: Translator, at: number, { now, zone, fmt }: JobClock): string {
  const { time } = zonedDateTime(at, zone);
  const days = dayOffset(at, now, zone);
  if (days === 0) return t("scheduled.pastToday", { time });
  if (days === -1) return t("scheduled.pastYesterday", { time });
  return t("scheduled.dayTime", { day: fmt.date(at, zone), time });
}

/** "Every day at 08:00", "Weekdays at 08:00", "Once, 5 Jan 18:00". A job's zone is named only when it is not the browser's. */
export function scheduleText(translator: Translator, schedule: JobSchedule, timeZone: string, { zone, fmt }: Pick<JobClock, "zone" | "fmt">): string {
  const { t, tn } = translator;
  if (schedule.kind === "every") {
    return schedule.minutes % 60 === 0
      ? tn("scheduled.everyHours", schedule.minutes / 60)
      : t("scheduled.everyMinutes", { count: schedule.minutes });
  }
  let text: string;
  if (schedule.kind === "once") {
    text = t("scheduled.once", { when: t("scheduled.dayTime", { day: fmt.date(schedule.at, timeZone), time: zonedDateTime(schedule.at, timeZone).time }) });
  } else {
    const days = [...schedule.days].sort((a, b) => a - b);
    const time = schedule.time;
    if (days.length === 7) text = t("scheduled.everyDay", { time });
    else if (days.join() === "1,2,3,4,5") text = t("scheduled.weekdays", { time });
    else if (days.length === 1) text = t("scheduled.weekly", { day: fmt.weekday(days[0], "long"), time });
    else text = t("scheduled.someDays", { days: days.map((day) => fmt.weekday(day, "short")).join(t("scheduled.listSeparator")), time });
  }
  return timeZone === zone ? text : t("scheduled.withZone", { text, zone: timeZone });
}

export function whereText({ t }: Translator, where: Job["where"]): string {
  return t(where === "new" ? "scheduled.whereNew" : "scheduled.whereSame");
}

export function tellsText({ t }: Translator, tells: Job["tells"]): string {
  return t(`scheduled.tells.${tells}`);
}

/** "15 min or $1.00". */
export function stopsAfterText({ t }: Translator, { maxMinutes, maxCost }: Pick<Job, "maxMinutes" | "maxCost">): string {
  const minutes = maxMinutes === null ? null : t("scheduled.minutesShort", { count: maxMinutes });
  const cost = maxCost === null ? null : `$${maxCost.toFixed(2)}`;
  if (minutes && cost) return t("scheduled.either", { first: minutes, second: cost });
  return minutes ?? cost ?? t("scheduled.noLimit");
}

/** The second line of a job's row. */
export function rowMeta(translator: Translator, job: Job, clock: Pick<JobClock, "zone" | "fmt">): string {
  const place = job.tells === "changed" ? translator.t("scheduled.onlyChanged") : whereText(translator, job.where);
  return `${scheduleText(translator, job.schedule, job.timeZone, clock)} · ${place}`;
}

/** What a run in progress waits for: the user's answer once it runs, its busy session before. */
function waitKey(run: JobRun): "scheduled.waiting" | "scheduled.busy" | null {
  if (!run.waiting) return null;
  if (run.state === "running") return "scheduled.waiting";
  return run.state === "starting" ? "scheduled.busy" : null;
}

/** The top right of a job's row: what happens next. */
export function nextText(translator: Translator, job: Job, activeRun: JobRun | null, hostMissing: boolean, clock: JobClock): string {
  const { t } = translator;
  if (activeRun) return t(waitKey(activeRun) ?? "scheduled.runningNow");
  if (hostMissing) return t("scheduled.hostGone");
  if (job.paused) return t("scheduled.paused");
  if (job.nextAt === null) return t("scheduled.done");
  const wait = job.nextAt - clock.now;
  if (wait <= 0) return t("scheduled.dueNow");
  if (job.schedule.kind === "every" && wait < SOON_MS) {
    const minutes = Math.ceil(wait / MINUTE_MS);
    const duration = minutes < 60 ? t("scheduled.minutesShort", { count: minutes }) : t("scheduled.hoursShort", { count: Math.round(minutes / 60) });
    return t("scheduled.nextIn", { duration });
  }
  return t("scheduled.next", { when: upcomingText(translator, job.nextAt, clock) });
}

/** The bottom right of a job's row: how its newest ended run went. */
export function lastRunText({ t }: Translator, run: JobRun | null): { text: string; failed: boolean } {
  if (!run) return { text: t("scheduled.notRun"), failed: false };
  if (run.stopped) return { text: t("scheduled.lastStopped"), failed: false };
  if (run.state === "failed") return { text: t("scheduled.lastFailed"), failed: true };
  if (run.state === "skipped") return { text: t("scheduled.lastSkipped"), failed: false };
  return { text: t(run.unchanged ? "scheduled.lastUnchanged" : "scheduled.lastWorked"), failed: false };
}

/** The headline of a past run: what it said, else its state. */
export function runTitle({ t }: Translator, run: JobRun): string {
  return run.result || t(waitKey(run) ?? `scheduled.runTitle.${run.state}`);
}

/** "Today 08:00 · worked · 48s · $0.09". */
export function runMeta(translator: Translator, run: JobRun, clock: JobClock): string {
  const { t } = translator;
  const note = run.state === "worked" && run.late ? "late" : run.state === "worked" && run.unchanged ? "unchanged" : run.state;
  const state = t(`scheduled.run.${note}`);
  return [
    pastText(translator, run.startedAt, clock),
    // The title above says it already: a run with no result is titled by its state.
    !run.stopped && run.result && run.result.toLowerCase() !== state.toLowerCase() ? state : null,
    run.endedAt === null || run.state === "skipped" ? null : formatDuration(run.endedAt - run.startedAt),
    run.cost === null ? null : formatCost(run.cost),
    run.manual ? t("scheduled.run.manual") : null,
  ].filter(Boolean).join(" · ");
}

export interface SortableRow {
  name: string;
  running: boolean;
  /** Paused by the user, or done: listed last, dimmed. */
  idle: boolean;
  nextAt: number | null;
}

/** Running first, then by next run; paused and done last. */
export function compareRows(a: SortableRow, b: SortableRow): number {
  const rank = (row: SortableRow) => (row.running ? 0 : row.idle ? 2 : 1);
  return rank(a) - rank(b)
    || (a.nextAt ?? Number.MAX_SAFE_INTEGER) - (b.nextAt ?? Number.MAX_SAFE_INTEGER)
    || a.name.localeCompare(b.name);
}
