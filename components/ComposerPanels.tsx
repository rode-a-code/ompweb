"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  Activity, Bot, Check, ChevronDown, ChevronsDown, Copy,
  CircleDollarSign, Clock3, Cpu, Gauge, GitBranch, Loader2, Network, RefreshCw,
  UserRound, Wrench, type LucideIcon,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { SubagentInfo } from "@/hooks/useAgentSession";
import type { GenerationSpeedInfo, SessionStatsInfo, TodoPhase } from "@/lib/pi-types";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useSoftKeyboardOpen } from "@/hooks/useSoftKeyboardOpen";
import { countNestedSubagents, formatCost, formatDuration, formatTokens, shortModel } from "@/lib/subagent-format";
import { formatCompactNumber, formatPercent, getCacheHitRate } from "@/lib/format";
import { isRecord } from "@/lib/type-guards";
import type { SessionUsage, SessionUsageSums } from "@/lib/session-usage";
import { copyText } from "@/lib/clipboard";
import { CARD_HEADER_HEIGHT, TodoList } from "./TodoList";
import { SubagentStatusIcon } from "./SubagentStatusIcon";
import { BtwPanel, type BtwPanelProps } from "./BtwPanel";
import { GoalIconButton } from "./ChatInput-banners";

// Panels unmount when their inputs are empty and remount when they fill
const TODO_COLLAPSED_STORAGE_KEY = "omp-web:composer-todo-collapsed";
const SUBAGENTS_COLLAPSED_STORAGE_KEY = "omp-web:composer-subagents-collapsed";

function loadCollapsed(key: string, defaultExpanded: boolean): boolean {
  if (typeof window === "undefined") return !defaultExpanded;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return !defaultExpanded;
    return raw === "true";
  } catch {
    return !defaultExpanded;
  }
}

function saveCollapsed(key: string, collapsed: boolean): void {
  try {
    window.localStorage.setItem(key, String(collapsed));
  } catch {
    // Storage is optional UI state; the in-memory value still applies.
  }
}

const SUBAGENT_STATE_KEYS: Record<SubagentInfo["status"], string> = {
  started: "chatWindow.subagentState.started",
  completed: "chatWindow.subagentState.completed",
  failed: "chatWindow.subagentState.failed",
  aborted: "chatWindow.subagentState.aborted",
};

/** A roster entry that is still working: live (not replayed from history) and not yet finished. */
function isRunningSubagent(subagent: SubagentInfo): boolean {
  return subagent.source !== "history" && subagent.status === "started";
}

// Expanded card bodies are capped lower at phone width, where the composer
// shares a short screen with the transcript (desktop keeps min(30vh, 240px)).
const MOBILE_CARD_BODY_MAX_HEIGHT = "min(120px, 30dvh)";

// Overlaid header controls (minimize / show goal): the header reserves their room through --card-header-room.
const CARD_CONTROL_WIDTH = 36;
const CARD_CONTROL_WIDTH_MOBILE = 40;

function SubagentStatusBadge({ subagent }: { subagent: SubagentInfo }) {
  return <SubagentStatusIcon status={subagent.status} live={subagent.source !== "history" && !subagent.saved} />;
}

/** Icon-first telemetry keeps the compact roster scannable without label noise. */
function SubagentMetric({ icon: Icon, label, children }: {
  icon: LucideIcon;
  label: string;
  children: ReactNode;
}) {
  return (
    <span
      aria-label={label}
      title={label}
      data-subagent-metric={label}
      style={{ display: "inline-flex", alignItems: "center", gap: 3 }}
    >
      <Icon size={11} strokeWidth={1.8} aria-hidden />
      <span>{children}</span>
    </span>
  );
}

/** Compact live/secondary line under a chip label (tool, retry, telemetry). */
function SubagentActivityLine({ subagent }: { subagent: SubagentInfo }) {
  const { t } = useI18n();
  const progress = subagent.progress;
  const retryActive = Boolean(progress?.retryState ?? progress?.retryFailure);
  const parts: ReactNode[] = [];

  if (retryActive) {
    const attempt = progress?.retryState?.attempt ?? progress?.retryFailure?.attempt ?? 0;
    const maxAttempts = progress?.retryState?.maxAttempts ?? 0;
    const label = maxAttempts > 0
      ? t("chatWindow.subagentRetrying", { attempt, max: maxAttempts })
      : t("chatWindow.subagentRetryAttempt", { attempt });
    parts.push(
      <SubagentMetric key="retry" icon={RefreshCw} label={label}>
        {maxAttempts > 0 ? `${attempt}/${maxAttempts}` : attempt}
      </SubagentMetric>,
    );
  } else if (subagent.status === "started") {
    const activity = progress?.currentTool
      ? `${progress.currentTool}${progress.lastIntent ? ` — ${progress.lastIntent}` : ""}`
      : progress?.lastIntent;
    if (activity) {
      parts.push(
        <SubagentMetric key="activity" icon={progress?.currentTool ? Wrench : Activity} label={activity}>
          {activity}
        </SubagentMetric>,
      );
    }
  }

  const nested = countNestedSubagents(progress);
  const source = subagent.agentSource && subagent.agentSource !== "bundled" ? subagent.agentSource : null;
  const tokens = formatTokens(progress?.tokens);
  const cost = formatCost(progress?.cost);
  const ctxTokens = formatTokens(progress?.contextTokens);
  const context = ctxTokens
    ? `${ctxTokens}/${formatTokens(progress?.contextWindow) ?? "?"}`
    : null;
  const model = shortModel(progress?.resolvedModel);
  const duration = subagent.source === "history" ? formatDuration(progress?.durationMs) : null;
  const meta: ReactNode[] = [
    source ? <SubagentMetric key="source" icon={UserRound} label={source}>{source === "user" ? null : source}</SubagentMetric> : null,
    nested > 0 ? <SubagentMetric key="nested" icon={GitBranch} label={t("chatWindow.subagentNestedCount", { count: nested })}>{nested}</SubagentMetric> : null,
    tokens ? <SubagentMetric key="tokens" icon={Cpu} label={t("chatWindow.tokensUnit", { count: tokens })}>{tokens}</SubagentMetric> : null,
    cost ? <SubagentMetric key="cost" icon={CircleDollarSign} label={cost}>{cost}</SubagentMetric> : null,
    context ? <SubagentMetric key="context" icon={Gauge} label={t("chatWindow.contextGauge", { used: ctxTokens ?? "?", total: formatTokens(progress?.contextWindow) ?? "?" })}>{context}</SubagentMetric> : null,
    model ? <SubagentMetric key="model" icon={Bot} label={model}>{model}</SubagentMetric> : null,
    duration ? <SubagentMetric key="duration" icon={Clock3} label={duration}>{duration}</SubagentMetric> : null,
  ].filter(Boolean);
  if (meta.length > 0) {
    parts.push(
      <span key="meta" style={{ display: "inline-flex", flexWrap: "wrap", gap: "2px 7px" }}>
        {meta}
      </span>,
    );
  }

  if (parts.length === 0) return null;
  return (
    <span
      style={{
        display: "flex",
        minWidth: 0,
        overflow: "hidden",
        fontSize: 10.5,
        fontFamily: "var(--font-mono)",
        color: retryActive ? "var(--accent)" : "var(--text-dim)",
        lineHeight: 1.4,
        gap: 7,
        flexWrap: "wrap",
      }}
    >
      {parts}
    </span>
  );
}

function SubagentsPanel({ subagents, onSelectSubagent, defaultExpanded = false, liveStatus = null, bodyMaxHeight = "min(30vh, 240px)" }: {
  subagents: SubagentInfo[];
  onSelectSubagent: (subagent: SubagentInfo) => void;
  /** Initial expansion (default: collapsed — the header still shows the live summary). */
  defaultExpanded?: boolean;
  /** Transient live-agent status merged into this header row when no todo
   * row exists to host it (#245). See TodoList's liveStatus. */
  liveStatus?: string | null;
  /** Height cap of the expanded roster, which scrolls inside it. */
  bodyMaxHeight?: string;
}) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(() => loadCollapsed(SUBAGENTS_COLLAPSED_STORAGE_KEY, defaultExpanded));
  // Not persisted: finished runs pile up, so the group re-collapses on remount.
  const [completedExpanded, setCompletedExpanded] = useState(defaultExpanded);
  const running: SubagentInfo[] = [];
  const completed: SubagentInfo[] = [];
  for (const subagent of subagents) {
    (isRunningSubagent(subagent) ? running : completed).push(subagent);
  }
  const runningCount = running.length;
  // Once nothing runs, the header counts finished subagents instead of
  // showing 0/N (#352): "0/6" reads as if nothing finished. Only
  // status === "completed" counts: the `completed` bucket above also holds
  // failed/aborted runs, and "6/6 complete" must not claim those.
  const completedCount = subagents.filter((subagent) => subagent.status === "completed").length;
  const headerCount = runningCount === 0 ? completedCount : runningCount;
  const headerSummary = runningCount === 0
    ? t("chatWindow.subagentCompletedSummary", { completed: completedCount, total: subagents.length })
    : t("chatWindow.subagentSummary", { running: runningCount, total: subagents.length });

  function renderChip(subagent: SubagentInfo) {
    const stateLabel = t(SUBAGENT_STATE_KEYS[subagent.status]);
    const label = `${subagent.id} (${subagent.agent}) · ${stateLabel} · ${subagent.task ?? subagent.description ?? ""}`.replace(/\s+$/, "");
    const live = subagent.source !== "history" && !subagent.saved;
    return (
      <button
        key={subagent.id}
        type="button"
        className="ui-focus-ring"
        onClick={() => onSelectSubagent(subagent)}
        aria-label={label}
        title={`${label}${subagent.detached ? " (async)" : ""}`}
        style={{
          display: "inline-flex", flexDirection: "column", alignItems: "flex-start", gap: 1,
          maxWidth: "min(320px, 100%)", padding: "5px 9px",
          border: "1px solid color-mix(in srgb, var(--border) 86%, transparent)",
          borderRadius: "var(--radius-control)",
          background: "var(--bg)",
          fontSize: 11.5,
          fontFamily: "inherit",
          cursor: "pointer",
          color: live && subagent.status === "started" ? "var(--text)" : "var(--text-dim)",
          opacity: live && subagent.status === "started" ? 1 : 0.72,
          transition: "border-color var(--dur-fast) var(--ease-out-warm), background var(--dur-fast) var(--ease-out-warm), opacity var(--dur-fast) var(--ease-out-warm)",
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.borderColor = "color-mix(in srgb, var(--accent) 40%, var(--border))";
          e.currentTarget.style.background = "var(--bg-hover)";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.borderColor = "color-mix(in srgb, var(--border) 86%, transparent)";
          e.currentTarget.style.background = "var(--bg)";
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, maxWidth: "100%" }}>
          <SubagentStatusBadge subagent={subagent} />
          <span style={{ fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: 10.5, color: "var(--accent)", minWidth: 0, maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {subagent.id}
          </span>
          <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "var(--text-dim)", flexShrink: 0 }}>
            {subagent.agent}
          </span>
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 220 }}>
            {subagent.task ?? subagent.description ?? stateLabel}
          </span>
          {subagent.detached && (
            <span
              aria-hidden
              style={{ fontSize: 10, color: "var(--text-dim)", flexShrink: 0, fontFamily: "var(--font-mono)" }}
            >
              ⤴
            </span>
          )}
        </span>
        <SubagentActivityLine subagent={subagent} />
      </button>
    );
  }
  if (subagents.length === 0) return null;

  return (
    <section
      aria-label={t("chatWindow.subagentsPanel")}
      className="overflow-hidden border border-border bg-bg-subtle"
      style={{ borderRadius: "var(--radius-card)" }}
    >
      <button
        type="button"
        onClick={() => setCollapsed((value) => { saveCollapsed(SUBAGENTS_COLLAPSED_STORAGE_KEY, !value); return !value; })}
        title={collapsed ? t("chatWindow.expandPanel") : t("chatWindow.collapsePanel")}
        className={`ui-focus-ring flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-xs text-text-muted ${collapsed ? "" : "border-b border-border"}`}
        style={{ background: "none", height: CARD_HEADER_HEIGHT, paddingRight: "calc(12px + var(--card-header-room, 0px))" }}
      >
        <Network size={14} strokeWidth={1.8} aria-hidden />
        <strong className="font-medium text-text">{t("chatWindow.subagentsPanel")}</strong>
        {liveStatus ? (
          <span
            role="status"
            aria-live="polite"
            title={liveStatus}
            style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: 6, color: "var(--text-muted)" }}
          >
            <span aria-hidden className="live-status-dot live-pulse inline-block h-2 w-2 shrink-0 rounded-full bg-accent" />
            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{liveStatus}</span>
          </span>
        ) : null}
        <span
          className={`${liveStatus ? "" : "ml-auto "}inline-flex items-center gap-1.5`}
          aria-label={headerSummary}
          title={headerSummary}
        >
          <span>{runningCount === 0 ? headerSummary : `${headerCount}/${subagents.length}`}</span>
        </span>
        <ChevronDown
          size={14}
          strokeWidth={1.8}
          aria-hidden
          style={{
            color: "var(--text-dim)",
            transform: collapsed ? "rotate(-90deg)" : "rotate(0deg)",
            transition: "transform var(--dur-med) var(--ease-out-warm)",
          }}
        />
      </button>
      {!collapsed && (
        <div
          className="grid grid-cols-1 gap-2 px-3 py-2.5 animate-slide-down"
          style={{ maxHeight: bodyMaxHeight, overflowY: "auto" }}
        >
          {running.length > 0 && (
            <div className="flex flex-wrap gap-1.5">{running.map(renderChip)}</div>
          )}
          {completed.length > 0 && (
            <div className="grid grid-cols-1 gap-1.5">
              <button
                type="button"
                onClick={() => setCompletedExpanded((value) => !value)}
                aria-expanded={completedExpanded}
                className="ui-focus-ring flex cursor-pointer items-center gap-1.5 justify-self-start text-left text-xs text-text-muted"
                style={{ background: "none", border: "none", padding: "2px 4px", margin: "0 -4px", fontFamily: "inherit" }}
              >
                <ChevronDown
                  size={12}
                  strokeWidth={1.8}
                  aria-hidden
                  style={{
                    color: "var(--text-dim)",
                    transform: completedExpanded ? "rotate(0deg)" : "rotate(-90deg)",
                    transition: "transform var(--dur-med) var(--ease-out-warm)",
                  }}
                />
                {t("chatWindow.completedSubagents", { count: completed.length })}
              </button>
              {completedExpanded && (
                <div className="flex flex-wrap gap-1.5">{completed.map(renderChip)}</div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export interface ComposerCardVisibility {
  todo: boolean;
  subagents: boolean;
}

/**
 * Which of the Tasks / Subagents cards the composer shows. Desktop shows
 * every card that has content. At phone width a card that has nothing left to
 * say (every task done, no subagent running) is dropped, and while the soft
 * keyboard is up both go so the transcript keeps the room. A live status the
 * cards would have hosted then falls back to the composer's own status bar.
 */
export function composerCardVisibility(
  todoPhases: TodoPhase[],
  subagents: SubagentInfo[],
  { isMobile, keyboardOpen }: { isMobile: boolean; keyboardOpen: boolean },
): ComposerCardVisibility {
  if (isMobile && keyboardOpen) return { todo: false, subagents: false };
  const tasks = todoPhases.flatMap((phase) => phase.tasks);
  const planDone = tasks.length > 0 && tasks.every((task) => task.status === "completed");
  return {
    todo: todoPhases.length > 0 && !(isMobile && planDone),
    subagents: subagents.length > 0 && !(isMobile && !subagents.some(isRunningSubagent)),
  };
}

/** `composerCardVisibility` for the current viewport width and keyboard state. */
export function useComposerCardVisibility(todoPhases: TodoPhase[], subagents: SubagentInfo[]): ComposerCardVisibility & { isMobile: boolean } {
  const isMobile = useIsMobile();
  const { open: keyboardOpen } = useSoftKeyboardOpen();
  return { ...composerCardVisibility(todoPhases, subagents, { isMobile, keyboardOpen }), isMobile };
}

// What the transcript keeps on a phone: 160 px, but never more than 30% of the
// visible height (120 px at the 400 px a keyboard leaves), so the floor can
// never push the composer itself out of a short window.
const MOBILE_TRANSCRIPT_FLOOR = "min(160px, 30dvh)";

// A line of transcript above the attachment chips laid over the box's bottom edge.
const ATTACHMENT_LINE_ROOM = 24;

/**
 * `min-height` of the transcript above the composer. Desktop sets none. A
 * phone keeps a floor so a tall composer or card stack cannot squeeze the
 * transcript away, except while an extension request is attached to the
 * composer: that panel (an agent's question, #236) scrolls inside the same box
 * and its Cancel / Submit footer must stay reachable, so it gets the room.
 * The attachment chips over the box's bottom edge (their `overlayHeight`, 0
 * for none) are laid over it, not in it: the box is never shorter than they
 * are plus a line, or its clip would cut the top chips away.
 */
export function transcriptMinHeight(isMobile: boolean, requestAttached: boolean, overlayHeight = 0): string | number {
  const chips = overlayHeight > 0 ? `${overlayHeight + ATTACHMENT_LINE_ROOM}px` : null;
  if (chips === null) return isMobile && !requestAttached ? MOBILE_TRANSCRIPT_FLOOR : 0;
  if (!isMobile || requestAttached) return chips;
  return `max(${MOBILE_TRANSCRIPT_FLOOR}, ${chips})`;
}

/** Session panels attached to the composer: the active side question (`/btw`),
 * live todo plan + running subagent roster. Each is independently collapsible
 * via its header row (`chevron`); todo/subagents start collapsed (headers
 * always show live progress / running-summary), a new side question starts
 * expanded. Rendered pinned above the chat input. At phone width finished
 * cards are dropped, both are dropped while the keyboard is up, and expanded
 * bodies are capped lower (see `composerCardVisibility`). */
export function ComposerPanels({ todoPhases, subagents, onSelectSubagent, btw = null, defaultExpanded = false, liveStatus = null, onMinimize, onShowGoal }: {
  todoPhases: TodoPhase[];
  subagents: SubagentInfo[];
  onSelectSubagent: (subagent: SubagentInfo) => void;
  btw?: BtwPanelProps | null;
  /** Initial expansion of both panels (default: collapsed). */
  defaultExpanded?: boolean;
  /** Transient live-agent status (the ChatInput status bar's text) to merge
   * into an existing panel header row instead of mounting as its own line
   * (#245). Hosted by the todo row when one exists, else by the subagent
   * row; when neither exists the caller keeps the standalone bar so the
   * status is never hidden. */
  liveStatus?: string | null;
  /** Hides the composer. The button sits in the lowest card's header row, so
   * it needs no row of its own; with no card the caller places it. */
  onMinimize?: () => void;
  /** Set while the goal bar is collapsed: its icon sits left of the minimize button. */
  onShowGoal?: () => void;
}) {
  const { t } = useI18n();
  const [todoCollapsed, setTodoCollapsed] = useState(() => loadCollapsed(TODO_COLLAPSED_STORAGE_KEY, defaultExpanded));
  const cards = useComposerCardVisibility(todoPhases, subagents);
  if (!cards.todo && !cards.subagents && !btw) return null;
  const bodyMaxHeight = cards.isMobile ? MOBILE_CARD_BODY_MAX_HEIGHT : undefined;
  // The wrapper is there for every card, so a card keeps its state when the controls move to the other one.
  const controlWidth = cards.isMobile ? CARD_CONTROL_WIDTH_MOBILE : CARD_CONTROL_WIDTH;
  const withControls = (lowest: boolean, card: ReactNode) => {
    const minimize = lowest ? onMinimize : undefined;
    const goal = minimize && onShowGoal;
    const room = minimize ? controlWidth * (goal ? 2 : 1) : 0;
    return (
      <div style={{ position: "relative", minWidth: 0, "--card-header-room": `${room}px` } as CSSProperties}>
        {card}
        {goal && (
          <GoalIconButton
            onClick={goal}
            style={{
              position: "absolute", top: 1, right: 1 + controlWidth, width: controlWidth, height: CARD_HEADER_HEIGHT,
              padding: 0, borderRadius: 0, borderLeft: "1px solid var(--border)",
            }}
          />
        )}
        {minimize && (
          <button
            type="button"
            onClick={minimize}
            title={t("chatWindow.minimizeComposer")}
            aria-label={t("chatWindow.minimizeComposer")}
            className="ui-focus-ring composer-minimize flex shrink-0 cursor-pointer items-center justify-center text-text-dim hover:bg-bg-hover hover:text-text-muted"
            style={{
              position: "absolute", top: 1, right: 1, width: controlWidth, height: CARD_HEADER_HEIGHT,
              padding: 0, border: "none", borderLeft: goal ? "none" : "1px solid var(--border)",
              borderRadius: "0 calc(var(--radius-card) - 1px) calc(var(--radius-card) - 1px) 0",
            }}
          >
            <ChevronsDown size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
      </div>
    );
  };
  return (
    // The track may shrink to nothing: with an automatic one a card's nowrap live status would widen the track past
    // the phone, pushing the count, chevron and overlaid header controls off-screen (the card ellipsizes its status instead).
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 6, marginBottom: 8 }}>
      {btw && <BtwPanel key={btw.record.id} {...btw} />}
      {cards.todo && withControls(!cards.subagents, (
        <TodoList
          phases={todoPhases}
          liveStatus={liveStatus}
          collapsible
          defaultExpanded={defaultExpanded}
          collapsed={todoCollapsed}
          onCollapsedChange={(collapsed) => { saveCollapsed(TODO_COLLAPSED_STORAGE_KEY, collapsed); setTodoCollapsed(collapsed); }}
          bodyMaxHeight={bodyMaxHeight}
        />
      ))}
      {cards.subagents && withControls(true, (
        <SubagentsPanel
          subagents={subagents}
          onSelectSubagent={onSelectSubagent}
          defaultExpanded={defaultExpanded}
          liveStatus={cards.todo ? null : liveStatus}
          bodyMaxHeight={bodyMaxHeight}
        />
      ))}
    </div>
  );
}

/** `/api/sessions/[id]/usage` as the context panel shows it, or null for anything else (a host without the op answers
 * an error status, which is handled before this). */
function sessionUsageOf(body: unknown): SessionUsage | null {
  if (!isRecord(body) || typeof body.complete !== "boolean") return null;
  const counts = (value: unknown, keys: string[]) => isRecord(value) && keys.every((key) => typeof value[key] === "number");
  const sums = ["input", "output", "reasoning", "cacheRead", "cacheWrite", "total", "cost"];
  if (!counts(body.total, sums) || !counts(body.artifacts, sums) || !counts(body.inherited, sums)) return null;
  if (!counts(body.messages, ["user", "assistant", "toolCalls", "toolResults", "total"])) return null;
  return body as unknown as SessionUsage;
}

const USAGE_STORAGE_KEY = "omp-web:session-usage";
/** Sessions whose last totals the browser keeps. */
const USAGE_STORED_SESSIONS = 30;

function storedUsages(): Record<string, unknown> {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(USAGE_STORAGE_KEY) ?? "{}");
    return isRecord(stored) ? stored : {};
  } catch {
    return {};
  }
}

function storeUsage(sessionId: string, usage: SessionUsage): void {
  const others = Object.entries(storedUsages()).filter(([id]) => id !== sessionId);
  try {
    window.localStorage.setItem(USAGE_STORAGE_KEY, JSON.stringify(Object.fromEntries([...others, [sessionId, usage]].slice(-USAGE_STORED_SESSIONS))));
  } catch {
    // Storage full or refused: the next open reads the totals again.
  }
}

/** The session's whole-file totals (lib/session-usage.ts) while the context panel is mounted. Read again when the
 * loaded stats change and, slowly, while the session runs; until a read answers, the totals last read for the session.
 * `state`: `reading` (no totals yet), `updating` (the last read ones, a read under way), `fresh`, `lastRead` (the host
 * could not sum it now), `failed` (the read failed), `none` (nothing to sum, or it cannot and nothing was read before). */
function useSessionUsage(sessionFile: string | null | undefined, sessionId: string | undefined, revision: string | null, running: boolean) {
  const [answer, setAnswer] = useState<{ sessionId: string; usage: SessionUsage | null; failed?: boolean } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const stored = useMemo(() => sessionId ? sessionUsageOf(storedUsages()[sessionId]) : null, [sessionId]);
  useEffect(() => {
    if (!sessionId || !sessionFile) return;
    let alive = true;
    let reading = false;
    let more: ReturnType<typeof setTimeout> | undefined;
    const read = (onlyWhenVisible = false) => {
      // One read at a time; the ones while the session runs wait for a visible tab.
      if (reading || (onlyWhenVisible && document.hidden)) return;
      reading = true;
      fetch(`/api/sessions/${encodeURIComponent(sessionId)}/usage`, { cache: "no-store" })
        .then((response) => {
          if (response.ok) return response.json();
          // An unsupported op (old host) or missing route: the loaded totals are all there is.
          if (response.status === 404 || response.status === 405 || response.status === 501) return null;
          throw new Error(`HTTP ${response.status}`);
        })
        .then((body: unknown) => {
          if (!alive) return;
          const usage = sessionUsageOf(body);
          setAnswer({ sessionId, usage });
          if (usage?.complete) storeUsage(sessionId, usage);
          // A read that stopped at its budget goes on from there: ask again for the rest.
          else if (usage) {
            clearTimeout(more);
            more = setTimeout(() => read(true), 1_000);
          }
        })
        .catch(() => {
          if (!alive) return;
          setAnswer((previous) => ({
            sessionId,
            usage: previous?.sessionId === sessionId ? previous.usage : null,
            failed: true,
          }));
        })
        .finally(() => {
          reading = false;
        });
    };
    // The loaded stats change several times in a row while a turn runs: one read, for the last of the changes.
    const first = setTimeout(read, 200);
    const timer = running ? setInterval(() => read(true), 15_000) : undefined;
    return () => {
      alive = false;
      clearTimeout(first);
      clearTimeout(more);
      clearInterval(timer);
    };
  }, [sessionId, sessionFile, revision, running, retryNonce]);
  const retry = useCallback(() => {
    setRetryNonce((count) => count + 1);
  }, []);
  if (!sessionFile) return { usage: null, state: "none", retry } as const;
  const fresh = answer && answer.sessionId === sessionId ? answer : undefined;
  if (fresh?.failed) return { usage: fresh.usage ?? stored, state: "failed", retry } as const;
  const freshUsage = fresh?.usage;
  // A read still short of the whole session would take the shown totals back down.
  if (freshUsage && (freshUsage.complete || !stored)) return { usage: freshUsage, state: "fresh", retry } as const;
  if (stored) return { usage: stored, state: freshUsage === null ? "lastRead" : "updating", retry } as const;
  return { usage: null, state: freshUsage === null ? "none" : "reading", retry } as const;
}

/** Context detail for the composer ring popover: usage bar plus the full
 * session / messages / tokens grids. No chrome of its own — the popover
 * frame owns the title and the Compact action. Renders nothing until the
 * session reports stats or usage.
 *
 * NOTE: omp reports context as a single total (tokens/window/percent) — there
 * is no per-category breakdown on the wire, so none is shown here. */
export function ContextDetailPanel({ sessionStats, contextUsage, modelCapacity, generationSpeed, sessionRunning = false }: {
  sessionStats?: SessionStatsInfo | null;
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  modelCapacity?: { contextWindow?: number; maxTokens?: number } | null;
  generationSpeed?: GenerationSpeedInfo | null;
  /** The session's agent is working: its whole-session totals are read again while the panel is open. */
  sessionRunning?: boolean;
}) {
  const { t, locale } = useI18n();
  const [copiedField, setCopiedField] = useState<"file" | "id" | null>(null);
  const copyTimerRef = useRef<NodeJS.Timeout | undefined>(undefined);
  useEffect(() => () => {
    clearTimeout(copyTimerRef.current);
  }, []);

  const ctx = contextUsage ?? sessionStats?.contextUsage ?? null;
  // The loaded stats change as the transcript grows; each change asks for the whole session's totals again.
  const revision = sessionStats
    ? `${sessionStats.userMessages}/${sessionStats.assistantMessages}/${sessionStats.toolCalls}/${sessionStats.toolResults}/${sessionStats.tokens.input}/${sessionStats.tokens.output}/${sessionStats.tokens.cacheRead}/${sessionStats.tokens.cacheWrite}/${sessionStats.cost}`
    : null;
  const { usage: whole, state: wholeState, retry: retryUsage } = useSessionUsage(sessionStats?.sessionFile, sessionStats?.sessionId, revision, sessionRunning);
  if (!sessionStats && !ctx) return null;

  const pct = ctx?.percent ?? null;
  const tone = pct !== null && pct > 90
    ? "var(--status-error)"
    : pct !== null && pct > 70
      ? "var(--status-warning)"
      : "var(--text-muted)";
  // Whole-session totals where the session's files could be summed; else what the loaded messages hold. While the first
  // read runs there is no number to show: the loaded ones are a fraction of a compacted session's.
  const pending = wholeState === "reading";
  const working = wholeState === "reading" || wholeState === "updating" || (wholeState === "fresh" && !!whole && !whole.complete);
  const pendingValue = () => (
    <span
      className="usage-pending-placeholder"
      data-usage-pending="true"
      aria-hidden="true"
      style={{
        display: "inline-block", width: 34, height: 8, borderRadius: 4,
        background: "var(--border)", verticalAlign: "middle",
        animation: "pulse 1.4s ease-in-out infinite",
      }}
    />
  );
  const count = (value: number) => pending ? pendingValue() : value.toLocaleString(locale);
  const usageLabel = {
    reading: "composerContext.usageReading",
    updating: "composerContext.usageUpdating",
    fresh: "composerContext.usageWholeSession",
    lastRead: "composerContext.usageLastRead",
    failed: "composerContext.usageFailed",
    none: "composerContext.usageSinceCompaction",
  }[wholeState];
  const messages = whole?.messages ?? (sessionStats && {
    user: sessionStats.userMessages,
    assistant: sessionStats.assistantMessages,
    toolCalls: sessionStats.toolCalls,
    toolResults: sessionStats.toolResults,
    total: sessionStats.totalMessages,
  });
  const sums = whole ? whole.total : sessionStats?.tokens;
  const cost = whole ? whole.total.cost : sessionStats?.cost;
  const costStr = pending ? pendingValue() : cost !== undefined ? formatCost(cost) : null;
  const cacheHitRate = sums && !pending ? getCacheHitRate(sums.input, sums.cacheRead) : null;

  const copyField = (field: "file" | "id", value: string) => {
    void copyText(value).then(() => {
      clearTimeout(copyTimerRef.current);
      setCopiedField(field);
      copyTimerRef.current = setTimeout(() => setCopiedField(null), 1400);
    });
  };

  const statRow = (label: string, value: ReactNode, copy?: "file" | "id", copyValue?: string) => (
    <div key={label} style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8, minWidth: 0 }}>
      <span style={{ color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0, fontVariantNumeric: "tabular-nums", color: "var(--text)" }}>
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 220 }}>{value}</span>
        {copy && copyValue && (
          <button
            type="button"
            onClick={() => copyField(copy, copyValue)}
            aria-label={copiedField === copy ? t("appShell.copied") : t("appShell.copyFilePath")}
            title={copiedField === copy ? t("appShell.copied") : t("appShell.copyFilePath")}
            style={{ display: "inline-flex", padding: 2, background: "none", border: "none", cursor: "pointer", color: "var(--text-dim)" }}
          >
            {copiedField === copy
              ? <Check size={11} strokeWidth={2.4} aria-hidden="true" />
              : <Copy size={11} strokeWidth={2} aria-hidden="true" />}
          </button>
        )}
      </span>
    </div>
  );

  const sectionTitleStyle = { fontSize: 11, fontWeight: 700, color: "var(--text)", margin: "0 0 4px" } as const;
  // A part's share of the cost, or of the tokens when its models have no price.
  const shareRow = (label: string, part: SessionUsageSums) => {
    const value = part.total <= 0 ? null : formatCost(part.cost) ?? formatCompactNumber(part.total, locale);
    return value ? statRow(label, value) : null;
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }} aria-busy={working || undefined}>
          {ctx?.contextWindow ? (
            <div>
              <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8, marginBottom: 5 }}>
                <span style={{ fontSize: 13, fontWeight: 700, color: "var(--text)", fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}>
                  {ctx.tokens !== null && ctx.tokens !== undefined ? formatCompactNumber(ctx.tokens) : "?"}
                  {" / "}{formatCompactNumber(ctx.contextWindow)}
                  {pct !== null ? ` (${formatPercent(pct)})` : ""}
                </span>
              </div>
              <div style={{ height: 5, borderRadius: 3, background: "var(--border)", overflow: "hidden" }}>
                <div style={{ height: "100%", width: `${pct !== null ? Math.min(100, Math.max(0, pct)) : 0}%`, background: tone, borderRadius: 3 }} />
              </div>
              <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 5, fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono)" }}>
                <span>{t("composerContext.windowSize", { tokens: formatCompactNumber(ctx.contextWindow) })}</span>
                {modelCapacity?.maxTokens ? <span>{t("composerContext.maxOutput", { tokens: formatCompactNumber(modelCapacity.maxTokens) })}</span> : null}
                {generationSpeed?.current != null || generationSpeed?.average != null ? (
                  <span>
                    {generationSpeed?.current != null && generationSpeed?.average != null
                      ? t("composerContext.speed", { current: generationSpeed.current.toFixed(1), average: generationSpeed.average.toFixed(1) })
                      : t("composerContext.speedCurrent", { current: (generationSpeed?.current ?? generationSpeed?.average ?? 0).toFixed(1) })}
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}
          {sessionStats && messages && sums && (
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10, color: "var(--text-dim)", margin: "0 0 4px" }}>
                {working && <Loader2 size={11} strokeWidth={2} className="icon-spin" data-usage-spinner="true" aria-hidden="true" />}
                <span role="status" aria-live="polite">{t(usageLabel)}</span>
                {wholeState === "failed" && (
                  <button
                    type="button"
                    onClick={retryUsage}
                    style={{
                      padding: "3px 8px", border: "1px solid var(--border)", borderRadius: 5,
                      background: "var(--bg-subtle)", color: "var(--text)", cursor: "pointer",
                      fontSize: 10, fontWeight: 600,
                    }}
                  >
                    {t("composerContext.usageRetry")}
                  </button>
                )}
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, fontSize: 11, fontFamily: "var(--font-mono)" }}>
                <div style={{ minWidth: 0 }}>
                  <h4 style={sectionTitleStyle}>{t("appShell.sectionSessionInfo")}</h4>
                  {sessionStats.sessionName ? statRow(t("appShell.statName"), sessionStats.sessionName) : null}
                  {statRow(t("appShell.statFile"), sessionStats.sessionFile ?? t("appShell.inMemory"), "file", sessionStats.sessionFile)}
                  {statRow(t("appShell.statId"), sessionStats.sessionId, "id", sessionStats.sessionId)}
                </div>
                <div style={{ minWidth: 0 }}>
                  <h4 style={sectionTitleStyle}>{t("appShell.sectionMessages")}</h4>
                  {statRow(t("appShell.statUser"), count(messages.user))}
                  {statRow(t("appShell.statAssistant"), count(messages.assistant))}
                  {statRow(t("appShell.statToolCalls"), count(messages.toolCalls))}
                  {statRow(t("appShell.statToolResults"), count(messages.toolResults))}
                  {statRow(t("appShell.statTotal"), count(messages.total))}
                </div>
                <div style={{ minWidth: 0 }}>
                  <h4 style={sectionTitleStyle}>{t("appShell.sectionTokens")}</h4>
                  {statRow(t("appShell.statInput"), count(sums.input))}
                  {statRow(t("appShell.statOutput"), count(sums.output))}
                  {sums.cacheRead > 0 ? statRow(t("appShell.statCacheRead"), count(sums.cacheRead)) : null}
                  {sums.cacheWrite > 0 ? statRow(t("appShell.statCacheWrite"), count(sums.cacheWrite)) : null}
                  {statRow(t("appShell.statTotal"), count(sums.total))}
                  {cacheHitRate !== null ? statRow(t("appShell.statCacheRate"), formatPercent(cacheHitRate)) : null}
                  {costStr ? statRow(t("appShell.statCost"), costStr) : null}
                  {whole ? shareRow(t("composerContext.usageSubagents"), whole.artifacts) : null}
                  {whole ? shareRow(t("composerContext.usageInherited"), whole.inherited) : null}
                  {whole && !whole.complete ? (
                    <div style={{ color: "var(--text-dim)" }}>{t("composerContext.usageIncomplete")}</div>
                  ) : null}
                </div>
              </div>
            </div>
          )}
        </div>
  );
}
