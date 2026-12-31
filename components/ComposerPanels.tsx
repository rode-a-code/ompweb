"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { Check, Copy, Loader2 } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { SubagentInfo } from "@/hooks/useAgentSession";
import type { GenerationSpeedInfo, SessionStatsInfo, TodoPhase } from "@/lib/pi-types";
import type { SessionWakeup } from "@/lib/types";
import { formatCompactNumber, formatPercent, getCacheHitRate } from "@/lib/format";
import { isRecord } from "@/lib/type-guards";
import type { SessionUsage, SessionUsageSums } from "@/lib/session-usage";
import { copyText } from "@/lib/clipboard";
import { formatCost } from "@/lib/subagent-format";
import { workSummary } from "@/lib/work-summary";
import { BtwPanel, type BtwPanelProps } from "./BtwPanel";
import { WorkRow, useWorkRowVisible } from "./WorkPanel";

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

/** Session panels attached to the composer, pinned above the chat input: the active side question (`/btw`) and below it the
 * one work row (`WorkRow`: the tasks, subagents and wake-ups, opening the in-chat work popover). The row is 34 px in every
 * state and never comes or goes at a run's start or end: only without a task, a subagent and a wake-up, and on a phone while
 * the keyboard is up (`useWorkRowVisible`), which is when ChatWindow shows the lone chevron and keeps its own status bar. */
export function ComposerPanels({ todoPhases, subagents, btw = null, runActive = false, runStartedAt, still = false, liveStatus = null, wakeups, wakeupsPaused = false, onMinimize, onShowGoal, panelOpen = false, onTogglePanel, onRowKeyDown, rowRef }: {
  todoPhases: TodoPhase[];
  subagents: SubagentInfo[];
  /** Pending wake-ups, soonest first. */
  wakeups?: SessionWakeup[];
  /** Agent tools are off, so pending wake-ups are paused. */
  wakeupsPaused?: boolean;
  btw?: BtwPanelProps | null;
  /** A run of this session is on: with a task in progress and no subagent, the row shows the run on that task. */
  runActive?: boolean;
  /** The run status line's clock start; null while a run has no known start, absent without a run status line. */
  runStartedAt?: number | null;
  /** The saved copy is on screen: what it says runs may have ended, so nothing in the row moves. */
  still?: boolean;
  /** A live status that is not a run (compacting, a shell command): it sits in the row instead of its text (#245). When the
   * row is not shown (none to show, or the phone's keyboard is up) the caller keeps the composer's own status bar. */
  liveStatus?: string | null;
  /** Hides the composer: the chevron sits at the row's right end; the caller places it when there is no row. */
  onMinimize?: () => void;
  /** Set while the goal bar is collapsed: its icon sits left of the minimize button. */
  onShowGoal?: () => void;
  /** The in-chat work popover is open. */
  panelOpen?: boolean;
  /** Opens or closes the in-chat work popover. */
  onTogglePanel?: () => void;
  /** Escape on the row while the popover is open (the row button's key handler). */
  onRowKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
  /** The row button, for returning focus when the popover closes. */
  rowRef?: RefObject<HTMLButtonElement | null>;
}) {
  const row = useWorkRowVisible(todoPhases, subagents, panelOpen, wakeups);
  const summary = useMemo(() => workSummary(todoPhases, subagents, runActive), [todoPhases, subagents, runActive]);
  if (!row.visible && !btw) return null;
  return (
    // The track may shrink to nothing: with an automatic one the row's nowrap live status would widen the track past the
    // phone, pushing the overlaid header controls off-screen (the row ellipsizes its status instead).
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 6, marginBottom: 8 }}>
      {btw && <BtwPanel key={btw.record.id} {...btw} />}
      {row.visible && (
        <WorkRow
          summary={summary}
          wakeups={wakeups}
          wakeupsPaused={wakeupsPaused}
          still={still}
          isMobile={row.isMobile}
          liveStatus={liveStatus}
          onMinimize={onMinimize}
          onShowGoal={onShowGoal}
          panelOpen={panelOpen}
          onTogglePanel={onTogglePanel}
          onRowKeyDown={onRowKeyDown}
          rowRef={rowRef}
          runStartedAt={runStartedAt}
        />
      )}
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
