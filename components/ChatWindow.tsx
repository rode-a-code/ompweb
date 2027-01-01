"use client";
import { sendAgentCommand } from "@/lib/agent-client";
import { FOCUS_COMPOSER_EVENT, OPEN_MODEL_PICKER_EVENT, registerAbortHandler } from "@/hooks/useKeyboardShortcuts";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ChevronsDown, ChevronUp, Loader2, Paperclip, Square } from "lucide-react";
import type { AgentMessage, SessionInfo, SessionTreeNode, SessionWakeup, ToolResultMessage, UiCustomFrame } from "@/lib/types";
import { translate, useI18n } from "@/lib/i18n";
import { formatApiError, type ApiErrorPayload } from "@/lib/i18n/api-error";
import { isRecord } from "@/lib/type-guards";
import { assignTurnKeys, collectToolResults, isPrelude, isUnfinishedTurn, planMessageReveal, planTranscriptRows, planTurnFold, planTurnSegments, splitTurns, type TranscriptRow, type Turn, type TurnKey } from "@/lib/chat-transcript-plan";
import { currentRunStart, INITIAL_FOLD_STATE, nextFoldState, sendingSince, withLiveMessages } from "@/lib/chat-run";
import { turnStartsOpen, type ProcessDetails } from "@/lib/process-details-pref";
import { resolveForkTargets, type ForkTarget } from "@/lib/chat-fork";
import { segmentKeys, TurnView, type TurnContext } from "./ChatWindow-turn";
import { useAttachmentOverlay } from "./ChatWindow-attachment-overlay";
import { ChatLiveTail, type RunStatus } from "./ChatWindow-live-tail";
import { HeldMessageView } from "./MessageView";
import { ChatInput, type ChatInputHandle } from "./ChatInput";
import { GoalIconButton } from "./ChatInput-banners";
import { SelectionMenu, buildQuotedDraft } from "./SelectionMenu";
import { ExtensionDialog } from "./ExtensionDialog";
import { SubagentTranscript } from "./SubagentTranscript";
import { PromptTimeline } from "./PromptTimeline";
import { useMessageRefs } from "@/hooks/useMessageRefs";
import { usePromptTimeline } from "@/hooks/usePromptTimeline";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { ComposerPanels, transcriptMinHeight } from "./ComposerPanels";
import { WorkPanelBody, WorkPopover, useWorkRowVisible, type WakeupAction, type WorkPanelBodyProps } from "./WorkPanel";
import { hasWork, mergeWakeupAnswer, viewWakeups, workSummary, type WakeupOverride } from "@/lib/work-summary";
import { useSessionListRow, useWakeupsPaused } from "@/hooks/useSessionList";
import { CacheStatusBanner } from "./CacheStatusBanner";
import { SessionLoadProgressText } from "./SessionLoadProgressText";
import { formatBytes } from "./HostResources";
import { retryOutboxNow } from "@/lib/event-stream";
import { useSessionLoadProgress } from "@/lib/session-load-progress";
import { BtwHistoryDialog, type BtwPanelProps } from "./BtwPanel";
import OmpWebLogo from "./OmpWebLogo";
import { CHAT_COLUMN_MAX_WIDTH, MINIMAP_WIDTH } from "@/lib/chat-layout";
import { promptCacheInfo } from "@/lib/prompt-cache";
import { notificationLevelForSession } from "@/lib/notification-level-store";
import type { MarkedPlace } from "@/lib/workspace-mark";
import { WorkspaceState } from "./AppShell-layout";
import { useAgentSession, type AgentPhase, type NoticeItem, type SubagentInfo } from "@/hooks/useAgentSession";
import { useArrivingQueued } from "@/hooks/useArrivingQueued";
import { useAudio } from "@/hooks/useAudio";
import { useChatSearchHighlights } from "@/hooks/useChatSearchHighlights";
import type { SearchMatchTarget } from "./SessionSearchMatches";
import { useSpeechSynthesis, SpeechSynthesisProvider } from "@/hooks/useSpeechSynthesis";
import { GithubRepoContext } from "@/lib/github-refs";
import { useDragDrop } from "@/hooks/useDragDrop";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useSoftKeyboardOpen } from "@/hooks/useSoftKeyboardOpen";
import { useModalDialog } from "@/hooks/useModalDialog";
import type { SessionStatsInfo, GenerationSpeedInfo } from "@/lib/pi-types";
import { collectShownImageGallery, type ShownImageGalleryItem } from "@/lib/shown-images";
import type { ProviderUsageContext } from "@/lib/provider-usage-types";
import { normalizeCustomPanelLines, parseAnsiLine } from "@/lib/ansi";
import { resolveAvailableThinkingLevels } from "@/lib/thinking-levels";
import { asBracketedPaste, toTerminalKeyData } from "@/lib/terminal-input";
import { AgentLinkContext, agentLinkTarget } from "@/lib/agent-links";
import {
  captureScrollDistance,
  getNextVisibleCount,
  INITIAL_VISIBLE_COUNT,
  restoreScrollTop,
  VISIBLE_PAGE_SIZE,
} from "@/lib/chat-lazy-load";
import { getDraftSummary, type ChatDraft } from "@/lib/draft-store";
import { isLinkUp, type HostStatus } from "@/lib/hosts/host";
import { newChatDraftKey } from "@/lib/project-ordering";
import { WorkspaceFileContext } from "@/lib/workspace-file-context";
import type { WorkspaceFileSource } from "@/lib/workspace-types";
import { getFileName } from "@/lib/file-paths";

interface Props {
  session: SessionInfo | null;
  selectedSubagentId?: string;
  /** Full-page Settings lies over the chat: it stays mounted and streaming, but takes no keys. */
  covered?: boolean;
  onSelectSubagent: (agent: SubagentInfo | null) => void;
  onSubagentsChange?: (agents: SubagentInfo[]) => void;
  newSessionCwd: string | null;
  /** Host a fresh chat starts on (this machine when absent). */
  newSessionHostId?: string;
  newSessionCreationId?: string;
  newSessionPoolId?: string;
  newSessionProjectId?: string;
  newSessionInitialization?: string;
  onNewSessionInitialization?: (body: string) => void;
  /** The chat's host from the `hosts` channel: the source of truth until a
   *  `host_status` frame reports a change, and for a chat opened mid-outage. */
  hostStatus?: HostStatus;
  hostLabel?: string;
  newSessionWorkspace?: ReactNode;
  toolCallsDefaultCollapsed?: boolean;
  /** UI `hideToolActivity`: fold a running turn's tool calls into one row. */
  hideToolActivity?: boolean;
  /** UI `neverFoldActivity`: render every turn flat, no Process details rows. */
  neverFoldActivity?: boolean;
  /** UI `showToolCallsUnfolded`: tool call rows stay out of Process details. */
  showToolCallsUnfolded?: boolean;
  /** UI "Process details": how much of its process a turn shows, the running one included, until the reader clicks. */
  processDetails?: ProcessDetails;
  /** "Expand thinking blocks by default": open each thinking block on mount. */
  expandThinkingByDefault?: boolean;
  /** omp `hideThinkingBlock`: omit thinking from the transcript. */
  hideThinkingBlock?: boolean;
  /** Global omp default (`advisor.enabled`): brand-new chats start with Advisor on when true. */
  advisorDefault?: boolean;
  onAgentEnd?: () => void;
  onSessionCreated?: (session: SessionInfo) => void;
  onSessionForked?: (newSessionId: string) => void;
  onSessionMoved?: (oldId: string, newId: string) => void;
  /** The session's first load found it gone (404). */
  onSessionGone?: (sessionId: string) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  sessionInfoContainer?: HTMLDivElement | null;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSystemPromptLoaderChange?: (loader: (() => Promise<void>) | null) => void;
  onSessionStatsChange?: (stats: SessionStatsInfo | null) => void;
  /** Shown images parsed from the loaded transcript (newest first); the gallery fetches full history when opened. */
  onShownImagesChange?: (images: ShownImageGalleryItem[] | null) => void;
  onSessionStatsPanelOpen?: () => void;
  onProviderUsageContextChange?: (context: ProviderUsageContext | null) => void;
  onOpenFile?: (filePath: string, name: string, source: WorkspaceFileSource) => void;
  /** Handles the open_url host tool; returns the result text for the agent. */
  onOpenUrl?: (url: string) => string;
  onGenerationSpeedChange?: (speed: GenerationSpeedInfo | null) => void;
  /** Open Settings → API Keys & Providers (from the model picker). */
  onOpenProviders?: () => void;
  /** The sidebar search query: its hits are highlighted ("" for none). */
  searchQuery?: string;
  /** A hit picked in the sidebar for this session: scrolled to and marked current. */
  searchTarget?: SearchMatchTarget | null;
  /** The target was used; the owner drops it so a later remount does not jump again. */
  onSearchTargetHandled?: () => void;
  /** Where the right panel shows the Activity tab's content; null while that tab is not on screen. */
  activityHost?: HTMLElement | null;
  /** Escape in the Activity tab goes here first, where the panel is a dialog that would close on it. */
  activityEscapeRef?: React.RefObject<(() => boolean) | null>;
  /** Reports the open work popover's close function, null when it closed or the chat unmounted (the browser's Back closes it on phones). */
  onWorkPanelChange?: (close: (() => void) | null) => void;
}

function phaseLabel(phase: AgentPhase): string {
  if (phase?.kind === "running_tools") {
    const names = phase.tools.map((tool) => tool.name);
    if (names.length === 0) return translate("chatWindow.runningTool");
    if (names.length <= 3) return translate("chatWindow.runningNamed", { names: names.join(", ") });
    return translate("chatWindow.runningNamedMore", { names: names.slice(0, 2).join(", "), more: names.length - 2 });
  }
  if (phase?.kind === "waiting_model") return translate("chatWindow.waitingModel");
  if (phase?.kind === "running_command") return translate("chatWindow.runningCommand");
  return translate("chatWindow.thinking");
}

/** A tool call's one-line subject, for the status line. */
function toolSubject(messages: AgentMessage[], toolCallId: string): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const call = message.content.find((block) => block.type === "toolCall" && block.toolCallId === toolCallId);
    if (call?.type !== "toolCall") continue;
    const input = call.input as Record<string, unknown> | undefined;
    const subject = [input?.command, input?.path, input?.file_path, input?.pattern, input?.url].find((value) => typeof value === "string" && value.trim());
    return typeof subject === "string" ? subject.trim().split("\n")[0].slice(0, 200) : null;
  }
  return null;
}

/** What the run is doing, in one line: a running tool, the streaming block, else the phase. */
function runLabel(phase: AgentPhase, streaming: AgentMessage | null, messages: AgentMessage[]): string {
  if (phase?.kind === "running_tools" && phase.tools.length === 1) {
    const [tool] = phase.tools;
    const detail = toolSubject(messages, tool.id);
    if (detail) return translate("chatWindow.runningToolDetail", { name: tool.name, detail });
  }
  if (phase?.kind !== "running_tools" && streaming?.role === "assistant" && Array.isArray(streaming.content)) {
    const block = streaming.content.at(-1);
    if (block?.type === "text" && block.text.trim()) return translate("chatWindow.writing");
    if (block?.type === "thinking") return translate("chatWindow.thinking");
    if (block?.type === "toolCall") return translate("chatWindow.runningNamed", { names: block.toolName });
  }
  return phaseLabel(phase);
}

/** A finished message omp never saves must not hold the run open. */
const UNSAVED_SETTLE_MS = 5_000;

function hasSelectionIn(element: HTMLElement | null): boolean {
  const selection = window.getSelection();
  return !!element && !!selection && !selection.isCollapsed && !!selection.anchorNode && element.contains(selection.anchorNode);
}

const CHAT_COLUMN_PADDING = 16;
// Symmetric centering halves maxWidth reduction across both sides; compensate
// so the right clearance (padding + half-reduction) equals the minimap width.
const MINIMAP_CLEARANCE = 2 * (MINIMAP_WIDTH - CHAT_COLUMN_PADDING);
const CHAT_COLUMN_MAX_WIDTH_DESKTOP = `min(${CHAT_COLUMN_MAX_WIDTH}px, calc(100% - ${MINIMAP_CLEARANCE}px))`;
// Trigger the next history page while the sentinel is still this far below
// the top edge, so a normal upward scroll seamlessly continues into the newly
// loaded messages. Triggering only at the very top made the load invisible:
// the restore anchored the viewport to the old content, so the user parked on
// the banner and the load looked like a no-op.
const LOAD_MORE_ROOT_MARGIN = "400px 0px 0px 0px";

function getUserInputText(message: AgentMessage): string | null {
  if (message.role !== "user" || message.origin) return null;
  if (typeof message.content === "string") {
    const text = message.content.trim();
    return text.length > 0 ? text : null;
  }
  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text.length > 0 ? text : null;
}

/** ArrowUp history: the newest non-origin user texts, at most 50. Origin messages (wake-ups, other sessions, GitHub) are not the user's typing. */
export function buildInputHistory(messages: AgentMessage[]): string[] {
  const seen = new Set<string>();
  const history: string[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const text = getUserInputText(messages[i]);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    history.push(text);
    if (history.length >= 50) break;
  }
  return history.reverse();
}

function parseWakeupList(value: unknown): SessionWakeup[] | null {
  if (!Array.isArray(value)) return null;
  const wakeups: SessionWakeup[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !Number.isFinite(entry.dueAt) || !Number.isFinite(entry.createdAt) || typeof entry.note !== "string") return null;
    wakeups.push({ id: entry.id, dueAt: entry.dueAt as number, createdAt: entry.createdAt as number, note: entry.note });
  }
  return wakeups;
}

/** POST one wake-up action; a refusal carries the server's translated error, success the pending list from the answer. */
export async function postWakeupAction(sessionId: string, wakeupId: string, action: "now" | "cancel"): Promise<{ ok: true; wakeups: SessionWakeup[] } | { ok: false; error: string }> {
  try {
    const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/wakeups`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: wakeupId, action }),
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) return { ok: false, error: formatApiError(isRecord(body) ? body as ApiErrorPayload : null) };
    const wakeups = parseWakeupList(isRecord(body) ? body.wakeups : undefined);
    if (!wakeups) return { ok: false, error: formatApiError(null) };
    return { ok: true, wakeups };
  } catch {
    return { ok: false, error: formatApiError(null) };
  }
}

/**
 * Text of the newest assistant reply for read-aloud. The live streaming
 * message wins when present; otherwise the last committed assistant row is
 * used, keyed by its entry id so the row's own speaker button lights up.
 */
function assistantSpeech(
  messages: AgentMessage[],
  entryIds: string[],
  streaming: Partial<AgentMessage> | null,
): { id: string; text: string } | null {
  const textOf = (content: unknown): string => {
    if (!Array.isArray(content)) return "";
    return content
      .filter((block: unknown): block is { type: "text"; text: string } => {
        if (!block || typeof block !== "object") return false;
        if (!("type" in block) || block.type !== "text") return false;
        return "text" in block && typeof block.text === "string";
      })
      .map((block) => block.text)
      .join("\n\n");
  };

  if (streaming && streaming.role === "assistant") {
    const text = textOf(streaming.content);
    if (text.trim()) {
      return { id: streaming.timestamp ? String(streaming.timestamp) : "msg", text };
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "assistant") continue;
    const text = textOf(message.content);
    if (!text.trim()) break;
    return { id: entryIds[i] ?? (message.timestamp ? String(message.timestamp) : "msg"), text };
  }
  return null;
}

// Retain the last successful value across welcome-screen remounts, not reloads.
let lastKnownOmpVersion: string | undefined;

export function OmpRuntimeVersion() {
  const { t } = useI18n();
  const [version, setVersion] = useState<string | null | undefined>(lastKnownOmpVersion);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/omp-version")
      .then((res) => {
        if (!res.ok) throw new Error(`Version lookup failed: HTTP ${res.status}`);
        return res.json();
      })
      .then((data: { version: string | null } | null) => {
        if (cancelled) return;
        // omp reports "omp/17.1.3"; show just the number next to the label.
        const nextVersion = typeof data?.version === "string" ? data.version.trim().replace(/^omp\//, "") : "";
        lastKnownOmpVersion = nextVersion || undefined;
        setVersion(nextVersion || null);
      })
      .catch(() => {
        if (cancelled) return;
        setVersion(lastKnownOmpVersion ?? null);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  return (
    <span aria-busy={version === undefined} style={{ fontSize: 11, color: "var(--text-muted)" }}>
      omp <span style={{ color: "var(--text)" }}>{version === undefined ? t("appShell.loading") : version ? `v${version}` : t("chatWindow.versionNotFound")}</span>
    </span>
  );
}

interface TranscriptProps {
  /** The saved transcript with the run's unsaved and streaming messages. */
  messages: AgentMessage[];
  entryIds: string[];
  /** The saved transcript alone: navigation, search and fork points index it. */
  saved: AgentMessage[];
  savedEntryIds: string[];
  turns: Turn[];
  turnKeys: TurnKey[];
  /** First turn of the run that is on; the turn count when none is. */
  runStart: number;
  /** Turns that start open: their run ended while the reader was elsewhere. */
  keptOpen: ReadonlySet<string>;
  /** Headers the reader opened or closed, by turn key. */
  openTurns: Record<string, boolean>;
  openRows: ReadonlySet<string>;
  /** UI "Process details": what a turn shows of its process until the reader clicks it. */
  processDetails: ProcessDetails;
  onToggleTurn: (turnKey: string, open: boolean) => void;
  onToggleActivity: (activityKey: string) => void;
  toolResults: Map<string, ToolResultMessage>;
  visibleRefIndexByMessage: Map<number, number>;
  messageRefs: React.RefObject<(HTMLDivElement | null)[]>;
  streaming: AgentMessage | null;
  tokensPerSecond: number | null;
  sessionBusy: boolean;
  isCompacting: boolean;
  isNew: boolean;
  forkingEntryId: string | null;
  editingEntryId: string | null;
  handleFork: (entryId: string, editPrompt: boolean, clone?: boolean) => void;
  handleEdit: (entryId: string, content: string) => Promise<boolean>;
  modelNames: Record<string, string>;
  messageCwd: string | undefined;
  onOpenFile?: (filePath: string) => void;
  sessionId: string | undefined;
  toolCallsDefaultCollapsed: boolean;
  /** Fold a running turn's tool calls; off shows the running turn flat. */
  hideToolActivity: boolean;
  neverFoldActivity: boolean;
  showToolCallsUnfolded: boolean;
  expandThinkingByDefault: boolean;
  hideThinkingBlock: boolean;
  visibleCount: number;
  /** While the reader is away from the end, the render window anchors its top so messages appended by a running
   *  agent cannot slide the viewed messages out of the window. */
  following: boolean;
  sentinelRef: React.RefObject<HTMLButtonElement | null>;
  handleLoadMoreClick: () => void;
}

/** The folds the reader chose themselves, by turn key and by activity row key, under the preference they were made under. */
interface FoldOverrides { preference: ProcessDetails; turns: Record<string, boolean>; rows: ReadonlySet<string> }

/**
 * The reader's own folds: a header they opened or closed, an activity row they opened, the running turn they closed
 * from its status row. A choice outlasts the run it was made in, since a turn keeps its key when it finishes, but not a
 * change of the "Process details" preference: every turn then follows that, until it is clicked again.
 */
export function useFoldOverrides(preference: ProcessDetails) {
  const [stored, setStored] = useState<FoldOverrides>(() => ({ preference, turns: {}, rows: new Set() }));
  const overrides = stored.preference === preference ? stored : { preference, turns: {}, rows: new Set<string>() };
  if (overrides !== stored) setStored(overrides);
  const toggleTurn = useCallback((turnKey: string, open: boolean) => setStored((previous) => ({ ...previous, turns: { ...previous.turns, [turnKey]: open } })), []);
  const toggleActivity = useCallback((activityKey: string) => setStored((previous) => {
    const rows = new Set(previous.rows);
    if (!rows.delete(activityKey)) rows.add(activityKey);
    return { ...previous, rows };
  }), []);
  const setTurns = useCallback((turnKeys: readonly string[], open: boolean) => setStored((previous) => {
    const turns = { ...previous.turns };
    for (const key of turnKeys) turns[key] = open;
    return { ...previous, turns };
  }), []);
  return { openTurns: overrides.turns, openRows: overrides.rows, toggleTurn, toggleActivity, setTurns };
}

/**
 * The transcript, one TurnView per row. Each turn is memoized, so a token streaming into the last one does not re-run
 * the grouping and splitting of the whole history.
 */
const Transcript = memo(function Transcript({
  messages, entryIds, saved, savedEntryIds, turns, turnKeys, runStart, keptOpen, openTurns, openRows, processDetails, onToggleTurn, onToggleActivity,
  toolResults, visibleRefIndexByMessage, messageRefs, streaming, tokensPerSecond, sessionBusy, isCompacting, isNew, forkingEntryId, editingEntryId,
  handleFork, handleEdit, modelNames, messageCwd, onOpenFile, sessionId, toolCallsDefaultCollapsed, hideToolActivity, neverFoldActivity,
  showToolCallsUnfolded, expandThinkingByDefault, hideThinkingBlock, visibleCount, following, sentinelRef, handleLoadMoreClick,
}: TranscriptProps) {
  const { t } = useI18n();
  const refByMessage = useMemo(() => {
    const map = new Map<AgentMessage, { index: number; ref: number }>();
    saved.forEach((message, index) => {
      const ref = visibleRefIndexByMessage.get(index);
      if (ref !== undefined) map.set(message, { index, ref });
    });
    return map;
  }, [saved, visibleRefIndexByMessage]);
  // omp's `branch` command accepts a user entry only; see lib/chat-fork.ts.
  const forkByMessage = useMemo(() => {
    const map = new Map<AgentMessage, ForkTarget>();
    resolveForkTargets(saved, savedEntryIds).forEach((target, index) => {
      if (target) map.set(saved[index], target);
    });
    return map;
  }, [saved, savedEntryIds]);
  const ctx = useMemo<TurnContext>(() => ({
    modelNames, cwd: messageCwd, onOpenFile, sessionId, toolCallsDefaultCollapsed, expandThinkingByDefault, hideThinking: hideThinkingBlock,
    showToolCalls: showToolCallsUnfolded, hideToolActivity, neverFold: neverFoldActivity, isNew, sessionBusy, isCompacting, forkingEntryId,
    editingEntryId, handleFork, handleEdit, refByMessage, forkByMessage, messageRefs, onToggleTurn, onToggleActivity,
  }), [modelNames, messageCwd, onOpenFile, sessionId, toolCallsDefaultCollapsed, expandThinkingByDefault, hideThinkingBlock, showToolCallsUnfolded,
    hideToolActivity, neverFoldActivity, isNew, sessionBusy, isCompacting, forkingEntryId, editingEntryId, handleFork, handleEdit, refByMessage,
    forkByMessage, messageRefs, onToggleTurn, onToggleActivity]);

  // Rows are plain descriptors: history outside the window allocates no elements.
  const rows = useMemo(() => planTranscriptRows(messages, turns, neverFoldActivity), [messages, turns, neverFoldActivity]);

  // Anchor the render window while the user is reading history: the plain end-anchored window (total - visibleCount)
  // slides forward as a running agent appends rows, pushing the viewed ones out with no scroll correction. Following
  // again re-engages the end anchor.
  const anchorStartRef = useRef<{ index: number; id: string | null } | null>(null);
  const { startIndex, hasMore } = useMemo(() => {
    // The first saved entry of a row: what names the same row when the list around it changes.
    const rowEntryId = (row: TranscriptRow | undefined): string | null => {
      for (let index = row?.start ?? 0; row && index < row.end; index++) {
        if (entryIds[index]) return entryIds[index];
      }
      return null;
    };
    const endAnchored = Math.max(0, rows.length - visibleCount);
    const anchor = anchorStartRef.current;
    if (following || anchor === null) {
      anchorStartRef.current = { index: endAnchored, id: rowEntryId(rows[endAnchored]) };
      return { startIndex: endAnchored, hasMore: endAnchored > 0 };
    }
    // Rows gained above the anchor (the earlier history) move it with its own row, and show one page of them above it;
    // the index alone would name another row.
    const moved = rowEntryId(rows[anchor.index]) === anchor.id ? anchor.index
      : anchor.id === null ? -1 : rows.findIndex((row) => rowEntryId(row) === anchor.id);
    const target = moved < 0 ? anchor.index : moved > anchor.index ? Math.max(0, moved - VISIBLE_PAGE_SIZE) : moved;
    const anchored = Math.min(target, endAnchored);
    anchorStartRef.current = { index: anchored, id: rowEntryId(rows[anchored]) };
    return { startIndex: anchored, hasMore: anchored > 0 };
  }, [entryIds, rows, visibleCount, following]);

  const streamingIndex = streaming ? messages.lastIndexOf(streaming) : -1;
  return (
    <>
      {hasMore && (
        <button
          ref={sentinelRef}
          type="button"
          onClick={handleLoadMoreClick}
          className="py-3 w-full text-center text-xs text-text-muted hover:text-text transition-colors cursor-pointer"
        >
          {t("chatWindow.scrollUpToLoad", { count: startIndex })}
        </button>
      )}
      {rows.slice(startIndex).map((row) => {
        const turn = turns[row.turn];
        const turnKey = turnKeys[row.turn].key;
        const override = openTurns[turnKey];
        const live = row.turn >= runStart;
        const writing = streamingIndex >= turn.start && streamingIndex < turn.end;
        return (
          <TurnView
            key={row.start === turn.start && row.end === turn.end ? turnKey : `${turnKey}:${row.start - turn.start}`}
            ctx={ctx}
            messages={messages}
            entryIds={entryIds}
            toolResults={toolResults}
            turn={turn}
            start={row.start}
            end={row.end}
            turnKey={turnKey}
            live={live}
            open={override ?? turnStartsOpen(processDetails, live, keptOpen.has(turnKey))}
            opened={override === true}
            openActivity={openRows.size === 0 ? "" : [...openRows].filter((key) => key.startsWith(`${turnKey}/`)).join("\n")}
            streaming={writing ? streaming : null}
            tokensPerSecond={writing ? tokensPerSecond : undefined}
          />
        );
      })}
    </>
  );
});

export function ChatWindow({ session, selectedSubagentId, onSelectSubagent, onSubagentsChange, newSessionCwd, newSessionHostId, newSessionCreationId, newSessionPoolId, newSessionProjectId, newSessionInitialization, onNewSessionInitialization, hostStatus: channelHostStatus, hostLabel, newSessionWorkspace, toolCallsDefaultCollapsed = true, hideToolActivity = true, neverFoldActivity = false, showToolCallsUnfolded = false, processDetails = "auto", expandThinkingByDefault = false, hideThinkingBlock = false, advisorDefault = false, onAgentEnd, onSessionCreated, onSessionForked, onSessionMoved, onSessionGone, modelsRefreshKey, chatInputRef, sessionInfoContainer, onBranchDataChange, onSystemPromptChange, onSystemPromptLoaderChange, onSessionStatsChange, onShownImagesChange, onSessionStatsPanelOpen, onProviderUsageContextChange, onGenerationSpeedChange, onOpenFile: onOpenWorkspaceFile, onOpenUrl, onOpenProviders, searchQuery = "", searchTarget = null, onSearchTargetHandled, covered = false, activityHost = null, activityEscapeRef, onWorkPanelChange }: Props) {
  const { t, tn } = useI18n();
  const fileSource = useMemo<WorkspaceFileSource>(() => ({
    hostId: session?.hostId ?? newSessionHostId ?? "local",
    cwd: session?.cwd ?? newSessionCwd, sessionId: session?.id ?? null,
  }), [session?.hostId, session?.cwd, session?.id, newSessionHostId, newSessionCwd]);
  const onOpenFile = useMemo(() => onOpenWorkspaceFile
    ? (filePath: string) => onOpenWorkspaceFile(filePath, getFileName(filePath), fileSource)
    : undefined, [onOpenWorkspaceFile, fileSource]);
  const { playDoneSound, unlockAudio } = useAudio();
  const isMobile = useIsMobile();
  const reducedMotion = usePrefersReducedMotion();
  // Phone keyboard up: the transcript keeps the room, so the composer sheds its
  // minimize chevron and the work row (see ComposerPanels).
  const softKeyboardOpen = useSoftKeyboardOpen().open && isMobile;
  const internalChatInputRef = useRef<ChatInputHandle | null>(null);
  const composerRef = chatInputRef ?? internalChatInputRef;
  const [composerIdentityMove, setComposerIdentityMove] = useState<{ from: string; to: string; sourceDraft?: ChatDraft }>();
  const handleSessionMoved = useCallback((oldId: string, newId: string, sourceDraft?: ChatDraft) => {
    if (!onSessionMoved) return;
    // A confirmed Edit changes this conversation's owner, not its composer.
    // Keep pending reads, capture and transcription alive while rekeying drafts.
    // Queue HTTP responses can settle before React commits the new draft key.
    composerRef.current?.retargetPendingRecovery(oldId, newId);
    setComposerIdentityMove({ from: oldId, to: newId, sourceDraft });
    onSessionMoved(oldId, newId);
  }, [composerRef, onSessionMoved]);

  // Wrap onAgentEnd to play the completion sound. This is more reliable than
  // wrapping handleAgentEventRef because useAgentSession overwrites that ref
  // on every render (it syncs the latest callback), which would blow away an
  // externally-installed wrapper after the first re-render. playDoneSound
  // checks the sound preference itself.
  const playDoneSoundRef = useRef(playDoneSound);
  playDoneSoundRef.current = playDoneSound;
  // The completion sound follows the session's effective notification level
  // (session, else workspace): off and attention keep it silent.
  const completionPlaceRef = useRef<{ id: string | null; place: MarkedPlace }>({ id: null, place: {} });
  completionPlaceRef.current = {
    id: session?.id ?? null,
    place: session ?? { hostId: newSessionHostId, cwd: newSessionCwd ?? undefined, poolId: newSessionPoolId, projectId: newSessionProjectId },
  };
  const tts = useSpeechSynthesis();
  const ttsRef = useRef(tts);
  useEffect(() => {
    ttsRef.current = tts;
  }, [tts]);
  // omp calls onAgentEnd in the same tick as the state update that commits the
  // finished reply, so reading the transcript here would still see the previous
  // one. Flag it instead and speak from the render that carries it.
  const autoplayPendingRef = useRef(false);

  const wrappedOnAgentEnd = useCallback(() => {
    const { id, place } = completionPlaceRef.current;
    const level = notificationLevelForSession(id, place);
    if (level === null || level === "all") playDoneSoundRef.current();
    if (ttsRef.current.autoPlayEnabled) autoplayPendingRef.current = true;
    onAgentEnd?.();
  }, [onAgentEnd]);

  const {
    data, loading, error, cacheState, cachedAt, viewLeafId, messages, entryIds, showPreCompactionHistory, historyViewLoad, streamState,
    agentRunning, bashRunning, pendingBash, deferredBash, modelNames, modelList, modelsLoading, modelError, modelThinkingLevels, modelThinkingLevelMaps, configuredThinkingLevel, observedThinkingLevel, thinkingLevelDisabled, fastModeEnabled, fastModeActive, slowModeSupported, slowModeEnabled, slowModeScope, usageLimit, scheduledPrompt,
    externalRunActive,
    toolPreset, sessionToolPreset,
    liveModelMeta,
    retryInfo, contextUsage, forkingEntryId, editingEntryId,
    isCompacting, compactResult, tokensPerSecond, displayModel: displayModelValue, sessionStats,
    slashCommands, slashCommandsLoading, queuedMessages, advisorActive, advisorEnabled, handleAdvisorChange,
    notices, dismissNotice, extensionDialog, extensionCustomUi, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput,
    isAutoModelSelection,
    agentPhase, goalControls, activePlan,
    liveToolResults,
    subagents, subagentEvents, subagentTranscriptVersions, activeSubagentCount, currentTodoPhase, todoPhases,
    isNew, hostStatus: frameHostStatus,
    sessionIdRef, scrollContainerRef, historyScrollDistanceRef, follow, liveStateKnown, runAttached,
    handleSend, handleAbort, handleFork, handleEdit, handleModelChange, retrySession,
    handleSteer, handleFollowUp, handleAbortCompaction, handleCompact,
    heldMessages, deleteHeldMessage, retryHeldMessage,
    removeQueuedMessage, promoteQueuedToSteer,
    handleBuiltinSlashCommand, togglePreCompactionHistory,
    handleThinkingLevelChange, handleFastModeChange, handleSlowModeChange, handleCycleModel, handleCycleThinkingLevel, handleAbortRetry, cancelScheduledPrompt, sendScheduledPromptNow, loadSlashCommands,
    handleToolPresetChange,
    btw, askBtw,
    resolveUploadHost,
  } = useAgentSession({
    session, newSessionCwd, newSessionHostId, newSessionCreationId, newSessionPoolId, newSessionProjectId, newSessionInitialization, onNewSessionInitialization, advisorDefault, onAgentEnd: wrappedOnAgentEnd, onSessionCreated, onSessionForked, onSessionMoved: handleSessionMoved,
    modelsRefreshKey, chatInputRef: composerRef, onBranchDataChange, onSystemPromptChange, onSystemPromptLoaderChange, onSessionStatsPanelOpen,
    onOpenFile: onOpenWorkspaceFile, onOpenUrl,
    onSessionGone,
  });
  if (sessionIdRef.current) completionPlaceRef.current.id = sessionIdRef.current;
  useEffect(() => {
    if (!autoplayPendingRef.current) return;
    // A finished reply is about to become its saved row: speak that one, so the
    // row's own speaker button shows it playing and can stop it.
    if (!streamState.isStreaming && streamState.unsaved.length > 0 && streamState.settled !== streamState.unsaved) return;
    autoplayPendingRef.current = false;
    const speech = assistantSpeech(messages, entryIds, streamState.streamingMessage);
    if (speech) ttsRef.current.speak(speech.id, speech.text);
  }, [messages, entryIds, streamState, agentRunning]);
  const sessionBusy = agentRunning || bashRunning;
  const modelCapacity = useMemo(() => {
    if (!displayModelValue) return null;
    const model = modelList.find((entry) => entry.provider === displayModelValue.provider && entry.id === displayModelValue.modelId);
    if (!model || (!model.contextWindow && !model.maxTokens)) return null;
    return { contextWindow: model.contextWindow, maxTokens: model.maxTokens };
  }, [displayModelValue, modelList]);
  // Whether the next message reads the provider's prompt cache. Nothing to tell while the context is rewritten,
  // from an offline copy, or beside a subagent's transcript.
  const promptCache = useMemo(() => {
    if (isCompacting || cacheState === "stale" || selectedSubagentId || !displayModelValue) return null;
    const { provider, modelId } = displayModelValue;
    const info = promptCacheInfo(messages, { provider, modelId }, contextUsage?.tokens ?? null);
    if (!info) return null;
    const modelName = modelList.find((entry) => entry.provider === provider && entry.id === modelId)?.name
      ?? modelNames[`${provider}:${modelId}`]
      ?? modelId;
    return { info, modelName };
    // The model's identity, not the wrapper object a streaming frame re-creates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, displayModelValue?.provider, displayModelValue?.modelId, contextUsage?.tokens, modelList, modelNames, isCompacting, cacheState === "stale", selectedSubagentId]);

  const providerUsageContext = useMemo<ProviderUsageContext | null>(
    () => displayModelValue ? { provider: displayModelValue.provider, modelId: displayModelValue.modelId } : null,
    // Deps are the primitive identity of the model — a new wrapper object
    // per streaming frame must not re-create the context.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [displayModelValue?.provider, displayModelValue?.modelId],
  );
  useEffect(() => {
    onProviderUsageContextChange?.(providerUsageContext);
    return () => onProviderUsageContextChange?.(null);
  }, [onProviderUsageContextChange, providerUsageContext]);
  const [generationSpeed, setGenerationSpeed] = useState<GenerationSpeedInfo | null>(null);
  const speedSamplesRef = useRef<number[]>([]);
  // Source of truth is omp's own get_state.tokensPerSecond (polled by the
  // session hook), not a client-side char-count estimate. Distinct reported
  // values feed the rolling AVG; repeated polls of the same value are ignored.
  const lastPublishedSpeedRef = useRef<number | null>(null);
  useEffect(() => {
    if (tokensPerSecond === null || !Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) {
      // Clear the live value; the session average remains visible.
      if (lastPublishedSpeedRef.current !== null) {
        lastPublishedSpeedRef.current = null;
        setGenerationSpeed((previous) => previous ? { ...previous, current: null } : previous);
      }
      return;
    }
    const quantized = Math.round(tokensPerSecond * 10) / 10;
    if (quantized === lastPublishedSpeedRef.current) return;
    lastPublishedSpeedRef.current = quantized;
    const samples = [...speedSamplesRef.current, quantized].slice(-32);
    speedSamplesRef.current = samples;
    setGenerationSpeed({
      current: quantized,
      average: samples.reduce((sum, sample) => sum + sample, 0) / samples.length,
    });
  }, [tokensPerSecond]);
  // Rehydrate the session average from on-disk history after a reload: the
  // per-message generation speed is derivable from assistant usage.output and
  // the timestamp gap to the previous message, so AVG survives refreshes.
  const speedHydratedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (sessionBusy || messages.length === 0) return;
    const sessionKey = session?.id ?? newSessionCwd ?? null;
    if (!sessionKey || speedHydratedSessionRef.current === sessionKey) return;
    speedHydratedSessionRef.current = sessionKey;
    const samples: number[] = [];
    // One forward pass carrying the latest seen timestamp: a per-assistant
    // backward scan is O(N²) on long histories full of timestamp-less roles.
    let prevTs: number | undefined;
    for (const msg of messages) {
      const hasTs = "timestamp" in msg && typeof msg.timestamp === "number";
      const ts = hasTs ? msg.timestamp : undefined;
      if (msg.role !== "assistant" || !msg.usage || ts === undefined) {
        if (ts !== undefined) prevTs = ts;
        continue;
      }
      if (prevTs !== undefined) {
        const secs = (ts - prevTs) / 1000;
        // The timestamp gap includes thinking + tool time, so a naive
        // output/secs rate can be absurdly low; and tool-only turns (zero
        // output) divide by near-zero gaps into absurdly high spikes. Keep
        // only plausible text-generation rates.
        if (secs > 1) {
          const sample = msg.usage.output / secs;
          if (Number.isFinite(sample) && sample > 0.5 && sample <= 500) samples.push(sample);
        }
      }
      prevTs = ts;
    }
    if (samples.length === 0) return;
    const recent = samples.slice(-32);
    speedSamplesRef.current = recent;
    setGenerationSpeed((previous) => ({
      current: previous?.current ?? null,
      average: recent.reduce((sum, sample) => sum + sample, 0) / recent.length,
    }));
  }, [messages, sessionBusy, session?.id, newSessionCwd]);


  // Register the abort handler for the global Esc shortcut. The cleanup
  // matters: unmounting mid-run must not leave the module-global handler
  // pointing at this (now unmounted) instance's handleAbort.
  useEffect(() => {
    registerAbortHandler(sessionBusy && !selectedSubagentId && !covered ? handleAbort : null);
    return () => registerAbortHandler(null);
  }, [sessionBusy, handleAbort, selectedSubagentId, covered]);

  // Cycle model / thinking level via ⌘/Ctrl+Alt+M and ⌘/Ctrl+Alt+T (RPC
  // cycle_model / cycle_thinking_level). Meta/Alt combos avoid clashing with
  // ordinary typing in the composer.
  useEffect(() => {
    if (!session || selectedSubagentId || covered) return;
    const handler = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "m") {
        e.preventDefault();
        void handleCycleModel();
      } else if (key === "t") {
        e.preventDefault();
        void handleCycleThinkingLevel();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [session, selectedSubagentId, covered, handleCycleModel, handleCycleThinkingLevel]);

  // --- Lazy-load historical messages ---
  // Only render the last N messages initially. When the user scrolls to the
  // top, load another page while keeping the scroll position stable.
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_COUNT);
  const prevSessionKeyForPagingRef = useRef<string | null>(null);
  const draftKey = session?.id ?? (newSessionPoolId && newSessionProjectId ? `new:pool:${newSessionPoolId}:${newSessionProjectId}` : newSessionCwd ? newChatDraftKey(newSessionCwd, newSessionHostId) : undefined);
  const sessionKeyForPaging = draftKey ?? "empty";
  useEffect(() => {
    if (prevSessionKeyForPagingRef.current !== sessionKeyForPaging) {
      prevSessionKeyForPagingRef.current = sessionKeyForPaging;
      setVisibleCount(INITIAL_VISIBLE_COUNT);
    }
  }, [sessionKeyForPaging]);
  useEffect(() => onSubagentsChange?.(subagents), [onSubagentsChange, subagents]);
  const selectedSubagent = useMemo(() => selectedSubagentId ? agentLinkTarget([selectedSubagentId], subagents) : null, [selectedSubagentId, subagents]);
  const openerRef = useRef<HTMLElement | null>(null);
  const childNavRef = useRef({ selectedSubagentId, onSelectSubagent, setBtwHistoryOpen: btw.setHistoryOpen });
  childNavRef.current = { selectedSubagentId, onSelectSubagent, setBtwHistoryOpen: btw.setHistoryOpen };
  const openSubagent = useCallback((child: SubagentInfo) => {
    const nav = childNavRef.current;
    if (!nav.selectedSubagentId && document.activeElement instanceof HTMLElement) openerRef.current = document.activeElement;
    nav.setBtwHistoryOpen(false);
    nav.onSelectSubagent(child);
  }, []);
  const shownChildRef = useRef(selectedSubagentId);
  useEffect(() => {
    const returned = shownChildRef.current && !selectedSubagentId;
    shownChildRef.current = selectedSubagentId;
    if (!returned) return;
    const opener = openerRef.current;
    openerRef.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    if (opener?.isConnected && opener.getClientRects().length) opener.focus();
    else scrollContainerRef.current?.focus({ preventScroll: true });
  }, [selectedSubagentId, scrollContainerRef]);
  const dialogId = extensionDialog?.id;
  const customUiId = extensionCustomUi?.id;
  useEffect(() => {
    if (dialogId !== undefined && childNavRef.current.selectedSubagentId) childNavRef.current.onSelectSubagent(null);
  }, [dialogId]);
  useEffect(() => {
    if (customUiId !== undefined && selectedSubagentId) childNavRef.current.onSelectSubagent(null);
  }, [customUiId, selectedSubagentId]);
  // Ref keeps the link handler stable so roster updates do not re-render every
  // MarkdownBody through the context.
  const subagentsRef = useRef(subagents);
  subagentsRef.current = subagents;
  const openAgentLink = useCallback((candidateIds: string[]) => {
    openSubagent(agentLinkTarget(candidateIds, subagentsRef.current));
  }, [openSubagent]);
  const [composerMinimized, setComposerMinimized] = useState(false);
  const minimizedExpandRef = useRef<HTMLButtonElement | null>(null);
  // The empty new-session screen has its own scroller, so the conversation's
  // scroller mounts after the first send without a remount or a load.
  const isEmptyNew = isNew && messages.length === 0 && !streamState.isStreaming && !sessionBusy;
  // The hosts channel is the source of truth; a frame only speaks before its first snapshot.
  const currentHostStatus = channelHostStatus ?? frameHostStatus;
  const hostBanner = currentHostStatus && !isLinkUp(currentHostStatus) ? <HostOfflineBanner host={hostLabel ?? ""} /> : null;
  const sentinelRef = useRef<HTMLButtonElement>(null);
  const prevScrollDistanceRef = useRef<number | null>(null);
  // "auto" (observer fired while scrolling) anchors the viewport to the old
  // content; "click" (user pressed the banner) reveals the loaded messages at
  // the top of the viewport instead.
  const loadMoreModeRef = useRef<"auto" | "click">("auto");

  // IntersectionObserver on the sentinel banner at the top of the message
  // list. When the user scrolls near the top, load the next page of older
  // messages.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    const container = scrollContainerRef.current;
    if (!sentinel || !container) return;
    const observer = new IntersectionObserver(
      (entries) => {
        // Only auto-load on a genuine upward scroll. On fresh open the
        // sentinel sits at the top of the rendered window and is visible at
        // scrollTop = 0 — auto-loading then races the initial scroll-to-bottom
        // (the capture happens before the scroll, and the restore pins the
        // viewport to the top of the last page until every page is loaded).
        if (entries[0]?.isIntersecting && container.scrollTop > 0) {
          // Save distance from top before prepending to restore scroll later
          prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
          loadMoreModeRef.current = "auto";
          setVisibleCount((prev) => getNextVisibleCount(prev));
        }
      },
      // Expand the root upward so the page loads while the banner is still
      // below the top edge — by the time the user reaches the top, the loaded
      // messages are already there and the scroll continues into them.
      { root: container, rootMargin: LOAD_MORE_ROOT_MARGIN, threshold: 0 }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [visibleCount, messages.length, scrollContainerRef]);

  // After visibleCount increases (more messages prepended), restore the
  // scroll position so the viewport doesn't jump.
  useLayoutEffect(() => {
    if (prevScrollDistanceRef.current == null) return;
    const container = scrollContainerRef.current;
    if (!container) return;
    if (loadMoreModeRef.current === "click") {
      // Explicit request: reveal the loaded page. The browser's scroll
      // anchoring already kept the previous content in view, so move the
      // viewport up to the loaded messages.
      const sentinel = sentinelRef.current;
      if (sentinel) {
        // More pages remain: place the banner's bottom edge just above the
        // viewport so the newest loaded message is at the top.
        const containerRect = container.getBoundingClientRect();
        const sentinelRect = sentinel.getBoundingClientRect();
        container.scrollTop = container.scrollTop + (sentinelRect.bottom - containerRect.top) + 1;
      } else {
        // Everything loaded — the banner unmounted; show the top of the session.
        container.scrollTop = 0;
      }
    } else {
      container.scrollTop = restoreScrollTop(container.scrollHeight, prevScrollDistanceRef.current);
    }
    loadMoreModeRef.current = "auto";
    prevScrollDistanceRef.current = null;
  }, [visibleCount, scrollContainerRef]);

  const handleLoadMoreClick = useCallback(() => {
    const container = scrollContainerRef.current;
    if (container) {
      // Sentinel value so the restore effect above runs and reveals the loaded messages.
      prevScrollDistanceRef.current = captureScrollDistance(container.scrollHeight, container.scrollTop);
    }
    loadMoreModeRef.current = "click";
    setVisibleCount((prev) => getNextVisibleCount(prev));
  }, [scrollContainerRef]);
  // Earlier history lands above the rows in view: they stay where they are on screen, with one page of the earlier rows
  // revealed above them under the "load more" banner. Returning to the compact view starts the window over.
  const isFollowing = follow.isFollowing;
  useLayoutEffect(() => {
    // The hook measured the distance from the end just before the list committed; only the earlier history landing
    // keeps it (the compact view is short, its end is where the reader lands).
    const distance = historyScrollDistanceRef.current;
    historyScrollDistanceRef.current = null;
    if (!showPreCompactionHistory) {
      setVisibleCount((prev) => prev === INITIAL_VISIBLE_COUNT ? prev : INITIAL_VISIBLE_COUNT);
      return;
    }
    if (distance !== null && !isFollowing()) {
      prevScrollDistanceRef.current = distance;
      loadMoreModeRef.current = "auto";
    }
    setVisibleCount((prev) => getNextVisibleCount(prev));
  }, [showPreCompactionHistory, historyScrollDistanceRef, isFollowing]);
  // What the compaction notice says while a switch loads or after it failed, by direction; nothing when neither.
  const historyLoading = historyViewLoad?.status === "loading";
  const historyText = !historyViewLoad ? null : t(historyLoading
    ? historyViewLoad.target === "compact" ? "chatWindow.loadingCompactHistory" : "chatWindow.loadingEarlierMessages"
    : historyViewLoad.target === "compact" ? "chatWindow.compactHistoryLoadFailed" : "chatWindow.earlierHistoryLoadFailed");

  const generationSpeedKey = generationSpeed
    ? `${generationSpeed.current ?? "null"}|${generationSpeed.average ?? "null"}`
    : null;
  const generationSpeedRef = useRef(generationSpeed);
  generationSpeedRef.current = generationSpeed;
  useEffect(() => {
    onGenerationSpeedChange?.(generationSpeedRef.current);
  }, [generationSpeedKey, onGenerationSpeedChange]);
  useEffect(() => () => { onGenerationSpeedChange?.(null); }, [onGenerationSpeedChange]);

  // Push session stats up to AppShell for the top bar.
  // Compare scalar fields to avoid loops from new object identity each render.
  const statsKey = sessionStats
    ? [
      sessionStats.sessionId,
      sessionStats.sessionFile ?? "",
      sessionStats.sessionName ?? "",
      sessionStats.userMessages,
      sessionStats.assistantMessages,
      sessionStats.toolCalls,
      sessionStats.toolResults,
      sessionStats.totalMessages,
      sessionStats.tokens.input,
      sessionStats.tokens.output,
      sessionStats.tokens.cacheRead,
      sessionStats.tokens.cacheWrite,
      sessionStats.tokens.total,
      sessionStats.cost ?? 0,
    ].join("|")
    : null;
  const sessionStatsRef = useRef(sessionStats);
  sessionStatsRef.current = sessionStats;
  useEffect(() => {
    onSessionStatsChange?.(sessionStatsRef.current);
  }, [statsKey, onSessionStatsChange]);
  useEffect(() => () => { onSessionStatsChange?.(null); }, [onSessionStatsChange]);

  // Shown images from the loaded transcript the client already has; no extra server read here.
  // The gallery fetches the full session history once when it opens.
  const shownImages = useMemo(() => collectShownImageGallery(messages, entryIds), [messages, entryIds]);
  const shownImagesKey = shownImages
    .map((image) => `${image.toolCallId}:${image.src}:${image.name}:${image.caption ?? ""}`)
    .join("|");
  const shownImagesRef = useRef(shownImages);
  shownImagesRef.current = shownImages;
  useEffect(() => {
    onShownImagesChange?.(shownImagesRef.current);
  }, [shownImagesKey, onShownImagesChange]);
  useEffect(() => () => { onShownImagesChange?.(null); }, [onShownImagesChange]);


  const onDrop = useCallback((files: File[]) => {
    composerRef.current?.addFiles(files);
  }, [composerRef]);

  const { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useDragDrop(onDrop);

  const inputHistory = useMemo(() => buildInputHistory(messages), [messages]);
  const conversationMeta = useMemo(() => {
    const toolResultsMap = collectToolResults(messages);
    let hasCompaction = false;
    const visibleRefIndexByMessage = new Map<number, number>();
    let refIdx = 0;

    messages.forEach((message, index) => {
      if (message.role === "custom" && message.customType === "compaction") hasCompaction = true;
      if (message.role === "user" || message.role === "assistant") visibleRefIndexByMessage.set(index, refIdx++);
    });
    return { toolResultsMap, hasCompaction, visibleRefIndexByMessage };
  }, [messages]);
  // Runtime tool results span committed messages plus the tool calls omp is
  // still executing. A committed result always wins; the live snapshot only
  // covers the window between `tool_execution_start` and the toolResult message
  // landing, which is what makes the row show a running indicator and streamed
  // output instead of a dead "no result" row.
  const toolResultsWithLive = useMemo<Map<string, ToolResultMessage>>(() => {
    if (liveToolResults.size === 0) return conversationMeta.toolResultsMap;
    const merged = new Map(liveToolResults);
    for (const [toolCallId, result] of conversationMeta.toolResultsMap) merged.set(toolCallId, result);
    return merged;
  }, [liveToolResults, conversationMeta]);
  // The ref array is sized by the count of user/assistant messages — exactly
  // what conversationMeta's visibleRefIndexByMessage already tallies, so no
  // separate filter pass (which would re-run on every streaming frame).
  const messageRefs = useMessageRefs(conversationMeta.visibleRefIndexByMessage.size);
  // ---- The running turn ----
  const streaming = streamState.streamingMessage as AgentMessage | null;
  // The prompt this tab showed before omp echoed it: nothing is placed before it.
  const barrier = messages.length > 0 && messages[messages.length - 1].role === "user" && !entryIds[messages.length - 1]
    ? messages[messages.length - 1]
    : null;
  const finished = useMemo(
    () => withLiveMessages(messages, entryIds, streamState.unsaved, null, barrier, streamState.prompts),
    [messages, entryIds, streamState.unsaved, streamState.prompts, barrier],
  );
  const shown = useMemo(
    () => (streaming ? withLiveMessages(finished.messages, finished.entryIds, [], streaming, barrier) : finished),
    [finished, streaming, barrier],
  );
  const turns = useMemo(() => splitTurns(shown.messages), [shown]);
  const turnKeysRef = useRef<TurnKey[]>([]);
  const mintedKeysRef = useRef(0);
  const turnKeys = useMemo(() => {
    turnKeysRef.current = assignTurnKeys(turnKeysRef.current, turns, shown.messages, shown.entryIds, () => `t${++mintedKeysRef.current}`);
    return turnKeysRef.current;
  }, [turns, shown]);
  const keys = useMemo(() => turnKeys.map((entry) => entry.key), [turnKeys]);

  // omp reports the run over before its last reply is saved: the run stays on until the transcript has it.
  const [settledUnsaved, setSettledUnsaved] = useState<AgentMessage[] | null>(null);
  const waitingOnSave = !agentRunning && !streamState.isStreaming && finished.messages !== messages && streamState.settled !== streamState.unsaved;
  useEffect(() => {
    if (!waitingOnSave) return;
    const timer = setTimeout(() => setSettledUnsaved(streamState.unsaved), UNSAVED_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [waitingOnSave, streamState.unsaved]);
  const runActive = agentRunning || externalRunActive || streamState.isStreaming || (waitingOnSave && settledUnsaved !== streamState.unsaved);
  // Until the live state is known, a turn without its reply may still be running.
  const runOpen = runActive || ((cacheState !== "live" || !liveStateKnown) && turns.length > 0 && isUnfinishedTurn(shown.messages, turns[turns.length - 1]));

  const foldOwner = session?.id ?? sessionIdRef.current ?? "";
  const [foldStored, setFoldStored] = useState(() => ({ owner: foldOwner, state: INITIAL_FOLD_STATE }));
  const foldBefore = foldStored.owner === foldOwner ? foldStored.state : INITIAL_FOLD_STATE;
  const barrierTurn = barrier ? turns.findIndex((turn) => shown.messages[turn.start] === barrier) : -1;
  const fold = nextFoldState(foldBefore, {
    open: runOpen,
    turnKeys: keys,
    attached: runAttached || cacheState !== "live" || !liveStateKnown,
    isUnfinished: (turn) => turn >= barrierTurn && isUnfinishedTurn(shown.messages, turns[turn]),
    isAwaitingReply: (turn) => shown.messages[turns[turn].end - 1].role === "user",
    readerAway: () => !follow.isFollowing() || hasSelectionIn(scrollContainerRef.current),
  });
  if (fold !== foldStored.state && (fold !== foldBefore || foldStored.owner !== foldOwner)) setFoldStored({ owner: foldOwner, state: fold });
  const runStart = currentRunStart(fold, keys);

  const { openTurns, openRows, toggleTurn, toggleActivity, setTurns } = useFoldOverrides(processDetails);

  // Widen the lazy render window until it includes the message's row, and open whatever folds it away, a closed running
  // turn included. False while that is pending; the jump then asks again.
  const revealMessage = useCallback((messageIndex: number) => {
    const index = shown.messages.indexOf(messages[messageIndex]);
    const turnIndex = turns.findIndex((turn) => index >= turn.start && index < turn.end);
    if (turnIndex < 0) return true;
    const rows = planTranscriptRows(shown.messages, turns, neverFoldActivity);
    const needed = rows.length - Math.max(0, rows.findIndex((row) => index >= row.start && index < row.end));
    // A page per call, so a jump far up keeps the browser answering while hundreds of rows are drawn.
    if (needed > visibleCount) {
      setVisibleCount(Math.min(needed, getNextVisibleCount(visibleCount)));
      return false;
    }
    const turn = turns[turnIndex];
    if (neverFoldActivity || isPrelude(turn) || (turn.anchored && index === turn.start)) return true;
    const live = turnIndex >= runStart;
    const turnKey = keys[turnIndex];
    const segments = planTurnSegments(shown.messages, turn, { hideThinking: hideThinkingBlock, showThinking: expandThinkingByDefault, showToolCalls: showToolCallsUnfolded });
    const segmentKey = segmentKeys(shown.messages, turn, segments);
    const plan = planMessageReveal(shown.messages, segments, index, {
      live,
      open: openTurns[turnKey] ?? turnStartsOpen(processDetails, live, fold.kept.has(turnKey)),
      opened: openTurns[turnKey] === true,
      flat: live && !hideToolActivity,
      rowOpen: (at) => openRows.has(`${turnKey}/${segmentKey[at]}`),
    });
    if (plan.kind === "shown") return true;
    if (plan.kind === "turn") toggleTurn(turnKey, true);
    else toggleActivity(`${turnKey}/${segmentKey[plan.segment]}`);
    return false;
  }, [messages, shown, turns, keys, runStart, visibleCount, neverFoldActivity, hideToolActivity, hideThinkingBlock, expandThinkingByDefault, showToolCallsUnfolded,
    processDetails, fold.kept, openTurns, openRows, toggleTurn, toggleActivity]);
  useChatSearchHighlights({
    container: scrollContainerRef,
    query: searchQuery,
    target: searchTarget,
    ready: !loading && !isEmptyNew,
    entryIds,
    revealMessage,
    holdScrollPosition: follow.hold,
    onTargetHandled: onSearchTargetHandled,
  });
  const loadEarlierHistory = useCallback(() => {
    if (editingEntryId !== null || showPreCompactionHistory || historyViewLoad?.status === "loading") return false;
    togglePreCompactionHistory();
    return true;
  }, [editingEntryId, showPreCompactionHistory, historyViewLoad, togglePreCompactionHistory]);
  const promptTimeline = usePromptTimeline({
    sessionId: session?.id ?? sessionIdRef.current ?? null,
    viewLeafId,
    messages,
    entryIds,
    heldMessages,
    hasCompaction: conversationMeta.hasCompaction,
    showPreCompactionHistory,
    historyState: historyViewLoad?.status ?? null,
    ready: !loading && !isEmptyNew,
    subagentView: Boolean(selectedSubagentId),
    scroller: scrollContainerRef,
    revealMessage,
    holdScroll: follow.hold,
    loadEarlierHistory,
    reducedMotion,
  });

  // Reset minimized state on session switch (session-scoped)
  useEffect(() => { setComposerMinimized(false); }, [sessionKeyForPaging]);
  // The in-chat work popover, one open state on phones and desktops. It closes with the session, when nothing is left to
  // show, when the composer minimizes and on a second tap of the row; the row itself stays where it is while it is open.
  const [workPanelOpen, setWorkPanelOpen] = useState(false);
  const workRowButtonRef = useRef<HTMLButtonElement | null>(null);
  // A card's open message box or armed Stop takes Escape before the popover (or the row) does.
  const workEscapeRef = useRef<(() => boolean) | null>(null);
  const closeWorkPanel = useCallback(() => {
    setWorkPanelOpen(false);
    workRowButtonRef.current?.focus();
  }, []);
  // From the composer: the focus and the draft stay where they are.
  const dismissWorkPanel = useCallback(() => setWorkPanelOpen(false), []);
  const toggleWorkPanel = useCallback(() => setWorkPanelOpen((open) => !open), []);
  // The open chat reads its wake-ups from the shared session list (not the stale session prop); a cancelled entry stays out
  // of the answer until the delayed list refresh no longer names it.
  const wakeupHostId = session?.hostId ?? newSessionHostId ?? "local";
  const wakeupSessionId = sessionIdRef.current ?? session?.id ?? undefined;
  const wakeupKey = wakeupSessionId ? `${wakeupHostId}:${wakeupSessionId}` : null;
  const listedSession = useSessionListRow(wakeupSessionId, wakeupHostId);
  const wakeupsPaused = useWakeupsPaused();
  const [wakeupOverride, setWakeupOverride] = useState<WakeupOverride | null>(null);
  const wakeupView = useMemo(
    () => viewWakeups(listedSession ? listedSession.wakeups ?? [] : null, wakeupOverride, wakeupKey),
    [listedSession, wakeupOverride, wakeupKey],
  );
  const wakeups = wakeupView.wakeups;
  const wakeupsRef = useRef(wakeups);
  wakeupsRef.current = wakeups;
  useEffect(() => { if (wakeupView.settled) setWakeupOverride(null); }, [wakeupView.settled]);
  const handleWakeupAction: WakeupAction = useCallback(async (id, action) => {
    if (!wakeupSessionId || !wakeupKey) return t("errors.generic");
    const answer = await postWakeupAction(wakeupSessionId, id, action);
    if (!answer.ok) return answer.error;
    setWakeupOverride((previous) => mergeWakeupAnswer(previous, wakeupKey, wakeupsRef.current, answer.wakeups));
    return null;
  }, [wakeupSessionId, wakeupKey, t]);
  const workToShow = hasWork(todoPhases, subagents, wakeups);
  useEffect(() => { if (!workToShow) setWorkPanelOpen(false); }, [workToShow]);
  useEffect(() => { setWorkPanelOpen(false); }, [sessionKeyForPaging]);
  useEffect(() => { if (composerMinimized) setWorkPanelOpen(false); }, [composerMinimized]);
  const openSubagentFromPanel = useCallback((child: SubagentInfo) => { setWorkPanelOpen(false); openSubagent(child); }, [openSubagent]);
  // Escape on the row closes the popover, after a card's message box or armed Stop takes it, and never reaches the window
  // shortcut (Esc = stop agent).
  const handleWorkRowKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!workPanelOpen || event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    if (workEscapeRef.current?.()) return;
    closeWorkPanel();
  }, [workPanelOpen, closeWorkPanel]);
  // The extension dialog renders inside the collapsible composer wrapper;
  // never let a pending approval prompt sit hidden behind the minimized pill.
  useEffect(() => { if (extensionDialog) setComposerMinimized(false); }, [extensionDialog]);
  const messageCwd = session?.cwd ?? newSessionCwd ?? undefined;
  const activeBtwRecord = btw.records.find((record) => record.id === btw.activeId);
  const btwPanel: BtwPanelProps | null = activeBtwRecord ? {
    record: activeBtwRecord,
    onCancel: () => void btw.cancel(activeBtwRecord.id),
    onFollowUp: (question) => askBtw(question, activeBtwRecord.id),
    onClose: () => btw.setActiveId(null),
    cwd: messageCwd,
    sourceSessionId: session?.id ?? sessionIdRef.current,
    onOpenFile,
  } : null;

  const displayModelKey = displayModelValue ? `${displayModelValue.provider}:${displayModelValue.modelId}` : "";
  const availableThinkingLevels = useMemo(
    () =>
      displayModelValue
        ? resolveAvailableThinkingLevels(
            modelThinkingLevels[displayModelKey],
            displayModelValue,
            liveModelMeta,
          )
        : null,
    [displayModelKey, displayModelValue, modelThinkingLevels, liveModelMeta],
  );

  const currentThinkingLevelMap = displayModelValue
    ? (modelThinkingLevelMaps[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  // Resolve the advisor role's display model + reasoning effort for the
  // composer tooltips. The raw selector is "provider/id[:effort]" from
  // ~/.omp/agent/config.yml.
  const [advisorRoleSelector, setAdvisorRoleSelector] = useState<string | null>(null);
  useEffect(() => {
    if (!advisorEnabled) {
      setAdvisorRoleSelector(null);
      return;
    }
    const controller = new AbortController();
    fetch("/api/model-roles", { signal: controller.signal })
      .then((response) => response.ok ? response.json() as Promise<{ roles?: Record<string, string> }> : null)
      .then((data) => setAdvisorRoleSelector(data?.roles?.advisor ?? null))
      .catch(() => {});
    return () => controller.abort();
  }, [advisorEnabled]);

  // GitHub repo of the session checkout, so bare `#123` in messages links to it.
  const [githubRepo, setGithubRepo] = useState<string | null>(null);
  useEffect(() => {
    setGithubRepo(null);
    if (!messageCwd) return;
    const controller = new AbortController();
    fetch(`/api/github-repo?${new URLSearchParams({ cwd: messageCwd, hostId: fileSource.hostId })}`, { signal: controller.signal })
      .then((response) => response.ok ? response.json() as Promise<{ repo?: string | null }> : null)
      .then((data) => { if (!controller.signal.aborted) setGithubRepo(data?.repo ?? null); })
      .catch(() => {});
    return () => controller.abort();
  }, [messageCwd, fileSource.hostId]);

  const advisorModelMeta = useMemo(() => {
    if (!advisorRoleSelector) return null;
    const [qualified, effort] = advisorRoleSelector.split(":");
    const separator = qualified.indexOf("/");
    const provider = separator === -1 ? "" : qualified.slice(0, separator);
    const id = separator === -1 ? qualified : qualified.slice(separator + 1);
    return {
      name: modelList.find((entry) => entry.provider === provider && entry.id === id)?.name ?? advisorRoleSelector,
      reasoning: effort || null,
    };
  }, [advisorRoleSelector, modelList]);

  // Ghost-text word completion rides the session's live omp process (the route
  // never spawns one for a keystroke); before the first send there is none.
  const handlePredictWord = useCallback(async (text: string, cursor: number) => {
    const sid = session?.id ?? sessionIdRef.current;
    if (!sid) return null;
    const data = await sendAgentCommand<{ suffix: string | null } | null>(sid, { type: "predict_word", text, cursor });
    return data?.suffix ?? null;
  }, [session?.id, sessionIdRef]);
  const handlePredictWordFeedback = useCallback((text: string, cursor: number, suggestion: string, accepted: boolean) => {
    const sid = session?.id ?? sessionIdRef.current;
    if (!sid) return;
    sendAgentCommand(sid, { type: "predict_word_feedback", text, cursor, suggestion, accepted }).catch(() => {});
  }, [session?.id, sessionIdRef]);

  const handleMinimize = useCallback(() => {
    setComposerMinimized(true);
    /* Focus the pill's expand button after React commits the visibility change */
    requestAnimationFrame(() => minimizedExpandRef.current?.focus());
  }, []);
  const handleExpand = useCallback(() => {
    setComposerMinimized(false);
    /* Focus the textarea after React commits the visibility change */
    requestAnimationFrame(() => composerRef.current?.focus());
  }, [composerRef]);
  // Alt+I / Alt+M must reach a visible composer: expand it before the shortcut
  // focuses the textarea or opens the model picker inside it.
  useEffect(() => {
    const focusComposer = () => {
      if (composerMinimized) handleExpand();
    };
    const openPicker = () => {
      if (composerMinimized) setComposerMinimized(false);
    };
    window.addEventListener(FOCUS_COMPOSER_EVENT, focusComposer);
    window.addEventListener(OPEN_MODEL_PICKER_EVENT, openPicker);
    return () => {
      window.removeEventListener(FOCUS_COMPOSER_EVENT, focusComposer);
      window.removeEventListener(OPEN_MODEL_PICKER_EVENT, openPicker);
    };
  }, [composerMinimized, handleExpand]);
  // What the run is doing: the status row under the running turn, and the composer's status outside agent runs.
  const extras = [
    activeSubagentCount > 0 ? tn("chatWindow.subagentCount", activeSubagentCount) : null,
    currentTodoPhase
      ? t("chatWindow.todoPhaseStatus", { name: currentTodoPhase.name, done: currentTodoPhase.done, total: currentTodoPhase.total })
      : null,
  ].filter((part): part is string => part !== null);
  // A new chat's first prompt spawns omp before any model is asked: say what is happening while it does.
  const statusLabel = isCompacting
    ? t("chatWindow.compactingContext")
    : isNew && agentPhase?.kind === "waiting_model" && !streaming ? t("chatWindow.startingOmp") : runLabel(agentPhase, streaming, shown.messages);
  const composerStatusText = bashRunning && !pendingBash
    ? t("chatWindow.runningCommand")
    : isCompacting || agentRunning ? [statusLabel, ...extras].join(" · ") : null;

  // When the run began, if its turn carries no time.
  const [runOpenedAt, setRunOpenedAt] = useState<number | null>(null);
  useEffect(() => setRunOpenedAt(runOpen ? Date.now() : null), [runOpen]);
  // A prompt Send has stored counts as a run already: omp's `agent_start` follows.
  const sentAt = runActive ? null : sendingSince(heldMessages);
  const runStatus: RunStatus | null = runActive
    ? {
        label: statusLabel,
        extras,
        steps: turns.slice(runStart).reduce((steps, turn) => steps + planTurnFold(shown.messages, planTurnSegments(shown.messages, turn, { hideThinking: hideThinkingBlock })).steps, 0),
        startedAt: shown.messages[turns[runStart]?.start]?.timestamp ?? runOpenedAt,
      }
    : sentAt === null ? null : { label: t("chatWindow.waitingModel"), extras: [], steps: 0, startedAt: sentAt };
  // The steps and time of the status row close and open the run's turns as one: with several (a goal continuation, a
  // background result) the row counts them all. Plain text while there is nothing to fold.
  const runningKeys = useMemo(() => keys.slice(runStart), [keys, runStart]);
  const runningExpanded = runningKeys.every((key) => openTurns[key] ?? turnStartsOpen(processDetails, true, false));
  const toggleRunningTurns = useCallback(() => setTurns(runningKeys, !runningExpanded), [setTurns, runningKeys, runningExpanded]);
  const runFold = runStatus !== null && runStart < turns.length && runStatus.steps > 0 && !neverFoldActivity
    ? { expanded: runningExpanded, onToggle: toggleRunningTurns }
    : null;
  // A prompt omp has not echoed yet has no turn: its bubble comes before the status line.
  const promptPending = runStatus !== null && runStart >= turns.length;
  const { arriving: arrivingMessages, bubbles: heldBubbles } = useArrivingQueued(heldMessages);
  const renderHeld = (held: (typeof heldMessages)[number]) => (
    <HeldMessageView key={held.id} held={held} hostLabel={hostLabel} onDelete={deleteHeldMessage} onRetry={retryHeldMessage} onRetryNow={retryOutboxNow} />
  );

  // omp's ask tool uses formDialog whenever the UI has one; askDialog is its per-question fallback.
  // Like omp's TUI, which swaps its editor for the ask, nothing is sent while either is open:
  // a steer would interrupt the ask ("Ask interrupted by message").
  const askOpen = extensionDialog?.method === "askDialog" || extensionDialog?.method === "formDialog";
  const hiddenComposerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // A hidden composer that keeps focus keeps the phone keyboard up: the
    // first tap in the ask panel would then close it, resize the panel and
    // miss its target. Let the keyboard go when the composer hides.
    const active = document.activeElement;
    if (askOpen && active instanceof HTMLElement && hiddenComposerRef.current?.contains(active)) active.blur();
  }, [askOpen]);

  // "Add to chat" from a transcript selection asks for the composer: an ask that hid it stays answered in its
  // panel, but the composer is shown for the rest of that ask; the next one hides it again.
  const [composerRevealedFor, setComposerRevealedFor] = useState<string | number | null>(null);
  const handleAddSelectionToChat = useCallback((selection: string) => {
    setComposerMinimized(false);
    if (askOpen) setComposerRevealedFor(dialogId ?? null);
    composerRef.current?.setText((draft) => buildQuotedDraft(draft, selection));
  }, [askOpen, composerRef, dialogId]);
  // The live status sits in the work row whenever the row is shown (ComposerPanels); only then is the standalone ChatInput
  // status bar suppressed. With no row (nothing to show, or a phone's keyboard up), or in the minimized pill bar (which keeps
  // composerStatusText below), the bar stays so the status is never hidden (#245).
  const workRow = useWorkRowVisible(todoPhases, subagents, workPanelOpen, wakeups);
  const hasStatusHostRow = workRow.visible;
  // A goal bar collapsed with its × comes back from the icon beside the composer chevron.
  const showGoal = goalControls.goal && goalControls.collapsed ? () => goalControls.setCollapsed(false) : undefined;
  // An open ask is answered in its own panel; its composer (and the chips that belong to it) stays hidden.
  const askCoversComposer = askOpen && composerRevealedFor !== dialogId;
  // The composer's attachment chips lie over the transcript's bottom edge while the composer shows; the transcript
  // keeps room for them (the spacer above its end sentinel, and the jump-to-bottom button moves up as well). A
  // hidden composer hands out no layer, so its chips neither stay over the transcript nor reserve room there.
  const attachmentOverlay = useAttachmentOverlay(follow.sync, !composerMinimized && !askCoversComposer);
  const chatInputElement = (
    <ChatInput
      draftIdentityMove={composerIdentityMove}
      ref={composerRef}
      sessionInfoContainer={sessionInfoContainer}
      onSend={handleSend}
      onPredictWord={handlePredictWord}
      onPredictWordFeedback={handlePredictWordFeedback}
      onAbort={handleAbort}
      onCloseOverlay={workPanelOpen ? dismissWorkPanel : undefined}
      onSteer={agentRunning ? handleSteer : undefined}
      onFollowUp={agentRunning ? handleFollowUp : undefined}
      outbox={!isNew}
      isStreaming={sessionBusy}
      submissionBlocked={editingEntryId !== null || Boolean(selectedSubagentId) || cacheState !== "live"}
      sessionLoading={cacheState !== "live"}
      model={displayModelValue}
      isAutoModelSelection={isAutoModelSelection}
      modelNames={modelNames}
      modelList={modelList}
      modelsLoading={modelsLoading}
      modelError={modelError}
      onModelChange={handleModelChange}
      onAbortCompaction={handleAbortCompaction}
      isCompacting={isCompacting}
      compactResult={compactResult}
      configuredThinkingLevel={configuredThinkingLevel}
      observedThinkingLevel={observedThinkingLevel}
      thinkingLevelDisabled={thinkingLevelDisabled}
      useDraftThinkingDefault={isNew && !sessionIdRef.current}
      onThinkingLevelChange={session || isNew ? handleThinkingLevelChange : undefined}
      toolPreset={toolPreset}
      sessionToolPreset={sessionToolPreset}
      isNewSession={isNew}
      onToolPresetChange={handleToolPresetChange}
      fastModeEnabled={fastModeEnabled}
      fastModeActive={fastModeActive}
      usageLimit={usageLimit}
      fastModeSupported={Boolean(displayModelValue && modelList.some((entry) => entry.provider === displayModelValue.provider && entry.id === displayModelValue.modelId && entry.supportsFastMode))}
      onFastModeChange={session || isNew ? handleFastModeChange : undefined}
      slowModeSupported={slowModeSupported}
      slowModeEnabled={slowModeEnabled}
      slowModeScope={slowModeScope}
      onSlowModeChange={session || isNew ? handleSlowModeChange : undefined}
      onAbortRetry={session ? handleAbortRetry : undefined}
      scheduledPrompt={session ? scheduledPrompt : null}
      onCancelScheduledPrompt={session ? cancelScheduledPrompt : undefined}
      onSendScheduledPromptNow={session ? sendScheduledPromptNow : undefined}
      availableThinkingLevels={availableThinkingLevels}
      thinkingLevelMap={currentThinkingLevelMap}
      modelNameOverride={liveModelMeta?.name ?? null}
      retryInfo={retryInfo}
      goalControls={goalControls}
      activePlan={activePlan}
      advisorEnabled={advisorEnabled}
      onAdvisorChange={handleAdvisorChange}
      advisorModel={advisorModelMeta}
      queuedMessages={queuedMessages}
      heldMessages={heldMessages}
      arrivingMessages={arrivingMessages}
      onRetryHeldMessage={retryHeldMessage}
      inputHistory={inputHistory}
      advisorActive={advisorActive}
      onCompact={handleCompact}
      contextUsage={contextUsage}
      promptCache={promptCache}
      sessionStats={sessionStats}
      modelCapacity={modelCapacity}
      generationSpeed={generationSpeed}
      onRemoveQueuedMessage={removeQueuedMessage}
      onPromoteQueuedToSteer={promoteQueuedToSteer}
      slashCommands={slashCommands}
      slashCommandsLoading={slashCommandsLoading}
      onLoadSlashCommands={loadSlashCommands}
      onBuiltinCommand={handleBuiltinSlashCommand}
      onAudioUnlock={unlockAudio}
      draftKey={draftKey}
      uploadHostId={session ? session.hostId : newSessionHostId}
      resolveUploadHost={!session && newSessionPoolId ? resolveUploadHost : undefined}
      cwd={!session && newSessionPoolId ? null : session?.cwd ?? newSessionCwd}
      /* The pill bar and chevron only render in the non-empty layout; don't
         accept Escape-to-minimize in the fresh-chat branch where there is
         nothing to collapse. */
      onMinimize={isEmptyNew ? undefined : handleMinimize}
      statusText={hasStatusHostRow || runActive ? null : composerStatusText}
      onOpenProviders={onOpenProviders}
      attachmentLayer={attachmentOverlay.layer}
    />
  );

  const aboveEditorWidgets = extensionWidgets.filter((widget) => widget.placement !== "belowEditor");
  const belowEditorWidgets = extensionWidgets.filter((widget) => widget.placement === "belowEditor");

  const childView = session && selectedSubagent ? (
    <SubagentTranscript
      key={`${session.id}:${selectedSubagent.id}`}
      sessionId={session.id}
      subagent={selectedSubagent}
      parentTitle={session.name || session.firstMessage || session.id}
      transcriptVersion={subagentTranscriptVersions[selectedSubagent.id] ?? 0}
      events={subagentEvents[selectedSubagent.id]}
      onBack={() => onSelectSubagent(null)}
      toolCallsDefaultCollapsed={toolCallsDefaultCollapsed}
      expandThinkingByDefault={expandThinkingByDefault}
      hideThinking={hideThinkingBlock}
    />
  ) : null;
  // What the popover and the Activity tab show. Message and Stop need omp's own transcript on screen, and a run this browser started.
  const work = useMemo(() => workSummary(todoPhases, subagents, runActive), [todoPhases, subagents, runActive]);
  const workBody: WorkPanelBodyProps = {
    phases: todoPhases, summary: work, events: subagentEvents, onSelectSubagent: openSubagent,
    sessionId: session?.id ?? sessionIdRef.current ?? undefined,
    canCommand: cacheState === "live" && !externalRunActive,
    still: cacheState !== "live",
    wakeups, wakeupsPaused, onWakeupAction: handleWakeupAction, wakeupsEnabled: cacheState === "live",
  };
  const shell = (body: ReactNode) => (
    <SpeechSynthesisProvider value={tts}>
    <GithubRepoContext.Provider value={githubRepo}>
    <AgentLinkContext.Provider value={openAgentLink}>
    <WorkspaceFileContext.Provider value={fileSource}>
    {childView}
    {/* Beside the chat body, not in it: a file dragged over the work popover must not hit the chat's drop zone, and they are
        there for the loading, error and new-chat returns too. The Activity tab's body goes into the right panel's host; with
        no task and no subagent nothing does, so the panel's hint (shown while the host is :empty) takes over. */}
    {activityHost && workToShow ? createPortal(<WorkPanelBody {...workBody} escapeRef={activityEscapeRef} />, activityHost) : null}
    {body}
    </WorkspaceFileContext.Provider>
    </AgentLinkContext.Provider>
    </GithubRepoContext.Provider>
    </SpeechSynthesisProvider>
  );

  if (loading) {
    return shell(childView ? null : <WorkspaceState kind="loading" title={t("chatWindow.loadingSession")} detail={<SessionLoadProgressText />} />);
  }

  if (error && heldMessages.length === 0 && !(currentHostStatus && !isLinkUp(currentHostStatus))) {
    return shell(childView ? null : (
      <WorkspaceState
        kind="error"
        title={error}
        detail={(
          <button
            className="load-retry-button"
            type="button"
            onClick={retrySession}
            style={{ justifySelf: "start", minHeight: 36, padding: "6px 14px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer", fontWeight: 600, transition: "background var(--dur-fast) var(--ease-out-warm), transform var(--dur-fast) var(--ease-out-warm)" }}
          >
            {t("chatWindow.retry")}
          </button>
        )}
      />
    ));
  }
  return shell(
    <div
      className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      inert={childView ? true : undefined}
      style={childView ? { visibility: "hidden", position: "absolute", inset: 0 } : undefined}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragOver && (
        <div className="drop-zone-overlay pointer-events-none absolute inset-0 z-50 flex items-center justify-center backdrop-blur-[1px]">
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            {[0, 0.8, 1.6].map((delay) => (
              <div
                key={delay}
                className="drop-ripple-ring absolute h-180 w-180 rounded-full border-[1.5px] border-solid"
                style={{ transformOrigin: "center", animationDelay: `${delay}s` }}
              />
            ))}
          </div>
          <svg
            width="280" height="280" viewBox="0 0 140 140" fill="none" xmlns="http://www.w3.org/2000/svg"
            className="drop-zone-illustration"
          >
            <rect x="28" y="44" width="84" height="60" rx="8" fill="color-mix(in srgb, var(--accent) 8%, transparent)" stroke="color-mix(in srgb, var(--accent) 50%, transparent)" strokeWidth="1.8"/>
            <path d="M36 100 L54 72 L68 88 L80 74 L104 100Z" fill="color-mix(in srgb, var(--accent) 16%, transparent)" stroke="color-mix(in srgb, var(--accent) 40%, transparent)" strokeWidth="1.4" strokeLinejoin="round"/>
            <circle cx="96" cy="58" r="8" fill="color-mix(in srgb, var(--accent) 22%, transparent)" stroke="color-mix(in srgb, var(--accent) 55%, transparent)" strokeWidth="1.6"/>
            <g stroke="color-mix(in srgb, var(--accent) 45%, transparent)" strokeWidth="1.4" strokeLinecap="round">
              <line x1="96" y1="46" x2="96" y2="43"/>
              <line x1="96" y1="70" x2="96" y2="73"/>
              <line x1="84" y1="58" x2="81" y2="58"/>
              <line x1="108" y1="58" x2="111" y2="58"/>
              <line x1="87.5" y1="49.5" x2="85.4" y2="47.4"/>
              <line x1="104.5" y1="66.5" x2="106.6" y2="68.6"/>
              <line x1="104.5" y1="49.5" x2="106.6" y2="47.4"/>
              <line x1="87.5" y1="66.5" x2="85.4" y2="68.6"/>
            </g>
          </svg>
        </div>
      )}

      <BtwHistoryDialog
        open={btw.historyOpen}
        onOpenChange={btw.setHistoryOpen}
        records={btw.records}
        onFollowUp={(recordId) => { btw.setActiveId(recordId); btw.setHistoryOpen(false); }}
        cwd={messageCwd}
        sourceSessionId={session?.id ?? sessionIdRef.current}
        onOpenFile={onOpenFile}
      />

      {extensionCustomUi && (
        <ExtensionCustomPanel
          request={extensionCustomUi}
          onInput={sendExtensionCustomInput}
          shown={!childView && !covered}
        />
      )}

      {isEmptyNew ? (
        <div className="relative flex flex-1 flex-col overflow-hidden">
          <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto py-8" style={{ minHeight: 0, paddingInline: CHAT_COLUMN_PADDING }}>
          <div className="w-full" style={{ maxWidth: CHAT_COLUMN_MAX_WIDTH }}>
            <div
               className="mb-3 empty-chat-brand"
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                marginLeft: 8,
                marginRight: 8,
                fontFamily: "var(--font-mono)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, flex: 1, lineHeight: 1.4, overflow: "hidden" }}>
                <OmpWebLogo size={26} />
                <span className="omp-wordmark" style={{ fontSize: 18, color: "var(--text)", fontWeight: 600, letterSpacing: "0.02em", flexShrink: 0, whiteSpace: "nowrap", fontFamily: "var(--font-mono)" }}>omp web</span>
              </div>
              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2, flexShrink: 0 }}>
                <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  web <span style={{ color: "var(--text)" }}>v{process.env.OMP_WEB_PUBLIC_APP_VERSION ?? "0.0.0"}</span>
                </span>
                <OmpRuntimeVersion />
              </div>
            </div>
            <div className="empty-session-intro">
              <h1 className="display-serif">{t("appShell.newSessionTitle")}</h1>
              <p>{t("appShell.newSessionDescription")}</p>
            </div>
            {newSessionWorkspace}
            {hostBanner}
            <NoticeShelf notices={notices} onDismiss={dismissNotice} align="right" />
            <ComposerPanels todoPhases={[]} subagents={[]} btw={btwPanel} />
            {/* ChatInput insets itself by CHAT_COLUMN_PADDING; cancel this column's
                padding so the composer matches its in-session width. */}
            <div style={{ margin: `0 -${CHAT_COLUMN_PADDING}px` }}>{chatInputElement}</div>
          </div>
        </div>
        </div>
      ) : (
      <>
      {hostBanner}
      {/* clip, not just hidden: scrollIntoView (scroll to bottom, search jumps) also
          scrolls a hidden-overflow box, which shifted the transcript up and left a blank
          band above the composer. The class stays as the fallback where clip is unknown. */}
      <div className="relative flex flex-1 overflow-hidden" style={{ minHeight: transcriptMinHeight(isMobile, Boolean(extensionDialog), attachmentOverlay.height), overflow: "clip" }}>
        <div
          style={{
            position: "absolute",
            top: 12,
            left: 0,
            right: 0,
            zIndex: 40,
            // Scrolls inside the clipped area, so a focused dismiss button below a short chat area stays reachable,
            // and stops above the attachment chips over the box's bottom edge.
            maxHeight: `calc(100% - ${12 + attachmentOverlay.height}px)`,
            overflowY: "auto",
            padding: `0 ${CHAT_COLUMN_PADDING}px`,
            pointerEvents: "none",
          }}
        >
          <div style={{ maxWidth: isMobile ? CHAT_COLUMN_MAX_WIDTH : CHAT_COLUMN_MAX_WIDTH_DESKTOP, margin: "0 auto" }}>
            <NoticeShelf notices={notices} onDismiss={dismissNotice} floating align="right" />
          </div>
        </div>
        {/* Hide the Firefox scrollbar on desktop only: the prompt timeline provides the
            position indicator there, but on mobile there is no rail and users need the
            scrollbar (Chrome's overlay scrollbar still shows). */}
        <div ref={scrollContainerRef} data-selection-scope="chat" tabIndex={-1} role="log" aria-live={streamState.isStreaming ? "off" : "polite"} aria-busy={streamState.isStreaming || undefined} aria-relevant="additions text" aria-label={t("chatWindow.conversation")} className={`flex-1 overflow-y-auto pt-6` + (isMobile ? "" : " scrollbar-none [&::-webkit-scrollbar]:hidden")} style={{ minHeight: 0, scrollPaddingBottom: attachmentOverlay.height }}>
          {/* Its height is what following watches: flow-root keeps the children's margins inside it. */}
          <div style={{ padding: `0 ${CHAT_COLUMN_PADDING}px`, display: "flow-root" }}>
            <div style={{ maxWidth: isMobile ? CHAT_COLUMN_MAX_WIDTH : CHAT_COLUMN_MAX_WIDTH_DESKTOP, margin: "0 auto" }}>
              <ExtensionStatusBar statuses={extensionStatuses} />
              <ExtensionWidgets widgets={aboveEditorWidgets} />
              {error && (
                <div role="alert" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 12, padding: "8px 12px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", color: "var(--status-error)" }}>
                  <span>{error}</span>
                  <button type="button" className="load-retry-button" onClick={retrySession} style={{ flexShrink: 0, padding: "4px 8px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer" }}>
                    {t("chatWindow.retry")}
                  </button>
                </div>
              )}

            {conversationMeta.hasCompaction && (
              <div
                style={{
                  display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12,
                  marginBottom: 8, padding: "7px 10px", border: "1px solid var(--border)",
                  borderRadius: "var(--radius-control)", background: "var(--bg-subtle)",
                }}
              >
                {/* A polite status for screen readers: the switch loading, its failure, then the notice of the view shown. */}
                <span role="status" style={{ color: historyViewLoad?.status === "failed" ? "var(--status-error)" : "var(--text-muted)", fontSize: 12 }}>
                  {historyText ?? (showPreCompactionHistory ? t("chatWindow.fullHistoryVisible") : t("chatWindow.compactedHistoryNotice"))}
                </span>
                <button
                  type="button"
                  onClick={togglePreCompactionHistory}
                  disabled={editingEntryId !== null || historyLoading}
                  aria-busy={historyLoading || undefined}
                  aria-label={historyLoading && historyText ? historyText : undefined}
                  style={{
                    flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 6, padding: "4px 8px", borderRadius: 6, border: "1px solid var(--border)",
                    background: "var(--bg)", color: "var(--text)", cursor: historyLoading ? "default" : "pointer", fontSize: 12,
                  }}
                >
                  {historyLoading && <Loader2 size={12} strokeWidth={2} className="animate-spin" aria-hidden="true" />}
                  {historyLoading ? <HistoryLoadSize />
                    : historyViewLoad ? t("chatWindow.retry")
                    : showPreCompactionHistory ? t("chatWindow.returnToCompactHistory") : t("chatWindow.viewPreCompactionHistory")}
                </button>
              </div>
            )}
            <Transcript
              messages={shown.messages}
              entryIds={shown.entryIds}
              saved={messages}
              savedEntryIds={entryIds}
              turns={turns}
              turnKeys={turnKeys}
              runStart={runStart}
              keptOpen={fold.kept}
              openTurns={openTurns}
              openRows={openRows}
              processDetails={processDetails}
              onToggleTurn={toggleTurn}
              onToggleActivity={toggleActivity}
              toolResults={toolResultsWithLive}
              visibleRefIndexByMessage={conversationMeta.visibleRefIndexByMessage}
              messageRefs={messageRefs}
              streaming={streaming}
              tokensPerSecond={tokensPerSecond}
              sessionBusy={sessionBusy}
              isCompacting={isCompacting}
              isNew={isNew}
              forkingEntryId={forkingEntryId}
              editingEntryId={editingEntryId}
              handleFork={handleFork}
              handleEdit={handleEdit}
              modelNames={modelNames}
              messageCwd={messageCwd}
              onOpenFile={onOpenFile}
              sessionId={session?.id ?? sessionIdRef.current ?? undefined}
              toolCallsDefaultCollapsed={toolCallsDefaultCollapsed}
              hideToolActivity={hideToolActivity}
              neverFoldActivity={neverFoldActivity}
              showToolCallsUnfolded={showToolCallsUnfolded}
              expandThinkingByDefault={expandThinkingByDefault}
              hideThinkingBlock={hideThinkingBlock}
              visibleCount={visibleCount}
              following={follow.following}
              sentinelRef={sentinelRef}
              handleLoadMoreClick={handleLoadMoreClick}
            />
            <ChatLiveTail
              status={runStatus}
              fold={runFold}
              held={promptPending ? heldBubbles.filter((held) => held.mode === "prompt").map(renderHeld) : null}
              deferredBash={deferredBash}
              pendingBash={pendingBash}
              sessionId={session?.id ?? sessionIdRef.current ?? undefined}
            />

            {/* After the live turn, in submission order: what omp does not have yet. */}
            {(promptPending ? heldBubbles.filter((held) => held.mode !== "prompt") : heldBubbles).map(renderHeld)}

            {/* Room for the attachment chips over the transcript's bottom edge: the last line ends above them. */}
            <div data-attachment-room style={{ height: attachmentOverlay.height }} />
            </div>
          </div>
        </div>
        {!follow.nearBottom && (
          <button
            type="button"
            onClick={follow.jump}
            title={t("chatWindow.scrollToBottom")}
            aria-label={t("chatWindow.scrollToBottom")}
            className="chat-scroll-bottom ui-focus-ring"
            style={{ position: "absolute", right: isMobile ? 16 : 48, bottom: 16 + attachmentOverlay.height, zIndex: 35, display: "flex", alignItems: "center", justifyContent: "center", width: 36, height: 36, padding: 0, border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text-muted)", cursor: "pointer", boxShadow: "var(--shadow-pop)" }}
          >
            <ArrowDown size={15} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
        <PromptTimeline
          prompts={promptTimeline.prompts}
          activeKey={promptTimeline.activeKey}
          pendingKey={promptTimeline.pendingKey}
          touch={promptTimeline.touch}
          scroller={scrollContainerRef}
          onPick={promptTimeline.onPick}
        />
        {/* Lies over the transcript and reserves no room in it, offline included: the chat must not move when the pill
            comes or goes. A session the server no longer has clears `data`: nothing is up to date then. */}
        {data && (
          <CacheStatusBanner
            key={session?.id ?? sessionIdRef.current}
            state={cacheState}
            cachedAt={cachedAt}
            onRetry={retrySession}
            bottom={8 + attachmentOverlay.height}
          />
        )}
        {/* The composer's attachment chips (ChatInput portals them into the inner column) lie over the transcript's
            bottom edge instead of cutting it with a band of their own. The strip takes no pointer, so the transcript
            between the chips stays readable, clickable and scrollable; each chip takes its own. Whatever sits between
            the transcript and the input (the work row, an attached question, the goal bar) stays clear. */}
        <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, zIndex: 36, padding: `0 ${CHAT_COLUMN_PADDING}px`, pointerEvents: "none" }}>
          <div ref={attachmentOverlay.setLayer} data-attachment-layer style={{ maxWidth: isMobile ? CHAT_COLUMN_MAX_WIDTH : CHAT_COLUMN_MAX_WIDTH_DESKTOP, margin: "0 auto", display: "flow-root" }} />
        </div>
      </div>

      <SelectionMenu transcriptRef={scrollContainerRef} onAddToChat={handleAddSelectionToChat} />

      {/* Minimized pill bar - shown when composer is collapsed */}
      {composerMinimized && (
        <MinimizedComposerBar
          draftKey={draftKey}
          isStreaming={sessionBusy}
          isCompacting={isCompacting}
          statusText={composerStatusText}
          expandRef={minimizedExpandRef}
          onExpand={handleExpand}
          onAbort={handleAbort}
          onAbortCompaction={handleAbortCompaction}
        />
      )}

      {/* Full composer - always mounted; hidden when minimized to preserve ref + state.
          A flex column that may shrink: when the panels + widgets + input are
          taller than the viewport (soft keyboard up, Tasks expanded), the
          panels block below scrolls and the input stays reachable instead of
          being clipped off the bottom. */}
      <div className="relative" style={{ display: composerMinimized ? "none" : "flex", flexDirection: "column", minHeight: 0 }}>
        {/* The work popover, over the end of the transcript and directly above the row: a child of the composer wrapper, not
            of the composer's scrollable panels box, so no overflow:auto ancestor clips it; the chat container's overflow
            holds it inside the chat area. Its max height keeps it between the chat header and the row. */}
        {workPanelOpen && workToShow && (
          <div
            className="work-popover-anchor"
            style={{ padding: `0 ${CHAT_COLUMN_PADDING}px` }}
          >
            <div style={{ maxWidth: CHAT_COLUMN_MAX_WIDTH, margin: "0 auto" }}>
              <WorkPopover
                {...workBody}
                onSelectSubagent={openSubagentFromPanel}
                onClose={closeWorkPanel}
                onPanelChange={onWorkPanelChange}
                escapeRef={workEscapeRef}
              />
            </div>
          </div>
        )}
        {/* Minimize chevron above the composer area (not while the phone keyboard is up). */}
        {/* With the work row it sits at that row's right end instead (ComposerPanels). */}
        {!softKeyboardOpen && !hasStatusHostRow && (
          <div style={{ padding: `0 ${CHAT_COLUMN_PADDING}px`, flexShrink: 0 }}>
            <div style={{ maxWidth: CHAT_COLUMN_MAX_WIDTH, margin: "0 auto", display: "flex", justifyContent: "center" }}>
              {/* The negative margin keeps the chevron centred, where the thumb expects it. */}
              {showGoal && <GoalIconButton onClick={showGoal} style={{ width: 44, height: 24, marginLeft: -44, borderRadius: 4 }} />}
              <button
                type="button"
                onClick={handleMinimize}
                title={t("chatWindow.minimizeComposer")}
                aria-label={t("chatWindow.minimizeComposer")}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center",
                  width: 44, height: 24,
                  background: "none", border: "none",
                  color: "var(--text-dim)",
                  cursor: "pointer", padding: 0,
                  borderRadius: 4,
                  transition: "color var(--dur-fast) var(--ease-out-warm), background var(--dur-fast) var(--ease-out-warm)",
                }}
                onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text-muted)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; e.currentTarget.style.background = "none"; }}
              >
                <ChevronsDown size={14} strokeWidth={1.8} />
              </button>
            </div>
          </div>
        )}
        <div
          style={{
            padding: `0 ${CHAT_COLUMN_PADDING}px`,
            minHeight: 0,
            overflowY: "auto",
          }}
        >
          <div style={{ maxWidth: CHAT_COLUMN_MAX_WIDTH, margin: "0 auto" }}>
            {extensionDialog && (
              <div style={{ marginBottom: 8 }}>
                <ExtensionDialog
                  key={extensionDialog.id}
                  request={extensionDialog}
                  onRespond={respondToExtensionUi}
                  attached
                />
              </div>
            )}
            <ComposerPanels
              todoPhases={todoPhases}
              subagents={subagents}
              wakeups={wakeups}
              wakeupsPaused={wakeupsPaused}
              btw={btwPanel}
              runActive={runActive}
              runStartedAt={runStatus ? runStatus.startedAt : undefined}
              still={cacheState !== "live"}
              liveStatus={runActive ? null : composerStatusText}
              onMinimize={softKeyboardOpen ? undefined : handleMinimize}
              onShowGoal={showGoal}
              panelOpen={workPanelOpen}
              onTogglePanel={toggleWorkPanel}
              onRowKeyDown={handleWorkRowKeyDown}
              rowRef={workRowButtonRef}
            />
            <ExtensionWidgets widgets={belowEditorWidgets} />
          </div>
        </div>
        {/* An open ask is answered (or cancelled) in its panel; hiding the
            composer leaves no doubt where to type. Kept mounted so the
            draft, attachments and a recording survive. */}
        <div ref={hiddenComposerRef} style={{ display: askCoversComposer ? "none" : "contents" }}>{chatInputElement}</div>
      </div>
      </>
      )}
      </div>
  );
}

/** Bytes received so far of the earlier-history download. Decorative: the notice's status says that it loads. */
function HistoryLoadSize() {
  const received = useSessionLoadProgress()?.download?.receivedBytes ?? 0;
  return received > 0 ? <span aria-hidden="true">{formatBytes(received)}</span> : null;
}

function ExtensionStatusBar({ statuses }: { statuses: Array<{ key: string; text: string }> }) {
  if (statuses.length === 0) return null;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 8 }}>
      {statuses.map((status) => (
        <div
          key={status.key}
          className="ui-compact-surface"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            maxWidth: "100%",
            padding: "4px 8px",
            border: "1px solid color-mix(in srgb, var(--accent) 24%, var(--border))",
            borderRadius: "var(--radius-control)",
            background: "color-mix(in srgb, var(--accent) 7%, var(--bg))",
            color: "var(--text-muted)",
            fontSize: 12,
          }}
        >
          <span style={{ color: "var(--accent)", fontFamily: "var(--font-mono)", fontSize: 11 }}>{status.key}</span>
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{renderAnsiLine(status.text, status.key)}</span>
        </div>
      ))}
    </div>
  );
}

function ExtensionWidgets({ widgets }: { widgets: Array<{ key: string; lines: string[] }> }) {
  if (widgets.length === 0) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 8 }}>
      {widgets.map((widget) => (
        <pre
          key={widget.key}
          className="ui-compact-surface"
          role="group"
          aria-label={widget.key}
          title={widget.key}
          style={{ margin: 0, padding: "8px 9px", fontSize: 12, lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "var(--font-mono)" }}
        >
          {widget.lines.map((line, index, allLines) => (
            <Fragment key={index}>
              {renderAnsiLine(line, `${widget.key}-${index}`)}
              {index < allLines.length - 1 ? "\n" : null}
            </Fragment>
          ))}
        </pre>
      ))}
    </div>
  );
}

function HostOfflineBanner({ host }: { host: string }) {
  const { t } = useI18n();
  return (
    <div
      role="status"
      style={{ flexShrink: 0, margin: `0 ${CHAT_COLUMN_PADDING}px 8px`, padding: "7px 10px", border: "1px solid color-mix(in srgb, var(--status-warning) 40%, var(--border))", borderRadius: "var(--radius-control)", background: "color-mix(in srgb, var(--status-warning) 8%, var(--bg))", color: "var(--text)", fontSize: 12, lineHeight: 1.4 }}
    >
      {t("hosts.offlineBanner", { host })}
    </div>
  );
}

function NoticeShelf({ notices, onDismiss, floating = false, align = "left" }: { notices: NoticeItem[]; onDismiss?: (id: string) => void; floating?: boolean; align?: "left" | "right" }) {
  if (notices.length === 0) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: align === "right" ? "flex-end" : "stretch",
        marginBottom: floating ? 0 : 10,
        pointerEvents: floating ? "auto" : undefined,
      }}
    >
      {notices.map((notice, index) => {
        const color = notice.type === "error"
          ? "var(--status-error)"
          : notice.type === "warning"
            ? "var(--status-warning)"
            : notice.type === "success"
              ? "var(--status-success)"
              : "var(--accent)";
        const isError = notice.type === "error";
        return (
          <div
            key={notice.id}
            className="notice-shelf-item"
            style={{
              display: "flex",
              alignItems: isError ? "flex-start" : "center",
              gap: 8,
              minHeight: 36,
              height: isError ? "auto" : 36,
              maxHeight: isError ? 96 : 48,
              marginBottom: index === notices.length - 1 ? 0 : 4,
              overflow: "hidden",
              borderRadius: "var(--radius-control)",
              border: `1px solid ${isError ? "color-mix(in srgb, var(--status-error) 35%, var(--border))" : "color-mix(in srgb, var(--border) 70%, transparent)"}`,
              background: isError ? "color-mix(in srgb, var(--status-error) 7%, var(--bg))" : "var(--bg)",
              color: isError ? "var(--text)" : "var(--text-muted)",
              width: "fit-content",
              maxWidth: "min(100%, 640px)",
              boxShadow: floating ? "var(--shadow-pop)" : "var(--shadow-card)",
              fontSize: 12,
              lineHeight: 1.4,
              transformOrigin: "top center",
              animation: notice.exiting
                ? "notice-shelf-out var(--dur-med) ease-in forwards"
                : "notice-shelf-in var(--dur-med) var(--ease-out-warm) both",
              padding: isError ? "8px 8px 8px 10px" : "0 10px",
            }}
          >
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: "50%",
                background: color,
                flexShrink: 0,
                marginTop: isError ? 6 : 0,
              }}
            />
            <span
              style={{
                padding: isError ? "0" : "8px 0",
                minWidth: 0,
                maxWidth: "100%",
                overflow: "hidden",
                display: isError ? "-webkit-box" : "block",
                WebkitLineClamp: isError ? 3 : undefined,
                WebkitBoxOrient: isError ? "vertical" as const : undefined,
                overflowWrap: "anywhere",
                whiteSpace: isError ? "normal" : "nowrap",
                textOverflow: isError ? "clip" : "ellipsis",
                flex: 1,
              }}
              title={notice.message}
            >
              {notice.message}
            </span>
            {onDismiss && (
              <button
                type="button"
                onClick={() => onDismiss(notice.id)}
                aria-label="Dismiss"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 18,
                  height: 18,
                  padding: 0,
                  border: 0,
                  borderRadius: "var(--radius-control)",
                  background: "transparent",
                  color: "var(--text-dim)",
                  cursor: "pointer",
                  flexShrink: 0,
                  marginTop: isError ? 1 : 0,
                }}
              >
                <span aria-hidden style={{ fontSize: 12, lineHeight: 1 }}>×</span>
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function renderAnsiLine(line: string, keyPrefix: string): ReactNode[] {
  return parseAnsiLine(line).map((segment, index) => (
    Object.keys(segment.style).length > 0
      ? <span key={`${keyPrefix}-${index}`} style={segment.style}>{segment.text}</span>
      : segment.text
  ));
}

function ExtensionCustomPanel({
  request,
  onInput,
  shown,
}: {
  request: UiCustomFrame;
  onInput: (request: UiCustomFrame, data: string) => void;
  shown: boolean;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const displayLines = normalizeCustomPanelLines(request.lines);
  const panelRef = useModalDialog<HTMLDivElement>({
    onClose: () => onInput(request, "\x03"),
    // A hidden panel must not take Escape (which cancels it) or Tab.
    active: shown,
  });

  useEffect(() => {
    if (shown) inputRef.current?.focus();
  }, [request.id, shown]);

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 95,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        background: "var(--overlay-backdrop)",
      }}
    >
      <div
        ref={panelRef}
        aria-label={t("chatWindow.extensionPanel")}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest("button")) inputRef.current?.focus();
        }}
        style={{
          position: "relative",
          width: "min(920px, 100%)",
          maxHeight: "min(760px, calc(100vh - 40px))",
          border: "1px solid var(--border)",
          borderRadius: 8,
          background: "var(--bg)",
          boxShadow: "var(--shadow-modal)",
          overflow: "hidden",
          outline: "none",
        }}
      >
        <textarea
          ref={inputRef}
          aria-label={t("chatWindow.extensionTerminalInput")}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onKeyDown={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing) return;
            const data = toTerminalKeyData(event);
            if (!data) return;
            event.preventDefault();
            event.stopPropagation();
            onInput(request, data);
          }}
          onInput={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing) return;
            const text = event.currentTarget.value;
            event.currentTarget.value = "";
            if (text) onInput(request, text);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const input = event.currentTarget;
            queueMicrotask(() => {
              const text = input.value;
              input.value = "";
              if (text) onInput(request, text);
            });
          }}
          onPaste={(event) => {
            event.preventDefault();
            const text = event.clipboardData.getData("text");
            if (text) onInput(request, asBracketedPaste(text));
          }}
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            padding: 0,
            border: 0,
            opacity: 0,
            pointerEvents: "none",
          }}
        />
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "10px 12px", borderBottom: "1px solid var(--border)" }}>
          <div style={{ color: "var(--text)", fontSize: 13, fontWeight: 650 }}>{t("chatWindow.extensionPanel")}</div>
          <button
            onClick={() => onInput(request, "\x03")}
            style={{
              padding: "5px 9px",
              borderRadius: 6,
              border: "1px solid var(--border)",
              background: "var(--bg-panel)",
              color: "var(--text-muted)",
              cursor: "pointer",
              fontSize: 12,
            }}
          >
            {t("chatWindow.close")}
          </button>
        </div>
        <pre
          style={{
            margin: 0,
            padding: 14,
            maxHeight: "calc(min(760px, 100vh - 40px) - 48px)",
            overflow: "auto",
            background: "var(--bg-panel)",
            color: "var(--text)",
            fontFamily: "var(--font-mono)",
            fontSize: 13,
            lineHeight: 1.45,
            whiteSpace: "pre",
          }}
        >
          {(displayLines.length ? displayLines : [""]).map((line, index, allLines) => (
            <Fragment key={index}>
              {renderAnsiLine(line, `line-${index}`)}
              {index < allLines.length - 1 ? "\n" : null}
            </Fragment>
          ))}
        </pre>
      </div>
    </div>
  );
}

/** Slim pill bar replacing the full composer when minimized. */
const MinimizedComposerBar = memo(function MinimizedComposerBar({ draftKey, isStreaming, isCompacting, statusText, expandRef, onExpand, onAbort, onAbortCompaction }: {
  draftKey?: string;
  isStreaming: boolean;
  isCompacting?: boolean;
  statusText?: string | null;
  expandRef?: Ref<HTMLButtonElement>;
  onExpand: () => void;
  onAbort: () => void;
  onAbortCompaction?: () => void;
}) {
  const { t } = useI18n();

  /* Read draft summary for preview without cloning attachment payloads */
  const summary = draftKey ? getDraftSummary(draftKey) : null;
  const draftText = summary?.text?.trim() || null;
  const hasAttachments = summary?.hasAttachments ?? false;
  return (
    <div style={{ flexShrink: 0, padding: "4px 16px calc(6px + env(safe-area-inset-bottom))" }}>
      <div style={{ maxWidth: CHAT_COLUMN_MAX_WIDTH, margin: "0 auto" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 0,
            height: 36,
            background: "var(--bg)",
            border: "1px solid color-mix(in srgb, var(--border) 70%, transparent)",
            borderRadius: "var(--radius-card)",
            boxShadow: "var(--shadow-card)",
            overflow: "hidden",
          }}
        >
          {/* Expand button - fills remaining space */}
          <button
            ref={expandRef}
            type="button"
            onClick={onExpand}
            title={t("chatWindow.expandComposer")}
            aria-label={t("chatWindow.expandComposer")}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              flex: 1,
              minWidth: 0,
              height: "100%",
              padding: "0 14px",
              background: "none",
              border: "none",
              cursor: "pointer",
              textAlign: "left",
            }}
          >
            <ChevronUp size={14} strokeWidth={1.8} style={{ flexShrink: 0, color: "var(--text-dim)" }} />
            {hasAttachments && (
              <Paperclip size={13} strokeWidth={1.8} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
            )}
            {statusText ? (
              <span style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 7,
                flex: 1,
                minWidth: 0,
                fontSize: 13,
                color: "var(--text-muted)",
              }}>
                <span aria-hidden className="live-status-dot live-pulse inline-block h-2 w-2 shrink-0 rounded-full bg-accent" />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {statusText}
                </span>
              </span>
            ) : (
              <span style={{
                flex: 1,
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                fontSize: 14,
                color: draftText ? "var(--text)" : "var(--text-dim)",
              }}>
                {draftText ?? t("chatInput.placeholder")}
              </span>
            )}
          </button>

          {/* Stop button - sibling, only when agent is running */}
          {isStreaming && (
            <button
              type="button"
              onClick={() => {
                if (isCompacting && onAbortCompaction) onAbortCompaction();
                else onAbort();
              }}
              title={t("chatInput.stopAgent")}
              aria-label={t("chatInput.stopAgent")}
              style={{
                display: "flex", alignItems: "center", gap: 5,
                height: 26,
                padding: "0 12px",
                marginRight: 5,
                background: "var(--accent-strong)",
                border: "none",
                borderRadius: 7,
                color: "var(--on-accent)",
                cursor: "pointer",
                fontSize: 12,
                fontWeight: 600,
                flexShrink: 0,
              }}
            >
              <Square size={9} strokeWidth={0} fill="currentColor" aria-hidden="true" />
              {t("chatInput.stop")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
});
