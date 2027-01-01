"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { AlarmClock, Check, ChevronRight, ChevronsDown, ExternalLink, ListChecks, MessageSquare, Send, Square, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { HostOfflineError, TransportLostError, sendAgentCommand } from "@/lib/agent-client";
import type { SubagentActivityEvent, SubagentInfo } from "@/lib/subagent-types";
import { countNestedSubagents, formatCost, formatTokens, shortModel } from "@/lib/subagent-format";
import type { TodoItem, TodoPhase } from "@/lib/pi-types";
import type { SessionWakeup } from "@/lib/types";
import { formatWakeupWhen, hasWork, isWakeupToday, pillShowsWakeTime, wakeupCountdown, wakeupSummary, type WorkSummary } from "@/lib/work-summary";
import { getMenuBoundary } from "@/lib/menu-boundary";
import { formatTurnDuration } from "@/lib/turn-stats";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useSoftKeyboardOpen } from "@/hooks/useSoftKeyboardOpen";
import { GoalIconButton } from "./ChatInput-banners";
import { SubagentStatusIcon } from "./SubagentStatusIcon";
import { CARD_HEADER_HEIGHT, TodoRows } from "./TodoList";

// Overlaid row controls (minimize / show goal): the row reserves their room through --card-header-room.
const CONTROL_WIDTH = 36;
const CONTROL_WIDTH_MOBILE = 40;
// How long a first tap on Stop stays armed as "Stop?", and how long a sent message says so.
const STOP_ARM_MS = 3_000;
const SENT_MS = 2_000;
// The opened panel's countdown; the row itself only wakes at its due time (or midnight for the day label).
const WAKEUP_COUNTDOWN_MS = 30_000;
// Past this many tasks the segment bar becomes one continuous bar.
const SEGMENT_TASKS_MAX = 24;
// The in-chat work popover the row opens: id shared by its aria-controls.
export const WORK_POPOVER_ID = "work-popover";
const POPOVER_GAP = 6;
const POPOVER_EDGE = 8;
const POPOVER_DESKTOP_MAX = 560;

/** Whether the composer's work row is on screen: gone without a task, a subagent or a wake-up, and on a phone while the soft
 * keyboard is up (the transcript keeps the room). Under an open popover it stays: the popover's own message box raises the
 * keyboard, and closing the popover gives focus back to the row. The status host row and the lone chevron in ChatWindow follow it. */
export function useWorkRowVisible(todoPhases: TodoPhase[], subagents: SubagentInfo[], panelOpen = false, wakeups: SessionWakeup[] = []): { visible: boolean; isMobile: boolean } {
  const isMobile = useIsMobile();
  const { open: keyboardOpen } = useSoftKeyboardOpen();
  return { visible: hasWork(todoPhases, subagents, wakeups) && !(isMobile && keyboardOpen && !panelOpen), isMobile };
}

/** `Wakes up at 11:50 PM` today, else `Wakes up tomorrow 07:00 AM`. */
function wakesUpLabel(dueAt: number, now: number, { t, locale }: Pick<ReturnType<typeof useI18n>, "t" | "locale">): string {
  return t(isWakeupToday(dueAt, now) ? "work.wakeupAt" : "work.wakeupOn", { time: formatWakeupWhen(dueAt, now, locale, t("work.wakeupTomorrow")) });
}

/** `now`, moved at the next wake-up due time or local midnight (so `tomorrow` and weekdays turn over), never on a timer. */
function useWakeupNow(wakeups: SessionWakeup[], paused: boolean, tickMs?: number): number {
  const [now, setNow] = useState(() => Date.now());
  const wakeupsRef = useRef(wakeups);
  wakeupsRef.current = wakeups;
  const dueKey = wakeups.map((wakeup) => wakeup.dueAt).join(",");
  useEffect(() => {
    if (paused || wakeupsRef.current.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleBoundary = () => {
      const current = Date.now();
      setNow((previous) => (previous === current ? previous : current));
      const midnight = new Date(current);
      midnight.setHours(24, 0, 0, 0);
      const next = Math.min(midnight.getTime(), ...wakeupsRef.current.map((wakeup) => (wakeup.dueAt > current ? wakeup.dueAt : Infinity)));
      timer = setTimeout(scheduleBoundary, Math.max(50, next - current + 50));
    };
    const current = Date.now();
    setNow((previous) => (previous === current ? previous : current));
    const midnight = new Date(current);
    midnight.setHours(24, 0, 0, 0);
    const next = Math.min(midnight.getTime(), ...wakeupsRef.current.map((wakeup) => (wakeup.dueAt > current ? wakeup.dueAt : Infinity)));
    timer = setTimeout(scheduleBoundary, Math.max(50, next - current + 50));
    const interval = tickMs ? setInterval(() => setNow(Date.now()), tickMs) : undefined;
    return () => {
      clearTimeout(timer);
      clearInterval(interval);
    };
  }, [dueKey, paused, tickMs]);
  return now;
}

export interface WorkRowProps {
  summary: WorkSummary;
  /** Pending wake-ups, soonest first. */
  wakeups?: SessionWakeup[];
  /** Agent tools are off, so pending wake-ups are paused. */
  wakeupsPaused?: boolean;
  /** The saved copy is on screen: what it says runs may have ended, so nothing in the row moves. */
  still?: boolean;
  isMobile: boolean;
  /** The in-chat work popover is open. */
  panelOpen?: boolean;
  /** Opens or closes the in-chat work popover. */
  onTogglePanel?: () => void;
  /** Escape on the row while the popover is open: a card's message box or armed Stop takes it first, else the panel closes. */
  onRowKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
  /** The row button, for returning focus when the popover closes. */
  rowRef?: RefObject<HTMLButtonElement | null>;
  /** The run status line's clock: absent without a run status line, null while its start is unknown. */
  runStartedAt?: number | null;
  /** A live status that is not a run (compacting, a shell command): it sits in the row instead of the summary (#245). */
  liveStatus?: string | null;
  /** Hides the composer; the chevron sits at the row's right end. */
  onMinimize?: () => void;
  /** Set while the goal bar is collapsed: its icon sits left of the minimize button. */
  onShowGoal?: () => void;
}

interface PillClock {
  since: number;
  /** The elapsed time never reads below this (the run clock starts at a second; a subagent's keeps omp's duration). */
  floorMs: number;
}

/** The earliest running subagent whose start is known, from the same `durationMs` and `lastUpdate` the cards tick with. */
function subagentClock(running: SubagentInfo[]): PillClock | null {
  let earliest: PillClock | null = null;
  for (const subagent of running) {
    const durationMs = subagent.progress?.durationMs;
    if (durationMs === undefined || subagent.lastUpdate === undefined) continue;
    const since = subagent.lastUpdate - durationMs;
    if (!earliest || since < earliest.since) earliest = { since, floorMs: durationMs };
  }
  return earliest;
}

/** Ticks in its own leaf, so a second passing renders nothing else: the same interval and formatter as the run status
 * line in the transcript (ChatWindow-live-tail's ElapsedTime), with the separator kept with the time. `onDigits` fires
 * only when the count of digits changes, so the row re-decides its wake-up time fit when the clock's width does. */
function PillElapsed({ since, floorMs = 1_000, onDigits }: { since: number; floorMs?: number; onDigits?: (digits: number) => void }) {
  const [now, setNow] = useState(() => Date.now());
  // A new clock origin (another run or subagent) shows its own time at once, not the last tick's.
  useEffect(() => { setNow(Date.now()); }, [since, floorMs]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  const text = formatTurnDuration(Math.max(floorMs, now - since));
  const digits = text === null ? 0 : [...text].filter((char) => char >= "0" && char <= "9").length;
  const lastDigitsRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (lastDigitsRef.current === digits) return;
    lastDigitsRef.current = digits;
    onDigits?.(digits);
  }, [digits, onDigits]);
  return text === null ? null : <span className="work-pill-time"> · {text}</span>;
}

/** The one row above the composer, 34 px in every state: a centred pill while something is under way, else a quiet full-width
 * summary, with the composer's chevron and goal icon overlaid at its right end like the old cards' headers. A tap opens (or
 * closes) the in-chat work popover; the Activity tab stays reachable through the right panel. The pill's visible text is
 * short ("3 working · 5 of 9", "5 of 9: …"); its title and accessible name keep the full words and the wake-up sentence. */
export function WorkRow({ summary, wakeups = [], wakeupsPaused = false, still = false, isMobile, panelOpen = false, onTogglePanel, onRowKeyDown, rowRef, runStartedAt, liveStatus = null, onMinimize, onShowGoal }: WorkRowProps) {
  const { t, tn, locale } = useI18n();
  const controlWidth = isMobile ? CONTROL_WIDTH_MOBILE : CONTROL_WIDTH;
  const room = onMinimize ? controlWidth * (onShowGoal ? 2 : 1) : 0;
  const wakes = useMemo(() => wakeupSummary(wakeups), [wakeups]);
  const wakeNow = useWakeupNow(wakeups, wakeupsPaused);
  const nextWake = wakes.next;
  const wakeDue = !!nextWake && nextWake.dueAt <= wakeNow;
  const wakeMore = wakes.more > 0 ? ` ${t("work.wakeupMore", { count: wakes.more })}` : "";
  const wakeWhen = nextWake && !wakeupsPaused && !wakeDue ? formatWakeupWhen(nextWake.dueAt, wakeNow, locale, t("work.wakeupTomorrow")) : null;
  const wakeupTitle = nextWake && !wakeupsPaused && !wakeDue ? new Date(nextWake.dueAt).toLocaleString(locale) : undefined;
  // The full sentence: the title and accessible name, and the whole quiet row when only wake-ups are shown.
  const wakeSentence = nextWake
    ? wakeupsPaused ? t("work.wakeupPaused") : wakeDue ? t("work.wakingUp") : `${wakesUpLabel(nextWake.dueAt, wakeNow, { t, locale })}${wakeMore}`
    : null;
  const wakeupText = wakeSentence;
  // The pill's short wake text: the time alone (or `Waking up…`); the paused pill keeps only its icon.
  const pillWakeText = nextWake && !wakeupsPaused ? (wakeDue ? t("work.wakingUp") : wakeWhen) : null;
  // The stopped row's short wake text when tasks or subagents sit beside it.
  const stoppedWakeText = nextWake
    ? wakeupsPaused ? t("work.pausedShort") : wakeDue ? t("work.wakingUp") : `${wakeWhen}${wakeMore}`
    : null;
  const fullParts: string[] = [];
  if (summary.total > 0) fullParts.push(tn("work.tasksDone", summary.total, { done: summary.done, total: summary.total }));
  if (summary.finished.length > 0) fullParts.push(tn("work.finished", summary.finished.length));
  if (summary.failed.length > 0) fullParts.push(tn("work.failed", summary.failed.length));
  const otherText = fullParts.join(" · ");
  const shortParts: string[] = [];
  if (summary.total > 0) shortParts.push(tn("work.tasksDoneShort", summary.total, { done: summary.done, total: summary.total }));
  if (summary.finished.length > 0) shortParts.push(tn("work.finishedShort", summary.finished.length));
  if (summary.failed.length > 0) shortParts.push(tn("work.failed", summary.failed.length));
  const otherShortText = shortParts.join(" · ");
  const noteLine = !wakeupsPaused && nextWake && !wakeDue && !otherText
    ? nextWake.note.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ""
    : "";
  const summaryText = [wakeupText, noteLine].filter(Boolean).join(" · ");
  const mixedLabel = [otherText, wakeSentence].filter(Boolean).join(" · ");
  const allDone = summary.total > 0 && summary.done === summary.total;
  // No subagent, the run itself on a task: the pill names the task instead of counting workers.
  const shown = summary.current ?? summary.tasks[summary.position - 1] ?? null;
  const taskOf = summary.total > 0 ? t("work.taskOf", { position: summary.position, total: summary.total }) : null;
  const taskProgress = summary.total > 0 ? t("work.taskProgress", { position: summary.position, total: summary.total }) : null;
  const taskNowShort = summary.total > 0 ? t("work.taskNowShort", { position: summary.position, total: summary.total }) : "";
  const workingText = summary.running.length > 0 ? tn("work.working", summary.running.length) : "";
  const pillFull = summary.running.length > 0
    ? `${workingText}${taskOf ? ` · ${taskOf}` : ""}`
    : summary.total > 0 ? `${t("work.taskNow", { position: summary.position, total: summary.total })} ${shown?.content ?? ""}` : "";
  const pillLabel = [pillFull, wakeSentence].filter(Boolean).join(" · ");
  // During a run the pill shares the run status line's clock; with no run status line it falls back to the earliest
  // running subagent; a saved copy shows no time at all.
  const clock: PillClock | null = still ? null
    : runStartedAt === undefined ? subagentClock(summary.running)
    : runStartedAt === null ? null : { since: runStartedAt, floorMs: 1_000 };
  const showPill = !liveStatus && summary.working;
  const [showWakeTime, setShowWakeTime] = useState(false);
  const [elapsedDigits, setElapsedDigits] = useState(0);
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const ellipsisRef = useRef<HTMLSpanElement | null>(null);
  const wakeProbeRef = useRef<HTMLSpanElement | null>(null);
  const setPillRef = useCallback((node: HTMLButtonElement | null) => {
    pillRef.current = node;
    if (rowRef) rowRef.current = node;
  }, [rowRef]);
  // Measure in a layout effect (before paint) so no frame shows the wrong state. The hidden probe holds the wake-up time
  // whether or not it is on screen: the decision reads the full width every time and cannot oscillate with its own result.
  useLayoutEffect(() => {
    const pillEl = pillRef.current;
    const probe = wakeProbeRef.current;
    if (!pillEl || !probe || !showPill || !nextWake || wakeupsPaused) return;
    const px = (value: string) => {
      const parsed = parseFloat(value);
      return Number.isFinite(parsed) ? parsed : 0;
    };
    // Rects are painted pixels under --ui-scale's zoom; offset/client widths fall back for a layout that only exposes
    // those (and read the same unscaled CSS pixels when a rect is empty).
    const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
    const widthOf = (element: HTMLElement) => {
      const rect = element.getBoundingClientRect().width;
      return rect > 0 ? rect / scale : element.offsetWidth;
    };
    const measure = () => {
      const row = pillEl.parentElement;
      if (!row) return;
      const rowRect = row.getBoundingClientRect().width;
      const rowWidth = rowRect > 0 ? rowRect / scale : row.clientWidth;
      const style = getComputedStyle(pillEl);
      const available = rowWidth - room * 2 - px(style.paddingLeft) - px(style.paddingRight) - px(style.borderLeftWidth) - px(style.borderRightWidth);
      let fixed = 0;
      let text = 0;
      for (const child of Array.from(pillEl.children)) {
        if (!(child instanceof HTMLElement)) continue;
        if (child === ellipsisRef.current) {
          text = child.scrollWidth || widthOf(child);
          continue;
        }
        if (child === wakeProbeRef.current || child.classList.contains("work-pill-wake-time")) continue;
        const childStyle = getComputedStyle(child);
        fixed += widthOf(child) + px(childStyle.marginLeft) + px(childStyle.marginRight);
      }
      const fits = pillShowsWakeTime({ available, fixed, text, time: widthOf(probe) });
      setShowWakeTime((previous) => (previous === fits ? previous : fits));
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    const row = pillEl.parentElement;
    if (row) observer?.observe(row);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [showPill, nextWake, wakeupsPaused, wakeDue, wakeNow, wakeWhen, pillWakeText, workingText, taskOf, taskProgress, taskNowShort, shown?.content, elapsedDigits, clock?.since, clock?.floorMs, room]);
  const buttonProps = {
    type: "button" as const,
    className: "ui-focus-ring work-row-button",
    onClick: onTogglePanel,
    onKeyDown: onRowKeyDown,
    "aria-expanded": panelOpen,
    "aria-controls": WORK_POPOVER_ID,
  };
  // The divider belongs to the full-width card: beside the pill it would stand alone.
  const pill = showPill;
  const controlStyle = { position: "absolute", top: 1, width: controlWidth, height: CARD_HEADER_HEIGHT, padding: 0, border: "none", borderLeft: pill ? "none" : "1px solid var(--border)", borderRadius: 0 } as const;
  return (
    // Fixed height in every state (pill, summary, live status), so the chat never moves at a run's start or end.
    <div data-work-row className="work-row" style={{ height: CARD_HEADER_HEIGHT + 2, "--card-header-room": `${room}px` } as CSSProperties}>
      {liveStatus ? (
        <button {...buttonProps} ref={rowRef} className={`${buttonProps.className} work-quiet`} title={liveStatus}>
          <span role="status" aria-live="polite" className="work-status">
            <span aria-hidden className="live-status-dot live-pulse inline-block h-2 w-2 shrink-0 rounded-full bg-accent" />
            <span className="work-ellipsis">{liveStatus}</span>
          </span>
          <ChevronRight size={13} strokeWidth={1.8} className="work-chevron" aria-hidden />
        </button>
      ) : summary.working ? (
        <button {...buttonProps} ref={setPillRef} className={`${buttonProps.className} work-pill${still ? " is-still" : ""}`} title={pillLabel} aria-label={pillLabel}>
          <span aria-hidden className={`work-spinner${still ? " is-still" : ""}`} />
          {summary.running.length > 0 ? (
            <>
              <b>{workingText}</b>
              {taskProgress ? <span className="work-pill-task"> · {taskProgress}</span> : null}
            </>
          ) : (
            <>
              <b>{taskNowShort}</b>
              <span ref={ellipsisRef} className="work-ellipsis"> {shown?.content}</span>
            </>
          )}
          {clock ? <PillElapsed since={clock.since} floorMs={clock.floorMs} onDigits={setElapsedDigits} /> : null}
          {nextWake ? (
            <>
              <span className={`work-pill-wake-lead${wakeupsPaused ? " is-paused" : ""}`}> · <AlarmClock size={12} strokeWidth={1.8} aria-hidden /></span>
              {pillWakeText && showWakeTime ? <span className="work-pill-wake-time">{pillWakeText}</span> : null}
              {pillWakeText ? <span ref={wakeProbeRef} className="work-pill-wake-time work-pill-wake-probe" data-wake={pillWakeText} aria-hidden="true" /> : null}
            </>
          ) : null}
        </button>
      ) : (
        <button
          {...buttonProps}
          ref={rowRef}
          className={`${buttonProps.className} work-quiet${allDone ? "" : " is-unfinished"}${wakeupText && !otherText ? " is-wakeup" : ""}`}
          title={otherText ? mixedLabel : summaryText}
          aria-label={otherText ? mixedLabel : undefined}
        >
          {!otherText && wakeupText ? <AlarmClock size={14} strokeWidth={1.8} className="work-icon" aria-hidden /> : allDone ? <Check size={14} strokeWidth={1.9} className="work-icon" aria-hidden /> : <ListChecks size={14} strokeWidth={1.8} className="work-icon" aria-hidden />}
          {otherText ? (
            <span className="work-quiet-summary">
              <span className="work-ellipsis">{otherShortText}</span>
              {nextWake ? (
                <span className="work-quiet-wake">
                  <span aria-hidden="true"> · <AlarmClock size={12} strokeWidth={1.8} /></span>
                  <span data-wakeup-time={wakeupTitle ? "" : undefined} title={wakeupsPaused ? t("work.wakeupPaused") : wakeupTitle}>{stoppedWakeText}</span>
                </span>
              ) : null}
            </span>
          ) : (
            <span className="work-ellipsis">
              {wakeupText ? <span data-wakeup-time={wakeupTitle ? "" : undefined} title={wakeupTitle}>{wakeupText}</span> : null}
              {noteLine ? <>{wakeupText ? " · " : null}{noteLine}</> : null}
            </span>
          )}
          <ChevronRight size={13} strokeWidth={1.8} className="work-chevron" aria-hidden />
        </button>
      )}
      {onMinimize && onShowGoal && (
        <GoalIconButton
          onClick={onShowGoal}
          style={{ ...controlStyle, right: 1 + controlWidth }}
        />
      )}
      {onMinimize && (
        <button
          type="button"
          onClick={onMinimize}
          title={t("chatWindow.minimizeComposer")}
          aria-label={t("chatWindow.minimizeComposer")}
          className="ui-focus-ring composer-minimize flex shrink-0 cursor-pointer items-center justify-center text-text-dim hover:bg-bg-hover hover:text-text-muted"
          style={{ ...controlStyle, right: 1, borderRadius: pill ? "var(--radius-control)" : "0 calc(var(--radius-card) - 1px) calc(var(--radius-card) - 1px) 0" }}
        >
          <ChevronsDown size={14} strokeWidth={1.8} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export type WakeupAction = (id: string, action: "now" | "cancel") => Promise<string | null>;

export interface WorkPanelBodyProps {
  phases: TodoPhase[];
  summary: WorkSummary;
  /** The latest activity lines per running subagent id. */
  events: Record<string, SubagentActivityEvent[]>;
  onSelectSubagent: (subagent: SubagentInfo) => void;
  /** The session Message and Stop go to; undefined until a new chat has one. */
  sessionId: string | undefined;
  /** Message and Stop may go out: the server's transcript is on screen (`cacheState === "live"`) and the run is not an external one. */
  canCommand: boolean;
  /** The saved copy is on screen: what it says runs may have ended, so the spinners stand still. */
  still?: boolean;
  /** Pending wake-ups, soonest first. */
  wakeups?: SessionWakeup[];
  /** Agent tools are off, so pending wake-ups are paused. */
  wakeupsPaused?: boolean;
  /** Post "Wake now" or "Cancel"; resolves with a translated refusal, null on success. */
  onWakeupAction?: WakeupAction;
  /** Wake-up buttons may post (the live session, not the saved copy). */
  wakeupsEnabled?: boolean;
  /** The popover's and the Activity tab's: while a card's Stop? is armed or its message box is open, the card takes Escape first. */
  escapeRef?: RefObject<(() => boolean) | null>;
  /** The popover's: its close button sits in the header line, which stays in view while the rest scrolls. */
  onClose?: () => void;
}

/** `now`, moved on every second while `active`, and the same value otherwise (no timer). */
function useTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** `2:15`, `1:02:03`; null under a second. */
function formatElapsed(ms: number | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 1_000) return null;
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const two = (value: number) => String(value).padStart(2, "0");
  return minutes < 60 ? `${minutes}:${two(seconds % 60)}` : `${Math.floor(minutes / 60)}:${two(minutes % 60)}:${two(seconds % 60)}`;
}

const isSettled = (task: TodoItem) => task.status === "completed" || task.status === "abandoned";

/** One segment per task up to 24 (done, the one now, to do); past that one continuous bar, filled by the settled share. */
function SegmentBar({ summary }: { summary: WorkSummary }) {
  if (summary.total === 0) return null;
  if (summary.total > SEGMENT_TASKS_MAX) {
    return (
      <span className="work-seg is-single" aria-hidden="true">
        <span className="work-seg-fill" style={{ width: `${(summary.settled / summary.total) * 100}%` }} />
      </span>
    );
  }
  return (
    <span className="work-seg" aria-hidden="true">
      {summary.tasks.map((task, index) => (
        <i key={index} className={isSettled(task) ? "done" : task.status === "in_progress" ? "now" : undefined} />
      ))}
    </span>
  );
}

/** A fold's one-line toggle: closed at first, open for the mount. */
function Fold({ label, open, onToggle, children }: { label: string; open: boolean; onToggle: () => void; children?: ReactNode }) {
  return (
    <div className="work-fold">
      <button type="button" className="ui-focus-ring work-fold-head" aria-expanded={open} onClick={onToggle}>
        <ChevronRight size={13} strokeWidth={1.8} aria-hidden className={`work-fold-chevron${open ? " is-open" : ""}`} />
        {label}
      </button>
      {open ? children : null}
    </div>
  );
}

/** What a message's failure leaves: the text kept or cleared, and what is said under the input. */
function messageFailure(error: unknown, t: (key: string, vars?: Record<string, string | number>) => string): { keepText: boolean; text: string } {
  const message = error instanceof Error ? error.message : String(error);
  // The runner's own answer for a subagent that ended carries only a generic code: the same friendly text as ompweb's own.
  if ((error as { code?: unknown } | null)?.code === "subagent_not_running" || /subagent not running/i.test(message)) {
    return { keepText: false, text: t("errors.subagent_not_running") };
  }
  // The link dropped after the message went out: it may have arrived, so it is not offered again.
  if (error instanceof TransportLostError) return { keepText: false, text: t("agentSession.transportLostMaybeSent") };
  if (error instanceof HostOfflineError && error.mayHaveRun) return { keepText: false, text: t("agentSession.hostOfflineMaybeSent", { detail: message }) };
  return { keepText: true, text: message };
}

interface RunningCardProps {
  subagent: SubagentInfo;
  events: SubagentActivityEvent[] | undefined;
  now: number;
  isMobile: boolean;
  sessionId: string | undefined;
  canCommand: boolean;
  still: boolean;
  onSelectSubagent: (subagent: SubagentInfo) => void;
  escapeRef?: RefObject<(() => boolean) | null>;
}

/** A running subagent: spinner, id, `model · time · tokens · cost`, Open / Message / Stop, one line on what it does and a log box
 * of a fixed height, so the card does not grow while lines arrive. */
function RunningCard({ subagent, events, now, isMobile, sessionId, canCommand, still, onSelectSubagent, escapeRef }: RunningCardProps) {
  const { t } = useI18n();
  const progress = subagent.progress;
  const commandable = canCommand && sessionId !== undefined;
  const [armed, setArmed] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [messageOpen, setMessageOpen] = useState(false);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [messageError, setMessageError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const messageToggleRef = useRef<HTMLButtonElement>(null);
  // Escape closed the box; the box is going away, so keep focus on its toggle inside the card (and the popover).
  const restoreMessageFocusRef = useRef(false);
  const armTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sentTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => { clearTimeout(armTimer.current); clearTimeout(sentTimer.current); }, []);
  useEffect(() => {
    if (!messageOpen) return;
    const input = inputRef.current;
    input?.focus();
    // The popover scrolls; the box and its Send stay in view when the field comes up (or the keyboard shrinks the panel).
    if (input && typeof input.scrollIntoView === "function") input.scrollIntoView({ block: "nearest" });
  }, [messageOpen]);
  useEffect(() => {
    if (messageOpen || !restoreMessageFocusRef.current) return;
    restoreMessageFocusRef.current = false;
    messageToggleRef.current?.focus();
  }, [messageOpen]);

  // Escape while Stop? is armed or the message box is open only undoes that. The popover and the Activity tab's dialog ask
  // `takeEscape` first; the card's own onKeyDown handles the key when focus sits inside it, stopping it there so the abort
  // shortcut does not end the main run.
  const stateRef = useRef({ armed, messageOpen });
  stateRef.current = { armed, messageOpen };
  const takeEscape = useCallback(() => {
    const state = stateRef.current;
    if (state.armed) { clearTimeout(armTimer.current); setArmed(false); return true; }
    if (state.messageOpen) { restoreMessageFocusRef.current = true; setMessageOpen(false); return true; }
    return false;
  }, []);
  useEffect(() => {
    if (!escapeRef || (!armed && !messageOpen)) return;
    escapeRef.current = takeEscape;
    return () => { if (escapeRef.current === takeEscape) escapeRef.current = null; };
  }, [escapeRef, armed, messageOpen, takeEscape]);

  const stop = async () => {
    if (!commandable || !sessionId) return;
    if (!armed) {
      setArmed(true);
      clearTimeout(armTimer.current);
      armTimer.current = setTimeout(() => setArmed(false), STOP_ARM_MS);
      return;
    }
    clearTimeout(armTimer.current);
    setArmed(false);
    setStopping(true);
    setStopError(null);
    try {
      // `cancelled: false` only means it had already ended: nothing to say.
      await sendAgentCommand(sessionId, { type: "cancel_subagent", subagentId: subagent.id });
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error));
    } finally {
      setStopping(false);
    }
  };
  const send = async () => {
    const message = text.trim();
    if (!message || !commandable || !sessionId || sending) return;
    setSending(true);
    setMessageError(null);
    try {
      await sendAgentCommand(sessionId, { type: "steer_subagent", subagentId: subagent.id, message });
      setText("");
      setMessageOpen(false);
      setSent(true);
      clearTimeout(sentTimer.current);
      sentTimer.current = setTimeout(() => setSent(false), SENT_MS);
    } catch (error) {
      const failure = messageFailure(error, t);
      if (!failure.keepText) setText("");
      setMessageError(failure.text);
    } finally {
      setSending(false);
    }
  };
  const openLabel = t("work.open", { name: subagent.id });
  const messageLabel = t("work.message", { name: subagent.id });

  // Ticks from the last progress omp sent; an entry of the saved copy (it keeps no `lastUpdate`) shows the plain duration.
  const elapsed = progress?.durationMs === undefined ? undefined
    : !subagent.lastUpdate ? progress.durationMs
    : progress.durationMs + Math.max(0, now - subagent.lastUpdate);
  // The time first: on a phone the buttons leave room for little more.
  const meta = [formatElapsed(elapsed), shortModel(progress?.resolvedModel), formatTokens(progress?.tokens), formatCost(progress?.cost)].filter(Boolean).join(" · ");
  const nested = countNestedSubagents(progress);
  // What it is on: a retry first, then its own words for the step, else what it was asked (`task` carries omp's preamble).
  const attempt = progress?.retryState?.attempt ?? progress?.retryFailure?.attempt ?? 0;
  const maxAttempts = progress?.retryState?.maxAttempts ?? 0;
  const doing = progress?.retryState || progress?.retryFailure
    ? maxAttempts > 0 ? t("chatWindow.subagentRetrying", { attempt, max: maxAttempts }) : t("chatWindow.subagentRetryAttempt", { attempt })
    : progress?.lastIntent ?? subagent.assignment ?? subagent.description ?? subagent.task ?? null;
  // Its last tool calls with what they were given, the one running now last (omp lists the finished ones newest first);
  // the text it wrote until it has called a tool.
  const calls = [...progress?.recentTools ?? []].reverse().map((tool) => `${tool.tool} ${tool.args}`);
  if (progress?.currentTool) calls.push(`${progress.currentTool} ${progress.currentToolArgs ?? ""}`);
  const lines = (calls.length > 0 ? calls : (events ?? []).map((event) => event.label))
    .slice(-(isMobile ? 2 : 3))
    .map((line) => line.replace(/\s+/g, " ").trim());
  const actionSize = isMobile ? 40 : 26;
  const actionStyle = { width: actionSize, height: actionSize } as const;
  const onCardKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || !takeEscape()) return;
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <article className="work-card" data-subagent-id={subagent.id} onKeyDown={onCardKey}>
      <header className="work-card-head">
        <span aria-hidden className={`work-spinner${still ? " is-still" : ""}`} />
        <b className="work-card-id">{subagent.id}</b>
        <span className="work-card-meta" title={meta}>{meta}</span>
        {nested > 0 ? <span className="work-card-nested" title={t("chatWindow.subagentNestedCount", { count: nested })}>+{nested}</span> : null}
        <span className="work-card-actions">
          <button type="button" className="ui-focus-ring work-card-action" style={actionStyle} onClick={() => onSelectSubagent(subagent)} title={openLabel} aria-label={openLabel}>
            <ExternalLink size={13} strokeWidth={1.8} aria-hidden />
          </button>
          {commandable ? (
            <>
              <button ref={messageToggleRef} type="button" className={`ui-focus-ring work-card-action${messageOpen ? " is-on" : ""}`} style={actionStyle} onClick={() => { setMessageOpen((value) => !value); setMessageError(null); }} title={messageLabel} aria-label={messageLabel} aria-expanded={messageOpen}>
                <MessageSquare size={13} strokeWidth={1.8} aria-hidden />
              </button>
              <button type="button" className={`ui-focus-ring work-card-action work-card-stop${armed ? " is-armed" : ""}`} style={armed ? { height: actionSize } : actionStyle} onClick={() => { void stop(); }} disabled={stopping} title={armed ? t("work.stopConfirm") : t("work.stop", { name: subagent.id })} aria-label={armed ? t("work.stopConfirm") : t("work.stop", { name: subagent.id })}>
                {armed ? t("work.stopConfirm") : <Square size={11} strokeWidth={0} fill="currentColor" aria-hidden />}
              </button>
            </>
          ) : null}
        </span>
      </header>
      {doing ? <div className="work-card-does">{doing}</div> : null}
      <pre className="work-card-log">{lines.join("\n")}</pre>
      {messageOpen ? (
        <form className="work-message" onSubmit={(event) => { event.preventDefault(); void send(); }}>
          <input
            ref={inputRef}
            className="work-message-input"
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={messageLabel}
            aria-label={messageLabel}
            autoComplete="off"
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              // Enter sends, except the Enter that confirms an IME composition; the form's own submit never does.
              event.preventDefault();
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.stopPropagation();
              void send();
            }}
          />
          <button type="submit" className="ui-focus-ring work-message-send" aria-label={t("work.send")} title={t("work.send")} disabled={sending || text.trim() === ""}>
            <Send size={13} strokeWidth={1.9} aria-hidden />
          </button>
        </form>
      ) : null}
      {sent ? <span className="work-sent" role="status">{t("work.sent")}</span> : null}
      {messageError ? <div className="work-card-error" role="alert">{messageError}</div> : null}
      {stopError ? <div className="work-card-error" role="alert">{stopError}</div> : null}
    </article>
  );
}

/** The finished subagents, failed ones first and marked: a tap opens the transcript. */
function FinishedRows({ finished, isMobile, onSelectSubagent }: { finished: SubagentInfo[]; isMobile: boolean; onSelectSubagent: (subagent: SubagentInfo) => void }) {
  const { t } = useI18n();
  return (
    <ul className="work-finished">
      {finished.map((subagent) => {
        const failed = subagent.status === "failed";
        const meta = [shortModel(subagent.progress?.resolvedModel), formatElapsed(subagent.progress?.durationMs), formatCost(subagent.progress?.cost)].filter(Boolean).join(" · ");
        return (
          <li key={subagent.id} className={failed ? "is-failed" : undefined}>
            <button type="button" className="ui-focus-ring work-finished-row" style={{ height: isMobile ? 36 : 28 }} onClick={() => onSelectSubagent(subagent)} title={t("work.open", { name: subagent.id })}>
              <SubagentStatusIcon status={subagent.status} live={false} />
              <span className="work-finished-id">{subagent.id}</span>
              <span className="work-finished-agent">{subagent.agent}</span>
              <span className="work-finished-meta">{meta}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** One wake-up in the opened view: when, the countdown, the note (3 lines, tap for all) and the two actions. */
function WakeupSection({ wakeups, paused, now, enabled, onAction, showHeading }: {
  wakeups: SessionWakeup[];
  paused: boolean;
  now: number;
  enabled: boolean;
  onAction?: WakeupAction;
  showHeading: boolean;
}) {
  const { t, locale } = useI18n();
  const isMobile = useIsMobile();
  const [armedId, setArmedId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<{ id: string; message: string } | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const armTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(armTimer.current), []);
  useEffect(() => {
    if (armedId && !wakeups.some((wakeup) => wakeup.id === armedId)) setArmedId(null);
    if (error && !wakeups.some((wakeup) => wakeup.id === error.id)) setError(null);
  }, [armedId, error, wakeups]);

  const runAction = async (wakeup: SessionWakeup, action: "now" | "cancel") => {
    if (!enabled || !onAction || busyId) return;
    clearTimeout(armTimer.current);
    setArmedId(null);
    setBusyId(wakeup.id);
    setError(null);
    try {
      const failure = await onAction(wakeup.id, action);
      if (failure) setError({ id: wakeup.id, message: failure });
    } catch (failure) {
      setError({ id: wakeup.id, message: failure instanceof Error ? failure.message : String(failure) });
    } finally {
      setBusyId(null);
    }
  };

  const armCancel = (wakeup: SessionWakeup) => {
    clearTimeout(armTimer.current);
    if (armedId === wakeup.id) {
      void runAction(wakeup, "cancel");
      return;
    }
    setArmedId(wakeup.id);
    armTimer.current = setTimeout(() => setArmedId(null), STOP_ARM_MS);
  };

  return (
    <section className="work-wakeups" aria-label={t("work.wakeupsTitle")}>
      {showHeading ? <h3 className="work-wakeups-title">{t("work.wakeupsTitle")}</h3> : null}
      {paused ? <div className="work-wakeups-paused">{t("work.wakeupPaused")}</div> : null}
      <ul className="work-wakeup-list">
        {wakeups.map((wakeup) => {
          const due = wakeup.dueAt <= now;
          const countdown = wakeupCountdown(wakeup.dueAt, now);
          const chunks: string[] = [];
          if (countdown.days > 0) chunks.push(t("work.wakeupDays", { count: countdown.days }));
          if (countdown.hours > 0) chunks.push(t("work.wakeupHours", { count: countdown.hours }));
          if (countdown.minutes > 0 || chunks.length === 0) chunks.push(t("work.wakeupMinutes", { count: countdown.minutes }));
          const disabled = !enabled || !onAction || busyId === wakeup.id;
          const expandedNote = expanded.has(wakeup.id);
          return (
            <li key={wakeup.id} className="work-wakeup" data-wakeup-id={wakeup.id} aria-busy={busyId === wakeup.id || undefined}>
              <div className="work-wakeup-head">
                <AlarmClock size={13} strokeWidth={1.8} aria-hidden />
                <span className="work-wakeup-time" title={new Date(wakeup.dueAt).toLocaleString(locale)}>
                  {wakesUpLabel(wakeup.dueAt, now, { t, locale })}
                </span>
                <span className="work-wakeup-in">{due ? t("work.wakingUp") : t("work.wakeupIn", { time: chunks.join(" ") })}</span>
              </div>
              {wakeup.note ? (
                <button
                  type="button"
                  className={`work-wakeup-note${expandedNote ? " is-open" : ""}`}
                  aria-expanded={expandedNote}
                  onClick={() => setExpanded((previous) => {
                    const next = new Set(previous);
                    if (next.has(wakeup.id)) next.delete(wakeup.id);
                    else next.add(wakeup.id);
                    return next;
                  })}
                >
                  {wakeup.note}
                </button>
              ) : null}
              <div className="work-wakeup-actions">
                <button
                  type="button"
                  className="ui-focus-ring work-wakeup-action work-wakeup-now"
                  style={{ minHeight: isMobile ? 40 : 26 }}
                  disabled={disabled}
                  onClick={() => void runAction(wakeup, "now")}
                >
                  {t("work.wakeupNow")}
                </button>
                <button
                  type="button"
                  className={`ui-focus-ring work-wakeup-action work-wakeup-cancel${armedId === wakeup.id ? " is-armed" : ""}`}
                  style={{ minHeight: isMobile ? 40 : 26 }}
                  disabled={disabled}
                  onClick={() => armCancel(wakeup)}
                >
                  {armedId === wakeup.id ? t("work.wakeupCancelConfirm") : t("work.wakeupCancel")}
                </button>
              </div>
              {error?.id === wakeup.id ? <div className="work-wakeup-error" role="alert">{error.message}</div> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** What the popover and the Activity tab show, the same in both: a header line with the plan's position and how many work, the
 * segment bar, a card per running subagent, the wake-ups, the tasks (settled ones folded into "N done") and the finished subagents folded away. */
export function WorkPanelBody({ phases, summary, events, onSelectSubagent, sessionId, canCommand, still = false, wakeups = [], wakeupsPaused = false, onWakeupAction, wakeupsEnabled, escapeRef, onClose }: WorkPanelBodyProps) {
  const { t, tn } = useI18n();
  const isMobile = useIsMobile();
  // One timer for every card's elapsed time, and only while something runs.
  const runningNow = useTicker(summary.running.length > 0);
  const wakeupNow = useWakeupNow(wakeups, wakeupsPaused, wakeups.length > 0 && !wakeupsPaused ? WAKEUP_COUNTDOWN_MS : undefined);
  const now = Math.max(runningNow, wakeupNow);
  const [doneOpen, setDoneOpen] = useState(false);
  const [finishedOpen, setFinishedOpen] = useState(false);
  const withTasks = (keep: (task: TodoItem) => boolean) => phases.map((phase) => ({ ...phase, tasks: phase.tasks.filter(keep) })).filter((phase) => phase.tasks.length > 0);
  const settledCount = summary.settled;
  // Failed first, the rest in the roster's order.
  const finished = [...summary.failed, ...summary.finished.filter((subagent) => subagent.status !== "failed")];
  const shown = summary.current ?? summary.tasks[summary.position - 1] ?? null;
  const tasksDone = tn("work.tasksDone", summary.total, { done: summary.done, total: summary.total });
  const onlyWakeups = summary.total === 0 && summary.running.length === 0 && summary.finished.length === 0 && wakeups.length > 0;
  const head = onlyWakeups
    ? t("work.wakeupsTitle")
    : summary.total === 0
      ? summary.running.length === 0 ? tn("work.finished", summary.finished.length) : t("work.title")
      : summary.working
        ? <>{t("work.taskNow", { position: summary.position, total: summary.total })} <span className="work-head-task">{shown?.content}</span></>
        : summary.done === summary.total
          ? <><Check size={14} strokeWidth={1.9} className="work-icon" aria-hidden />{tasksDone}</>
          : <><ListChecks size={14} strokeWidth={1.8} className="work-icon" aria-hidden />{tasksDone}</>;
  return (
    <div className="work-body">
      <div className={`work-head${onClose ? " is-popover" : ""}`}>
        <span className="work-head-left">{head}</span>
        {summary.running.length > 0 ? <span className="work-count">{tn("work.working", summary.running.length)}</span> : null}
        {onClose ? (
          <button type="button" className="ui-focus-ring work-popover-close" aria-label={t("work.close")} title={t("work.close")} onClick={onClose}>
            <X size={16} strokeWidth={1.9} aria-hidden />
          </button>
        ) : null}
      </div>
      <SegmentBar summary={summary} />
      {summary.running.length > 0 ? (
        <div className="work-cards">
          {summary.running.map((subagent) => (
            <RunningCard key={subagent.id} subagent={subagent} events={events[subagent.id]} now={now} isMobile={isMobile} sessionId={sessionId} canCommand={canCommand} still={still} onSelectSubagent={onSelectSubagent} escapeRef={escapeRef} />
          ))}
        </div>
      ) : null}
      {wakeups.length > 0 ? (
        <WakeupSection
          wakeups={wakeups}
          paused={wakeupsPaused}
          now={wakeupNow}
          enabled={wakeupsEnabled ?? !still}
          onAction={onWakeupAction}
          showHeading={!onlyWakeups}
        />
      ) : null}
      {settledCount > 0 ? (
        <Fold label={tn("work.doneGroup", settledCount)} open={doneOpen} onToggle={() => setDoneOpen((value) => !value)}>
          <TodoRows phases={withTasks(isSettled)} />
        </Fold>
      ) : null}
      <TodoRows phases={withTasks((task) => !isSettled(task))} />
      {finished.length > 0 ? (
        <Fold label={tn("work.finished", finished.length)} open={finishedOpen} onToggle={() => setFinishedOpen((value) => !value)}>
          <FinishedRows finished={finished} isMobile={isMobile} onSelectSubagent={onSelectSubagent} />
        </Fold>
      ) : null}
    </div>
  );
}

/** Keeps the popover just above the row and as high as the room between the chat header and the row allows (and 60% of the
 * visible height, 560 px on a desktop). The visual viewport carries the soft keyboard's visible height. */
function usePopoverLayout(panelRef: RefObject<HTMLDivElement | null>, isMobile: boolean) {
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const anchor = panel?.closest<HTMLElement>(".work-popover-anchor");
    const row = anchor?.parentElement?.querySelector<HTMLElement>("[data-work-row]");
    if (!panel || !anchor || !row) return;
    let frame: number | null = null;
    const update = () => {
      frame = null;
      // --ui-scale zooms <html>: rects are painted pixels, style lengths are CSS pixels.
      const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
      const rowRect = row.getBoundingClientRect();
      const hostRect = anchor.parentElement?.getBoundingClientRect();
      const boundary = getMenuBoundary(panel);
      const viewport = window.visualViewport;
      const visible = typeof viewport?.height === "number" && viewport.height > 0 ? viewport.height : window.innerHeight;
      if (rowRect.height > 0 && hostRect) {
        anchor.style.bottom = `${Math.max(0, Math.round((hostRect.bottom - rowRect.top) / scale + POPOVER_GAP))}px`;
      }
      const free = (rowRect.top - boundary.top) / scale - POPOVER_GAP - POPOVER_EDGE;
      const caps = [
        visible > 0 ? (visible * 0.6) / scale : NaN,
        free > 0 ? free : NaN,
        isMobile ? NaN : POPOVER_DESKTOP_MAX,
      ].filter((cap) => Number.isFinite(cap) && cap > 0);
      if (caps.length > 0 && rowRect.height > 0) {
        panel.style.maxHeight = `${Math.max(0, Math.round(Math.min(...caps)))}px`;
      }
      // The keyboard shrinking the panel must not hide a focused message box (or its Send).
      const focused = panel.querySelector<HTMLElement>("input:focus, textarea:focus");
      if (focused && typeof focused.scrollIntoView === "function") focused.scrollIntoView({ block: "nearest" });
    };
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(update);
    };
    update();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    observer?.observe(row);
    if (anchor.parentElement) observer?.observe(anchor.parentElement);
    window.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    window.visualViewport?.addEventListener("scroll", schedule);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      window.visualViewport?.removeEventListener("scroll", schedule);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [panelRef, isMobile]);
}

export interface WorkPopoverProps extends WorkPanelBodyProps {
  onClose: () => void;
  /** Reports the popover's close function on open, null on close and unmount (the browser's Back closes it on phones). */
  onPanelChange?: (close: (() => void) | null) => void;
}

/** The in-chat work panel over the end of the transcript, directly above the row: non-modal, no veil or focus trap, so the
 * chat and the composer stay usable. The close button, a second click on the row or Escape (when focus is inside the
 * panel or on the row) closes it; a card's message box or armed Stop takes the first Escape. */
export function WorkPopover({ onClose, onPanelChange, escapeRef, ...body }: WorkPopoverProps) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const panelRef = useRef<HTMLDivElement>(null);
  const localEscapeRef = useRef<(() => boolean) | null>(null);
  const cardEscapeRef = escapeRef ?? localEscapeRef;
  usePopoverLayout(panelRef, isMobile);
  useEffect(() => {
    onPanelChange?.(onClose);
    return () => onPanelChange?.(null);
  }, [onClose, onPanelChange]);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
    // Never let this Escape reach the window-level shortcut (Esc = stop agent).
    event.preventDefault();
    event.stopPropagation();
    if (cardEscapeRef.current?.()) return;
    onClose();
  };
  return (
    <div ref={panelRef} id={WORK_POPOVER_ID} role="region" aria-label={t("work.title")} className="work-popover" onKeyDown={onKeyDown}>
      <WorkPanelBody {...body} escapeRef={cardEscapeRef} onClose={onClose} />
    </div>
  );
}
