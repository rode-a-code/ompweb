// What the one row above the composer and the body it opens say about a session's tasks and subagents. Pure: the
// components (components/WorkPanel.tsx) and their tests share it.

import type { TodoItem, TodoPhase } from "./pi-types";
import { isRunningSubagent, type SubagentInfo } from "./subagent-types";
import type { SessionWakeup } from "./types";

export interface WorkSummary {
  /** Every task of every phase, in order. */
  tasks: TodoItem[];
  /** Completed tasks. */
  done: number;
  /** Completed and abandoned tasks: the ones nobody works on again. */
  settled: number;
  total: number;
  /** The first task in progress, or null. */
  current: TodoItem | null;
  /** Where the plan is: one past the settled tasks, never past the end (0 without tasks). */
  position: number;
  /** Entries still working; a `saved` one included, as the server has not said otherwise. */
  running: SubagentInfo[];
  /** Every entry that is not running, whatever its status says. */
  finished: SubagentInfo[];
  /** The finished entries that failed. */
  failed: SubagentInfo[];
  /** Something is under way: a subagent, or the run on a task. */
  working: boolean;
}

export function workSummary(todoPhases: TodoPhase[], subagents: SubagentInfo[], runActive: boolean): WorkSummary {
  const tasks = todoPhases.flatMap((phase) => phase.tasks);
  const current = tasks.find((task) => task.status === "in_progress") ?? null;
  const settled = tasks.filter((task) => task.status === "completed" || task.status === "abandoned").length;
  const running = subagents.filter(isRunningSubagent);
  const finished = subagents.filter((subagent) => !isRunningSubagent(subagent));
  return {
    tasks,
    done: tasks.filter((task) => task.status === "completed").length,
    settled,
    total: tasks.length,
    current,
    position: Math.min(settled + 1, tasks.length),
    running,
    finished,
    failed: finished.filter((subagent) => subagent.status === "failed"),
    working: running.length > 0 || (runActive && current !== null),
  };
}

/** Whether there is anything for the row, the sheet and the Activity tab to show: a task (a phase without tasks does not count), a subagent or a pending wake-up. */
export function hasWork(todoPhases: TodoPhase[], subagents: SubagentInfo[], wakeups: SessionWakeup[] = []): boolean {
  return wakeups.length > 0 || subagents.length > 0 || todoPhases.some((phase) => phase.tasks.length > 0);
}

/** Widths (CSS px) of the working pill's parts, measured by the row's layout effect. */
export interface WorkPillFit {
  /** The pill's content box: the row's width less the overlaid controls' room, padding and border. */
  available: number;
  /** Everything that never yields: spinner, labels, elapsed time, the wake-up " · " and its icon. */
  fixed: number;
  /** The task text's natural width; 0 when the pill counts workers instead. */
  text: number;
  /** The wake-up time's width; 0 without a pending wake-up. */
  time: number;
}

/** Whether the working pill shows its wake-up time: the whole pill must fit without cutting anything (the task text included); otherwise the time goes and only the icon stays. It reads the content width with the time always counted, never whether the time is currently on screen, so the decision cannot oscillate. */
export function pillShowsWakeTime({ available, fixed, text, time }: WorkPillFit): boolean {
  return available > 0 && fixed + text + time <= available;
}

export interface WakeupSummary {
  /** Pending wake-ups, soonest first. */
  wakeups: SessionWakeup[];
  next: SessionWakeup | null;
  /** Pending wake-ups beyond the next one. */
  more: number;
}

export function wakeupSummary(wakeups: SessionWakeup[] | undefined): WakeupSummary {
  const sorted = [...(wakeups ?? [])].sort((left, right) => left.dueAt - right.dueAt || left.createdAt - right.createdAt || left.id.localeCompare(right.id));
  return { wakeups: sorted, next: sorted[0] ?? null, more: Math.max(0, sorted.length - 1) };
}

function dayNumber(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

/** The clock as the message times show it: `11:50 PM` in English, `23:50` in Czech. */
export function formatWakeupClock(atMs: number, locale?: string): string {
  return new Intl.DateTimeFormat(locale || undefined, { hour: "2-digit", minute: "2-digit" }).format(new Date(atMs));
}

/** `11:50 PM`, `tomorrow 07:00 AM`, `Fri 07:00 AM` or `Jan 3 07:00 AM`, from local calendar days; a day before `now` reads as its date. */
export function formatWakeupWhen(dueAt: number, now: number, locale: string | undefined, tomorrow: string): string {
  const due = new Date(dueAt);
  const time = formatWakeupClock(dueAt, locale);
  const days = dayNumber(due) - dayNumber(new Date(now));
  if (days === 0) return time;
  if (days === 1) return `${tomorrow} ${time}`;
  if (days > 1 && days < 7) {
    const weekday = new Intl.DateTimeFormat(locale || undefined, { weekday: "short" }).format(due);
    return `${weekday} ${time}`;
  }
  const date = new Intl.DateTimeFormat(locale || undefined, { day: "numeric", month: "short" }).format(due);
  return `${date} ${time}`;
}

/** Whether a wake-up is due on `now`'s calendar day, so its label needs the clock alone. */
export function isWakeupToday(dueAt: number, now: number): boolean {
  return dayNumber(new Date(dueAt)) === dayNumber(new Date(now));
}

export interface WakeupCountdown {
  days: number;
  hours: number;
  minutes: number;
  due: boolean;
}

/** Whole minutes until `dueAt`; `due` once it has passed. */
export function wakeupCountdown(dueAt: number, now: number): WakeupCountdown {
  const ms = dueAt - now;
  if (ms <= 0) return { days: 0, hours: 0, minutes: 0, due: true };
  const total = Math.floor(ms / 60_000);
  return { days: Math.floor(total / 1_440), hours: Math.floor((total % 1_440) / 60), minutes: total % 60, due: false };
}

/** One action's answer versus the pending list at that moment: ids the answer dropped stay hidden until the list catches up. */
export interface WakeupOverride {
  key: string;
  wakeups: SessionWakeup[];
  retired: string[];
}

export function mergeWakeupAnswer(previous: WakeupOverride | null, key: string, shown: SessionWakeup[], next: SessionWakeup[]): WakeupOverride {
  const kept = new Set(next.map((wakeup) => wakeup.id));
  const retired = new Set(previous?.key === key ? previous.retired : []);
  for (const wakeup of shown) if (!kept.has(wakeup.id)) retired.add(wakeup.id);
  for (const id of kept) retired.delete(id);
  return { key, wakeups: next, retired: [...retired] };
}

/** What the chat shows now: the action answer while a stale list still names a retired id; `settled` once the list caught up. */
export function viewWakeups(listed: SessionWakeup[] | null, override: WakeupOverride | null, key: string | null): { wakeups: SessionWakeup[]; settled: boolean } {
  if (!override) return { wakeups: listed ?? [], settled: false };
  if (!key || override.key !== key) return { wakeups: listed ?? [], settled: true };
  if (listed === null) return { wakeups: override.wakeups, settled: false };
  if (override.retired.some((id) => listed.some((wakeup) => wakeup.id === id))) return { wakeups: override.wakeups, settled: false };
  return { wakeups: listed, settled: true };
}
