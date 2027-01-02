"use client";

import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo, useReducer, useSyncExternalStore } from "react";
import type {
  AgentMessage,
  BashExecutionMessage,
  ExitedRpcSession,
  CustomMessage,
  ExtensionStatusItem,
  ExtensionWidgetItem,
  OutboxEntry,
  OutboxMode,
  SessionContext,
  SessionInfo,
  SessionTreeNode,
  ToolResultMessage,
  UiCustomFrame,
  UiDialogRequest,
  UiDialogValue,
  UiPresentationFrame,
  UserMessage,
} from "@/lib/types";
import { normalizeToolCalls } from "@/lib/normalize";
import { hasContentToHold, hasVisibleAssistantContent } from "@/lib/assistant-response";
import { useFollowBottom } from "@/hooks/useFollowBottom";
import { captureScrollDistance } from "@/lib/chat-lazy-load";
import { resolveAvailableThinkingLevels, selectableThinkingLevels, type ThinkingModelMeta } from "@/lib/thinking-levels";
import { HostOfflineError, TransportLostError, getOutboxScope, rememberOutboxScope, sendAgentCommand, setSessionAdvisorSpawn } from "@/lib/agent-client";
import { isLinkUp, type HostStatus } from "@/lib/hosts/host";
import type { HostRow } from "@/lib/hosts/hub";
import type { SessionReadValue } from "@/lib/hosts/session-ops";
import type { WorkspaceFileSource } from "@/lib/workspace-types";
import { LOCAL_HOST_ID, newChatDraftKey, remoteHostId } from "@/lib/project-ordering";
import { clearDraft, getDraft, mergeRecoveredText, recoverDraft, setDraft, toDraftImages, type ChatDraft, type ChatDraftImage } from "@/lib/draft-store";
import { formatExitedSessionNotice, translate } from "@/lib/i18n";
import { formatApiError } from "@/lib/i18n/api-error";
import { toastBtwError, useBtw } from "@/hooks/useBtw";
import { createMessageUpdateCoalescer, type MessageUpdateCoalescer } from "@/lib/message-update-coalescer";
import { displayMessage } from "@/lib/message-delta";
import { isMountNotice, isPassiveToolContext, looksLikeRunningTurn } from "@/lib/chat-transcript-plan";
import { createReconcileGuard, type ReconcileGuard } from "@/lib/reconcile-guard";
import type { BashResultInfo, ClientMessageStatus } from "@/lib/pi-types";
import { getPresetForToolNames, getToolNamesForPreset, type ToolPreset } from "@/lib/tool-presets";
import { getPreferredToolPreset, getSessionToolPreset, setPreferredToolPreset, setSessionToolPreset } from "@/lib/tool-preset-preference";
import { toast } from "@/components/ui/toast";
import { expandWebSlashCommand } from "@/lib/web-slash-commands";
import { createGoal, dropGoal, GoalRefusedError, parseGoalCommand, pauseGoal, resumeGoal, type GoalControls, type GoalOperation, type GoalPort, type GoalRefusal } from "@/lib/web-goal";
import { goalContinuationSettled, readGoalContinuation } from "@/lib/web-goal-settings";
import { useSessionGoal } from "@/hooks/useSessionGoal";
import { formatCompactNumber } from "@/lib/format";
import { validateOutgoingPrompt } from "@/lib/image-attachments";
import { formatGoalElapsed, type ActivePlan } from "@/lib/web-mode-state";
import type { HostToolDefinition, HostUriSchemeDefinition, RpcAvailableSlashCommand, ScheduledPromptInfo, SessionStatsInfo, SlowModeScope, TodoPhase, UsageLimitState } from "@/lib/pi-types";
import { isRecord } from "@/lib/type-guards";
import { subscribeSessionsChanged } from "@/lib/session-change-bus";
import { dropCachedContext, getCachedContext, handlePasswordRequired, scheduleCachedContext, withTimeout } from "@/lib/session-cache";
import { completeSavedAnswer, type SavedAnswer, type SavedCopy } from "@/lib/saved-session";
import { formatSavedParam } from "@/lib/saved-check";
import { isHidden, refreshLockStatus } from "@/lib/lock-store";
import { markLoad, startSessionLoad } from "@/lib/load-timing-client";
import { trackSessionLoad } from "@/lib/session-load-progress";
import { EVENT_STREAM_CLOSED, EVENT_STREAM_OPEN, addToOutbox, dropFromOutbox, newOutboxId, openEventStream, reconcileOutbox, subscribeOutbox, type EventStream, type LocalOutboxEntry, type OutboxStages } from "@/lib/event-stream";
import { createSessionCatchUp, type SessionCatchUp, type SessionLiveFields } from "./useAgentSession-sync";
import type { SessionLiveSnapshot } from "@/lib/session-sync";
import {
  awaitsOmp,
  dropSavedHistory,
  endSubagents,
  isRunningSubagent,
  mergeSubagentRoster,
  parseSubagentActivityEvent,
  parseSubagentLifecycle,
  parseSubagentProgress,
  parseSubagentSnapshot,
  settleSavedSubagents,
  type SubagentActivityEvent,
  type SubagentHistoryEntry,
  type SubagentInfo,
  type SubagentSnapshotLike,
} from "@/lib/subagent-types";

// SubagentInfo lives in lib/subagent-types (shared with the server-side
// history module); keep the export path stable for components.
export type { SubagentInfo } from "@/lib/subagent-types";

// Pure helpers extracted to sibling modules (extraction only — no logic changes).
import { EMPTY_QUEUE, EMPTY_SERVER_OUTBOX, applyOutboxSnapshot, isQueuedWhileShellRunning, markOutboxUncertain, mergeHeldMessages, rememberLocalOutbox, rememberOutboxEntries, representOutboxIds } from "./useAgentSession-queue";
import { readQueueSnapshot, withoutQueuedMessage } from "@/lib/client-message-ids";
import type { QueuedMessages, ServerOutbox } from "./useAgentSession-queue";
import {
  NOTICE_ERROR_VISIBLE_MS,
  NOTICE_EXIT_ANIMATION_MS,
  NOTICE_VISIBLE_MS,
  createNoticeId,
  noticeReducer,
} from "./useAgentSession-notices";
import type { NoticeType } from "./useAgentSession-notices";
import {
  AGENT_STATE_RECONCILE_MS,
  WITHDRAW_BEFORE_ABORT_MS,
  BASH_STATE_RECONCILE_MS,
  EVENT_STREAM_CONNECT_TIMEOUT_MS,
  EVENT_STREAM_RETRY_MAX_MS,
  EVENT_STREAM_RETRY_MIN_MS,
  EVENT_STREAM_SLOW_CONNECT_MS,
  EXTERNAL_RUN_POLL_MS,
  EXTERNAL_RUN_STALE_MS,
  PROMPT_SETTLE_INITIAL_DELAY_MS,
  PROMPT_SETTLE_MAX_MS,
  PROMPT_SETTLE_POLL_MS,
  SUBAGENT_ACTIVITY_BUFFER_MAX,
  EventStreamConnectionError,
  buildOutgoingPrompt,
  delay,
  describeMcpMountNotice,
  extractMessageText,
  historyEntryToSubagentInfo,
  isQuotaLikeError,
  runHostTool,
  normalizeThinkingLevel,
  pruneSubagentIdMap,
  readCompactResult,
  streamReducer,
  INITIAL_STREAMING_STATE,
  isUnknownSlashCommand,
  slashCommandName,
  toSlashCommandInfo,
  toThinkingModelMeta,
} from "./useAgentSession-stream";
import type {
  AgentEvent,
  AgentPhase,
  AgentStateResponse,
  AttachedImage,
  BuiltinSlashCommandResult,
  ChatInputHandle,
  CompactCommandResult,
  CompactResultInfo,
  EventStreamConnectionResult,
  EventStreamConnectionStatus,
  LastAssistantTextResponse,
  ModelEntry,
  ModelsResponse,
  SelectedModel,
  SessionData,
  SlashCommandInfo,
  SlashCommandsResponse,
  ThinkingLevelOption,
} from "./useAgentSession-stream";
// Re-export moved public types so existing `@/hooks/useAgentSession` import paths keep working.
export type {
  AgentPhase,
  AttachedImage,
  BuiltinSlashCommandResult,
  ChatInputHandle,
  CompactResultInfo,
  SessionData,
  SlashCommandInfo,
  ThinkingLevelOption,
} from "./useAgentSession-stream";
export type { HeldMessage, QueuedMessages } from "./useAgentSession-queue";
export type { NoticeItem, NoticeType } from "./useAgentSession-notices";

export type PromptSubmissionResult =
  | { status: "accepted" }
  | { status: "rejected"; recoveryKey?: string }
  | { status: "superseded" };

/** What the composer knows about a prompt that its text no longer shows. */
export interface PromptSendOptions {
  /** Explicit model input (inline files or a recovered queue entry), even when its text starts with `!`. */
  promptOnly?: boolean;
}

const MAX_HANDLED_EDIT_HISTORY_MARKERS = 64;
// A running-channel lookup that failed is retried after 1 s, 2 s and 4 s, then waits for the next frame.
const RUNNING_LOOKUP_RETRIES = 3;

/** Read the error carried by OMP's assistant/error frames without rendering
 * arbitrary payloads as [object Object]. OMP normally puts provider failures
 * on the assistant message (`stopReason: "error"`, `errorMessage`) and then
 * emits a plain `agent_end`, so this must be collected before that terminal
 * frame arrives. */
function readAgentError(value: unknown): string | null {
  if (typeof value === "string") {
    const text = value.trim();
    return text || null;
  }
  if (!isRecord(value)) return null;
  for (const key of ["errorMessage", "error", "message", "detail"]) {
    const text = readAgentError(value[key]);
    if (text) return text;
  }
  return value.stopReason === "error" ? translate("agentSession.responseFailed") : null;
}

function readTerminalAgentError(event: AgentEvent): string | null {
  for (const value of [event.errorMessage, event.error, event.message]) {
    const text = readAgentError(value);
    if (text) return text;
  }
  if (Array.isArray(event.messages)) {
    for (let i = event.messages.length - 1; i >= 0; i -= 1) {
      const text = readAgentError(event.messages[i]);
      if (text) return text;
    }
  }
  return null;
}

type ErrorAssistantSource = { error: string; timestamp: number };

// A terminal envelope can carry an assistant message, or an unrelated error
// field. Equal text alone never establishes that the message caused the error.
function terminalErrorAssistant(event: AgentEvent, error: string): ErrorAssistantSource | null {
  if (readAgentError(event.errorMessage) || readAgentError(event.error)) return null;
  const values = [event.message, ...(Array.isArray(event.messages) ? [...event.messages].reverse() : [])];
  for (const value of values) {
    if (!readAgentError(value)) continue;
    if (isRecord(value) && value.role === "assistant" && typeof value.timestamp === "number"
      && typeof value.errorMessage === "string" && value.errorMessage.trim() === error) {
      return { error, timestamp: value.timestamp };
    }
    return null;
  }
  return null;
}

/** How long omp gets to start a goal turn by itself before the objective is sent. */
const GOAL_TURN_START_MS = 1_500;

const GOAL_REFUSAL_KEYS: Record<GoalRefusal, string> = {
  noActive: "agentSession.goalNoActive",
  noPaused: "agentSession.goalNoPaused",
  noGoal: "agentSession.goalNone",
  budget: "agentSession.goalBudgetUsed",
  busy: "agentSession.goalBusy",
  shell: "agentSession.goalShellRunning",
  loading: "chatInput.stillLoading",
};

// Only a new entry in the latest user turn can represent this run's error.
function currentRunAssistant(context: SessionData["context"], previousEntryIds: readonly string[] | null): AgentMessage | null {
  if (!previousEntryIds) return null;
  const { messages, entryIds } = context;
  const userIndex = messages.findLastIndex((message) => message.role === "user");
  if (userIndex < 0 || !entryIds[userIndex] || previousEntryIds.includes(entryIds[userIndex])) return null;
  for (let i = messages.length - 1; i > userIndex; i -= 1) {
    if (messages[i].role === "assistant") {
      return entryIds[i] && !previousEntryIds.includes(entryIds[i]) ? messages[i] : null;
    }
  }
  return null;
}

/** What a chat screen shows: the server's answer, this browser's saved copy while the server answers, or that copy kept read-only after the server could not be reached. */
export type SessionCacheState = "live" | "cached" | "stale";

/** How long the first load may take while a saved view is on screen before that view is kept read-only. */
const CACHED_LOAD_TIMEOUT_MS = 15_000;
/** How long a load waits for the saved view's read before asking without its check. */
const HYDRATION_WAIT_MS = 250;
/** Between two automatic retries of a chat whose host is up: longer than one may take to fail. */
const AUTO_RETRY_GAP_MS = 60_000;

type SessionStatePayload = {
  running?: boolean;
  state?: AgentStateResponse;
  exited?: ExitedRpcSession;
  outbox?: OutboxEntry[];
  outboxScope?: string;
  outboxSettledIds?: string[];
  nativeSettledIds?: string[];
};
type SessionLoadResult = { context: SessionContext; agentState: SessionStatePayload | null } | null;
type SessionModeSeqs = { autoRetry: number; interrupt: number; autoCompaction: number; steering: number; followUp: number };
/** The fast terminal refresh could not serve this read; fall through to the full session route. */
const LOAD_FULL_FALLBACK = Symbol("session-load-full-fallback");

export interface UseAgentSessionOptions {
  session: SessionInfo | null;
  newSessionCwd: string | null;
  /** Host a fresh chat is created on; a started session carries its own `hostId`. This machine when absent. */
  newSessionHostId?: string;
  newSessionCreationId?: string;
  newSessionPoolId?: string;
  newSessionProjectId?: string;
  /** Frozen ensure_session configuration retained by the existing navigation view. */
  newSessionInitialization?: string;
  onNewSessionInitialization?: (body: string) => void;
  /** Global omp default (`advisor.enabled` in settings): brand-new chats start
   *  with this until the user toggles the per-chat Advisor switch. Existing
   *  sessions keep their own stored choice. */
  advisorDefault?: boolean;
  onAgentEnd?: () => void;
  onSessionCreated?: (session: SessionInfo) => void;
  onSessionForked?: (newSessionId: string) => void;
  /** The server confirmed this conversation moved files, not a fork or navigation. */
  onSessionMoved?: (oldId: string, newId: string, sourceDraft?: ChatDraft) => void;
  /** The first load of this session found it gone (404), whether or not a saved copy was on screen. */
  onSessionGone?: (sessionId: string) => void;
  /** How long the first load may take while a saved view is on screen before that view is kept read-only ("stale"). */
  cachedLoadTimeoutMs?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  modelsRefreshKey?: number;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  /** Registers an action that lazily starts the session and loads its system prompt. */
  onSystemPromptLoaderChange?: (loader: (() => Promise<void>) | null) => void;
  onSessionStatsPanelOpen?: () => void;
  setToolPreset?: (preset: "none" | "default" | "full") => void;
  /** Opens a file in the web UI's file viewer (used by the open_file host tool). */
  onOpenFile?: (filePath: string, name: string, source: WorkspaceFileSource) => void;
  /** Handles the open_url host tool (may ask the user first); returns the result text. */
  onOpenUrl?: (url: string) => string;
}

/** Correlation distinguishes identical submitted intents; legacy echoes still dedupe by native timestamp and text. */
function isSameUserMessage(message: AgentMessage, other: AgentMessage): boolean {
  return message.role === "user" && other.role === "user" && message.timestamp === other.timestamp
    && (!(message.clientMessageId || other.clientMessageId) || message.clientMessageId === other.clientMessageId)
    && extractMessageText(message as Partial<AgentMessage>) === extractMessageText(other as Partial<AgentMessage>);
}

function isSameNativeMessage(message: AgentMessage, other: AgentMessage): boolean {
  return (message.role === "user" || message.role === "custom") && (other.role === "user" || other.role === "custom")
    && message.clientMessageId === other.clientMessageId && message.role === other.role
    && message.timestamp === other.timestamp
    && (message.role !== "custom" || (message as CustomMessage).customType === (other as CustomMessage).customType)
    && extractMessageText(message) === extractMessageText(other);
}

/** A message's image blocks as one comparable string: the text alone cannot tell two attachments apart. */
function imageSignature(message: UserMessage | CustomMessage): string {
  if (typeof message.content === "string") return "[]";
  return JSON.stringify(message.content.flatMap((block) => block.type === "image" ? [[block.mimeType, block.data, block.url, block.source]] : []));
}

/** A daemon from before correlation saves history without `clientMessageId`: the same native role, timestamp, type,
 * text and images is still the echo's saved copy. A saved message carrying another intent's ID never is. */
function isSavedCopyOf(saved: AgentMessage, echo: AgentMessage): boolean {
  if ((saved.role !== "user" && saved.role !== "custom") || (echo.role !== "user" && echo.role !== "custom")) return false;
  if (saved.clientMessageId) return isSameNativeMessage(saved, echo);
  return isSameNativeMessage({ ...saved, clientMessageId: echo.clientMessageId }, echo) && imageSignature(saved) === imageSignature(echo);
}

/** Toast a send its connection stopped: the host's link (HostOfflineError) or
 *  this browser's session socket (TransportLostError). True when it may have
 *  left and still run, so the composer must not offer it again; null for any
 *  other error, which the caller reports itself. `promptIssued` false: the error
 *  came from a command before the prompt (get_state, set_model), so nothing was
 *  sent that could still run and the text goes back. */
function toastStoppedSend(error: unknown, promptIssued = true): boolean | null {
  if (error instanceof TransportLostError) {
    if (!promptIssued) return null;
    toast.info(translate("agentSession.transportLostMaybeSent"));
    return true;
  }
  if (!(error instanceof HostOfflineError)) return null;
  if (error.mayHaveRun && promptIssued) toast.info(translate("agentSession.hostOfflineMaybeSent", { detail: error.message }));
  else toast.error(translate("agentSession.hostOfflineSend", { detail: error.message }));
  return error.mayHaveRun && promptIssued;
}

// Older history and web-state payloads use "off" when omp never reported a level.
function observedLevel(source?: Pick<AgentStateResponse, "thinkingLevel" | "observedThinkingLevel">): string | undefined {
  return source?.observedThinkingLevel ?? (source?.thinkingLevel !== "off" ? source?.thinkingLevel : undefined);
}

/** How long the confirmation reads after a thinking command may take. The native acknowledgement is already bounded
 * at 30 s, so a stalled state or metadata read must not keep the picker disabled past it. */
export const THINKING_CONFIRM_TIMEOUT_MS = 30_000;

/** How long a thinking pick waits for the next one before its command goes, so stepping over several levels with
 *  Shift+Tab sends one command. A message on its way flushes it at once. */
export const THINKING_COALESCE_MS = 250;

/** How long a send waits at most, counted from the thinking command's own start. Until then the message is stored
 *  nowhere, so this stays short. Omp having to start first takes longer and needs no wait: the command is already with
 *  the server, which hands it to the starting omp before it delivers the message. */
const THINKING_SEND_WAIT_MS = 2_000;

/** A thinking level the user picked for a session and omp has not confirmed yet. `level` undefined asks omp for its own
 *  next level (a model whose ladder is unknown here), so there is nothing to show for it. */
interface ThinkingWish {
  level: ThinkingLevelOption | undefined;
}

/** A session's thinking changes on their way to omp: the chain sending them (null once idle), the command it sent last
 *  (its wish, when it went and its answer, before the read-back), the coalescing timer and the callers waiting for the
 *  change they made to settle. */
interface ThinkingQueue {
  delivery: Promise<void> | null;
  command: { wish: ThinkingWish; sentAt: number; answered: Promise<void>; done: boolean } | null;
  timer: ReturnType<typeof setTimeout> | null;
  waiters: Set<() => void>;
}

// Wishes and queues live outside the hook: a chat switch unmounts the hook that made a pick (ChatWindow is keyed by
// session), while its command must still reach its session, alone, and a chat mounted meanwhile must show the wish.
const thinkingWishes = new Map<string, ThinkingWish>();
const thinkingQueues = new Map<string, ThinkingQueue>();
let thinkingWishesRevision = 0;
const thinkingWishListeners = new Set<() => void>();
function setThinkingWish(sid: string, wish: ThinkingWish | null) {
  if (wish) thinkingWishes.set(sid, wish);
  else thinkingWishes.delete(sid);
  thinkingWishesRevision += 1;
  for (const notify of thinkingWishListeners) notify();
}

/** What the chat showing a session lends a thinking command that settles after a chat switch (the sending chat may be
 *  unmounted by then): its confirming read of the level and its notice board. Keyed by session. */
interface ThinkingReader {
  confirm: (sid: string) => Promise<string | undefined>;
  notify: (notice: { message: string; type?: NoticeType }) => void;
}
const thinkingReaders = new Map<string, ThinkingReader>();
function subscribeThinkingWishes(notify: () => void) {
  thinkingWishListeners.add(notify);
  return () => { thinkingWishListeners.delete(notify); };
}
/** Drops every wish and queue with whatever is still in flight for them: a test's fresh world. */
export function resetThinkingDelivery() {
  thinkingWishes.clear();
  thinkingQueues.clear();
  thinkingReaders.clear();
  thinkingWishesRevision += 1;
}

/** Aborts after `ms` unless cancelled: an AbortController and a timer, not AbortSignal.timeout, because older
 * browsers lack it. */
export function thinkingConfirmDeadline(ms = THINKING_CONFIRM_TIMEOUT_MS): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, cancel: () => clearTimeout(timer) };
}

async function readSessionMetadata(sid: string, signal?: AbortSignal): Promise<Pick<SessionReadValue, "info" | "leafId"> | undefined> {
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}?meta=1`, signal ? { signal } : undefined);
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

function thinkingDeliveryUnknown(error: unknown): boolean {
  if (error instanceof HostOfflineError) return error.mayHaveRun;
  if (error instanceof TransportLostError || error instanceof TypeError) return true;
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"
    || ("code" in error && (error.code === "thinking_level_timeout" || error.code === "session_unresponsive")));
}

/** The held `!` runs omp has not recorded yet. A recorded run is a run of the
 * command stamped after `after`, the newest omp stamp this tab had seen when it
 * was sent (both omp's clock, so older runs never match in any view); each
 * recorded run settles one held entry, oldest first, and `settled` holds the
 * runs (`stamp:command`) that already settled one. Adds the runs it matches. */
function unrecordedHeldBash<T extends { command: string; after: number }>(messages: AgentMessage[], held: T[], settled: Set<string>): T[] {
  return held.filter((entry) => {
    const run = messages.find((message) => message.role === "bashExecution" && message.command === entry.command
      && (message.timestamp ?? 0) > entry.after && !settled.has(`${message.timestamp}:${message.command}`));
    if (run) settled.add(`${run.timestamp}:${entry.command}`);
    return !run;
  });
}
function reconcileConfirmedLocalOutbox(sessionId: string, localEntries: LocalOutboxEntry[], confirmedIds: ReadonlySet<string>): Promise<void> {
  const ids = localEntries.filter((entry) => entry.sessionId === sessionId && entry.replaces !== undefined && confirmedIds.has(entry.id)).map((entry) => entry.id);
  return ids.length ? reconcileOutbox(sessionId, ids) : Promise.resolve();
}

export function useAgentSession(opts: UseAgentSessionOptions) {
  const {
    session, newSessionCwd, newSessionHostId, newSessionCreationId, newSessionPoolId, newSessionProjectId, newSessionInitialization, onNewSessionInitialization, advisorDefault, onAgentEnd, onSessionCreated, onSessionForked, onSessionMoved,
    modelsRefreshKey, onBranchDataChange, onSystemPromptChange, onSystemPromptLoaderChange, onSessionStatsPanelOpen,
    onOpenFile, onOpenUrl,
  } = opts;
  const pooled = Boolean(newSessionPoolId && newSessionProjectId && newSessionCreationId);
  const isNew = session === null && (newSessionCwd !== null || Boolean(newSessionCreationId || newSessionPoolId || newSessionProjectId));

  const [data, setData] = useState<SessionData | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [error, setError] = useState<string | null>(null);
  // What the screen holds: "live" came from the server; "cached" is this browser's saved tip view while the server has
  // yet to answer; "stale" is that saved view kept read-only after the server could not be reached.
  const [cacheState, setCacheState] = useState<SessionCacheState>("live");
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  // A saved view is on screen and no server answer has replaced it.
  const cachedViewRef = useRef(false);
  // The server answered (a page, or a 404): a saved view read after that must not be shown.
  const serverAnsweredRef = useRef(false);
  // The read of the saved view: a load waits a moment for it, to send its check, and a failed first load waits for it
  // before choosing between "stale" and the error screen.
  const hydrationRef = useRef<Promise<void> | null>(null);
  // The saved view on screen, until the server has answered: what a read may leave to it.
  const savedCopyRef = useRef<(SavedCopy & { sid: string }) | null>(null);
  // The first server answer was handed to React and is not on the screen yet (the end of a session-open timing).
  const paintingRef = useRef(false);
  const sessionHostRef = useRef(session?.hostId);
  sessionHostRef.current = session?.hostId;
  const onSessionGoneRef = useRef(opts.onSessionGone);
  onSessionGoneRef.current = opts.onSessionGone;
  const cachedLoadTimeoutRef = useRef(opts.cachedLoadTimeoutMs ?? CACHED_LOAD_TIMEOUT_MS);
  cachedLoadTimeoutRef.current = opts.cachedLoadTimeoutMs ?? CACHED_LOAD_TIMEOUT_MS;
  const [activeLeafId, setActiveLeafId] = useState<string | null>(null);
  const [confirmedMessages, setMessages] = useState<AgentMessage[]>([]);
  // A new chat's first prompt, shown until omp's session has it (existing sessions hold theirs in the outbox).
  const [optimisticUserMessage, setOptimisticUserMessage] = useState<AgentMessage | null>(null);
  // omp's echo of a user message, shown until the transcript catch-up has its saved copy (same omp timestamp): the echo
  // is a frame, the copy arrives over HTTP a moment later, and the held bubble it replaces is already gone.
  const [echoedUserMessage, setEchoedUserMessage] = useState<AgentMessage | null>(null);
  const [correlatedMessages, setCorrelatedMessages] = useState<{ sessionId: string; message: AgentMessage; epoch: number }[]>([]);
  const [showCorrelatedMessages, setShowCorrelatedMessages] = useState(true);
  // Each echo is stamped with the rewind count when it arrives. A native history rewind makes the echoes before it stale:
  // `pruneBeforeEpochRef` is the first epoch that survives, applied by the next readable history (a failed reload keeps
  // them), so an echo received after the rewind began is never pruned. 0 = no rewind pending.
  const rewindEpochRef = useRef(0);
  const pruneBeforeEpochRef = useRef(0);
  const messages = useMemo(() => {
    const pending = optimisticUserMessage ?? echoedUserMessage;
    const base = pending ? [...confirmedMessages, pending] : confirmedMessages;
    const native = showCorrelatedMessages ? correlatedMessages.filter((entry) => entry.sessionId === session?.id
      && !base.some((message) => isSavedCopyOf(message, entry.message))).map((entry) => entry.message) : [];
    return native.length ? [...base, ...native] : base;
  }, [confirmedMessages, optimisticUserMessage, echoedUserMessage, correlatedMessages, showCorrelatedMessages, session?.id]);
  const confirmedMessagesRef = useRef(confirmedMessages);
  confirmedMessagesRef.current = confirmedMessages;
  const [entryIds, setEntryIds] = useState<string[]>([]);
  const [showPreCompactionHistory, setShowPreCompactionHistory] = useState(false);
  /** The switch under way or failed: "earlier" shows the whole conversation, "compact" returns to the compact view. It loads from the click until
   *  the replacement list is on screen, and a failed one stays until retried. Null when neither. */
  const [historyViewLoad, setHistoryViewLoadState] = useState<{ status: "loading" | "failed"; target: "earlier" | "compact" } | null>(null);
  const historyViewLoadRef = useRef(historyViewLoad);
  const setHistoryViewLoad = useCallback((next: { status: "loading" | "failed"; target: "earlier" | "compact" } | null) => {
    historyViewLoadRef.current = next;
    setHistoryViewLoadState(next);
  }, []);
  /** The list that was on screen when the switch was clicked: the switch ends with the first list that replaces it. */
  const historyViewBeforeRef = useRef(confirmedMessages);
  /** The newest switch: an older one's outcome must not clear the state of a newer one. */
  const historySwitchSeqRef = useRef(0);
  /** How far from the end the reader was when the switch's list was about to commit, so their rows stay in view. */
  const historyScrollDistanceRef = useRef<number | null>(null);
  const [streamState, dispatch] = useReducer(streamReducer, INITIAL_STREAMING_STATE);
  // Finished messages the transcript now holds are its rows: the renderer already skips the copies.
  useLayoutEffect(() => {
    if (streamState.unsaved.length > 0) dispatch({ type: "release", committed: confirmedMessages });
  }, [confirmedMessages, streamState.unsaved]);
  // False until the first state read answered: only then is it known whether a run is on.
  const [liveStateKnown, setLiveStateKnown] = useState(!session);
  // Latest streaming snapshot for event handlers that must not close over a
  // stale streamState (quota error stamping onto the live assistant bubble).
  const streamStateRef = useRef(streamState);
  streamStateRef.current = streamState;
  const [agentRunning, setAgentRunning] = useState(false);
  // The run was learned from omp's state, already going, not seen starting here.
  const [runAttached, setRunAttached] = useState(false);
  // The latest link-status change the session's host reported; tagged with the
  // session so a frame never outlives the chat it described.
  const [hostFrame, setHostFrame] = useState<{ sessionId: string | null; status: HostStatus } | null>(null);
  const [bashRunning, setBashRunning] = useState(false);
  const [pendingBash, setPendingBash] = useState<{ command: string; excludeFromContext: boolean } | null>(null);
  // `!` results from a running turn: omp holds them back until a later prompt
  // starts, so until the transcript has them they show from here, like the
  // terminal's pending block. `after` is the newest omp stamp this tab had
  // seen when it was sent; it only grows, so a history view cannot lower it.
  const [heldBash, setHeldBash] = useState<{ message: BashExecutionMessage; command: string; after: number }[]>([]);
  const newestStampRef = useRef(0);
  const newestStamp = useMemo(() => confirmedMessages.reduce((newest, message) => Math.max(newest, message.timestamp ?? 0), 0), [confirmedMessages]);
  newestStampRef.current = Math.max(newestStampRef.current, newestStamp);
  // Recorded runs that already settled a held entry, so one run settles one.
  const settledRunsRef = useRef(new Set<string>());
  const deferredBash = useMemo(
    () => unrecordedHeldBash(confirmedMessages, heldBash, new Set(settledRunsRef.current)).map((held) => held.message),
    [heldBash, confirmedMessages],
  );
  // Once the transcript has one, it is done for good: compaction or a branch
  // view without it must not bring the local copy back.
  useEffect(() => {
    const left = unrecordedHeldBash(confirmedMessages, heldBash, settledRunsRef.current);
    if (left.length === heldBash.length) return;
    // Keep entries added since this render.
    setHeldBash((prev) => prev.filter((held) => left.includes(held) || !heldBash.includes(held)));
  }, [confirmedMessages, heldBash]);
  // The message outbox (docs/specs/2026-11-04-message-outbox-design.md): this browser's entries of every session (the
  // event-stream worker's), the server's for this one (`outbox_update`, or the state route's until the first frame),
  // and server confirmations no snapshot has covered yet (the command's answer and the frame race).
  const [localOutbox, setLocalOutbox] = useState<LocalOutboxEntry[]>([]);
  const localOutboxRef = useRef(localOutbox);
  /** How far the worker got with each sending entry's first leg (in memory there, never stored). */
  const [outboxStages, setOutboxStages] = useState<OutboxStages>({});
  const [serverOutbox, setServerOutbox] = useState<ServerOutbox>(EMPTY_SERVER_OUTBOX);
  const serverOutboxRef = useRef(EMPTY_SERVER_OUTBOX);
  const [storedOutbox, setStoredOutbox] = useState<OutboxEntry[]>([]);
  const outboxRevisionRef = useRef(0);
  const handoffReadRef = useRef<{ source: EventStream | null; view: number; revision: number; startedAt: number } | null>(null);
  const reconcileHandoffRef = useRef<() => Promise<void>>(async () => {});
  const markOutboxRepresented = useCallback((ids: Iterable<string>) => {
    const next = representOutboxIds(serverOutboxRef.current, ids);
    if (next === serverOutboxRef.current) return;
    serverOutboxRef.current = next;
    setServerOutbox(next);
  }, []);
  const outboxFrameSeenRef = useRef(false);
  useEffect(() => {
    outboxFrameSeenRef.current = false;
    outboxRevisionRef.current += 1;
    handoffReadRef.current = null;
    setShowCorrelatedMessages(true);
    pruneBeforeEpochRef.current = 0;
  }, [session?.id]);
  // The server's persisted history captured before it dispatched the delivering entry: the next turn's boundary.
  // Keyed by entry: a peer's later poll republishes the same delivering row, whose boundary its run already took.
  const dispatchBaselineRef = useRef<{ id: string; entryIds: string[] } | null>(null);
  const consumedBaselineIdRef = useRef<string | null>(null);
  const takeDispatchBaseline = () => {
    const baseline = dispatchBaselineRef.current;
    dispatchBaselineRef.current = null;
    if (baseline) consumedBaselineIdRef.current = baseline.id;
    return baseline?.entryIds;
  };
  // Set once connectEvents exists: the state route's held messages, and a subscription to follow them.
  const applyStateOutboxRef = useRef<(sid: string, entries: OutboxEntry[], settledIds: string[], nativeSettledIds: string[]) => void>(() => {});
  const heldMessages = useMemo(
    () => mergeHeldMessages(session?.id ?? null, localOutbox, storedOutbox, serverOutbox)
      .map((held) => (held.local && outboxStages[held.id] ? { ...held, stage: outboxStages[held.id] } : held)),
    [session?.id, localOutbox, storedOutbox, serverOutbox, outboxStages],
  );
  // False once this hook instance unmounts: background loops (prompt/bash
  // settlement polling) must not keep firing on a dead instance.
  const hookAliveRef = useRef(true);
  const pendingHostToolControllersRef = useRef(new Map<string, AbortController>());
  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [modelList, setModelList] = useState<ModelEntry[]>([]);
  const [recentModels, setRecentModels] = useState<string[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  /** Model-list requests in a row that never reached ompweb. */
  const [modelsMissed, setModelsMissed] = useState(0);
  const [liveModelMeta, setLiveModelMeta] = useState<ThinkingModelMeta | null>(null);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, string[]>>({});
  const [modelThinkingLevelMaps, setModelThinkingLevelMaps] = useState<Record<string, Record<string, string | null>>>({});
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(null);
  // Start at the default for SSR; hydrate from localStorage in an effect
  // to avoid a server/client mismatch when the user stored a different preset.
  const [toolPreset, setToolPreset] = useState<ToolPreset>("full");
  useEffect(() => { setToolPreset(getPreferredToolPreset()); }, []);
  // The preset the current session was spawned with (#356 item 2): null while
  // the chat is new (nothing spawned yet) or the session's spawn was never
  // recorded in this browser. A running session keeps its tools when the
  // preference changes, so this never follows toolPreset.
  const [sessionToolPreset, setSessionToolPresetState] = useState<ToolPreset | null>(null);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevelOption>("auto");
  const [{ configuredThinkingLevel, observedThinkingLevel }, setSessionThinking] = useState<{
    configuredThinkingLevel?: string; observedThinkingLevel?: string;
  }>({});
  // True only while the branch-to-live confirmation runs: its own flag, so nothing else releases it early.
  const [branchConfirmPending, setBranchConfirmPending] = useState(false);
  const branchConfirmationRef = useRef<symbol | null>(null);
  // The thinking level the user picked for a session and omp has not confirmed yet (module scope, so it outlives the
  // chat that picked it). The composer shows it at once and every other read (polls, events, transcript sync) fills
  // the confirmed pair behind it until the read-back after its command lands.
  useSyncExternalStore(subscribeThinkingWishes, () => thinkingWishesRevision, () => thinkingWishesRevision);
  // A model update need not report a mode or an observation. Only a new
  // value for the same field, or a real branch change, supersedes its read.
  const thinkingModeSeqRef = useRef(0);
  const thinkingObservationSeqRef = useRef(0);
  const branchRevisionRef = useRef(0);
  const [fastModeEnabled, setFastModeEnabled] = useState(false);
  const [fastModeActive, setFastModeActive] = useState<boolean | undefined>(undefined);
  // `/slow` for the active model, as omp reports it: false whenever the model
  // cannot use it, so it is re-read from every state, never carried over.
  // Undefined support = no live omp state; the composer then falls back to
  // the model catalog (see slowModeSupported below).
  const [liveSlowModeSupported, setSlowModeSupported] = useState<boolean | undefined>(undefined);
  const [liveSlowModeEnabled, setSlowModeEnabled] = useState(false);
  const [liveSlowModeScope, setSlowModeScope] = useState<SlowModeScope | undefined>(undefined);
  // omp's shared `providers.anthropic.slowMode` setting, from /api/models.
  const [anthropicSlowMode, setAnthropicSlowMode] = useState(false);
  // omp's provider usage-limit stage (wrap-up allowance / /slow low priority).
  const [usageLimit, setUsageLimit] = useState<UsageLimitState | undefined>(undefined);
  const [liveScheduledPrompts, setScheduledPrompts] = useState<ScheduledPromptInfo[] | undefined>(undefined);
  const scheduledRevisionRef = useRef(0);
  // Runtime session modes returned by get_state and changed via RPC
  // (set_interrupt_mode / set_auto_compaction).
  const [interruptMode, setInterruptMode] = useState<"immediate" | "wait">("immediate");
  const [autoCompactionEnabled, setAutoCompactionEnabled] = useState(true);
  const [autoRetryEnabled, setAutoRetryEnabled] = useState(false);
  // Queue delivery modes (set_steering_mode / set_follow_up_mode).
  const [steeringMode, setSteeringMode] = useState<"all" | "one-at-a-time">("all");
  const [followUpMode, setFollowUpMode] = useState<"all" | "one-at-a-time">("all");
  // Each user change bumps its field's sequence: a state read begun earlier
  // must not overwrite it with an older answer.
  const modeChangeSeqRef = useRef<SessionModeSeqs>({ autoRetry: 0, interrupt: 0, autoCompaction: 0, steering: 0, followUp: 0 });
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts: number; delayMs?: number; startedAt?: number; errorMessage?: string } | null>(null);
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(null);
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [forkingEntryId, setForkingEntryId] = useState<string | null>(null);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<{ provider: string; modelId: string } | null>(null);
  const [pendingModel, setPendingModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [isCompacting, setIsCompacting] = useState(false);
  // omp's own output throughput from get_state. omp reports a number only
  // when it has throughput data (typically around generation); null otherwise.
  const [tokensPerSecond, setTokensPerSecond] = useState<number | null>(null);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [compactResult, setCompactResult] = useState<CompactResultInfo | null>(null);
  const [agentPhase, setAgentPhase] = useState<AgentPhase>(null);
  // In-flight tool executions, keyed by toolCallId: omp reports a tool's output
  // as it runs (`tool_execution_start` / `tool_execution_update` / `_end`), but
  // the matching `toolResult` message only lands when the tool finishes. Until
  // then these entries keep the tool call row live (running indicator + streamed
  // output). The committed toolResult always wins over the live entry, and the
  // entry is dropped as soon as it arrives.
  const [liveToolResults, setLiveToolResults] = useState<Map<string, ToolResultMessage>>(() => new Map());
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  // Every command omp reported, builtins included — the palette hides those,
  // but the unknown-command warning must not flag them (#167). Ref-only: it is
  // consulted at send time and must never re-render the composer.
  const knownSlashCommandNamesRef = useRef<string[]>([]);
  const warnedSlashCommandsRef = useRef(new Set<string>());
  const [noticeState, dispatchNotice] = useReducer(noticeReducer, { visible: [], pending: [] });
  const addNotice = useCallback((notice: { id?: string; message: string; type?: NoticeType }) => {
    const message = notice.message.trim();
    if (!message) return;
    dispatchNotice({
      type: "add",
      notice: {
        id: notice.id ?? createNoticeId(),
        message,
        type: notice.type ?? "info",
      },
    });
  }, []);
  const [sessionStatsOverride, setSessionStatsOverride] = useState<SessionStatsInfo | null>(null);
  const [extensionDialog, setExtensionDialog] = useState<UiDialogRequest | null>(null);
  const extensionDialogClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const locallyAnsweredDialogRef = useRef<UiDialogRequest["id"] | null>(null);
  useEffect(() => () => {
    if (extensionDialogClearTimerRef.current) clearTimeout(extensionDialogClearTimerRef.current);
  }, []);
  const terminalReconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearTerminalReconcileTimer = useCallback(() => {
    if (terminalReconcileTimerRef.current) {
      clearTimeout(terminalReconcileTimerRef.current);
      terminalReconcileTimerRef.current = null;
    }
  }, []);
  useEffect(() => () => {
    clearTerminalReconcileTimer();
  }, [clearTerminalReconcileTimer]);
  /** Upsert (or with `null`, drop) the live entry for one in-flight tool. */
  const setLiveToolResult = useCallback((toolCallId: string, result: ToolResultMessage | null) => {
    setLiveToolResults((prev) => {
      if (result === null) {
        if (!prev.has(toolCallId)) return prev;
        const next = new Map(prev);
        next.delete(toolCallId);
        return next;
      }
      const next = new Map(prev);
      next.set(toolCallId, result);
      return next;
    });
  }, []);
  const clearLiveToolResults = useCallback(() => {
    setLiveToolResults((prev) => (prev.size === 0 ? prev : new Map()));
  }, []);
  // Blocks prompt submission while the initial hydration's live-state fetch is
  // still pending. Without this, showLoading=false after disk messages lets
  // a prompt increment runId before the stale pre-prompt state arrives and
  // clobbers the new run's derived state (model/fast-mode).
  const initialHydrationPendingRef = useRef(false);
  const [extensionCustomUi, setExtensionCustomUi] = useState<UiCustomFrame | null>(null);
  const [extensionStatuses, setExtensionStatuses] = useState<ExtensionStatusItem[]>([]);
  const [extensionWidgets, setExtensionWidgets] = useState<ExtensionWidgetItem[]>([]);
  const [queuedMessages, setQueuedMessagesState] = useState<QueuedMessages>(EMPTY_QUEUE);
  const queuedMessagesRef = useRef<QueuedMessages>(EMPTY_QUEUE);
  // One sequence for every queue source. Each get_state request takes a
  // number when it is sent and each queue_update takes one on arrival; a
  // snapshot applies only if nothing newer has been applied (HTTP responses
  // and SSE frames can arrive in any order).
  const queueSeqRef = useRef(0);
  const queueAppliedSeqRef = useRef(0);
  const updateQueuedMessages = useCallback((next: QueuedMessages) => {
    markOutboxRepresented([...(next.clientMessageIds?.steering ?? []), ...(next.clientMessageIds?.followUp ?? [])].filter((id): id is string => id !== null));
    // Unchanged snapshots keep their identity (the Delete confirmation is
    // bound to the queue object it was opened against).
    if (JSON.stringify(next) === JSON.stringify(queuedMessagesRef.current)) return;
    queuedMessagesRef.current = next;
    setQueuedMessagesState(next);
  }, [markOutboxRepresented]);
  /** Apply a get_state queue snapshot unless a newer snapshot or queue_update was applied. */
  const applyQueueStateSnapshot = useCallback((seq: number, value: unknown) => {
    if (seq <= queueAppliedSeqRef.current) return;
    queueAppliedSeqRef.current = seq;
    updateQueuedMessages(readQueueSnapshot(value) ?? EMPTY_QUEUE);
  }, [updateQueuedMessages]);
  const [subagents, setSubagents] = useState<SubagentInfo[]>([]);
  const subagentsRef = useRef(subagents);
  subagentsRef.current = subagents;
  const [subagentEvents, setSubagentEvents] = useState<Record<string, SubagentActivityEvent[]>>({});
  const [subagentTranscriptVersions, setSubagentTranscriptVersions] = useState<Record<string, number>>({});
  const [todoPhases, setTodoPhases] = useState<TodoPhase[]>([]);
  const [activePlan, setActivePlan] = useState<ActivePlan | null>(null);
  const [advisorActiveAt, setAdvisorActiveAt] = useState(0);
  // Advisor is a per-chat toggle (composer Sparkles + /advisor command): each
  // session remembers its own choice in localStorage. Brand-new chats start
  // from the global `advisor.enabled` default until the user toggles it.
  const [advisorEnabled, setAdvisorEnabled] = useState(advisorDefault ?? false);
  // A toggle flipped on a brand-new chat (no id yet, so nothing persisted)
  // must survive the global default arriving late; the load effect below
  // only applies the default while this is false.
  const advisorTouchedForNewRef = useRef(false);
  const activeSubagentCount = subagents.filter((subagent) => !subagent.saved && subagent.source !== "history" && subagent.status === "started").length;

  const eventSourceRef = useRef<EventStream | null>(null);
  // Closing the transport does not emit onerror. Its pending readiness wait
  // must therefore be settled by the same owner that replaces/unmounts it.
  const cancelEventConnectionRef = useRef<(() => void) | null>(null);
  const reconnectTimerRef = useRef<NodeJS.Timeout | undefined>(undefined);
  const reportedCreationErrorsRef = useRef(new WeakSet<Error>());
  const eventStreamRetryMsRef = useRef<number>(EVENT_STREAM_RETRY_MIN_MS);
  const sessionIdRef = useRef<string | null>(session?.id ?? null);
  const { view: goalView, goal: activeGoal, collapsed: goalCollapsed, update: updateGoal, setCollapsed: setGoalCollapsed } = useSessionGoal(sessionIdRef);
  // The file's goal belongs to the newest branch: an older branch point would show a finished goal as lost.
  const applyFileGoal = useCallback((goal: unknown) => {
    if (!catchUpRef.current?.view().leafId) updateGoal((view) => view.applyFile(goal));
  }, [updateGoal]);
  const goalBusyRef = useRef(false);
  const [goalBusy, setGoalBusy] = useState(false);
  // Turns started while this chat listened; a goal action compares it to see whether omp began one.
  const agentStartCountRef = useRef(0);
  // The goal whose end is being confirmed: the question never carries over to a later goal.
  const [confirmingDropId, setConfirmingDropId] = useState<string | null>(null);
  const setConfirmingGoalDrop = useCallback((open: boolean) => setConfirmingDropId(open ? goalView.shown()?.id ?? null : null), [goalView]);
  const creationBodyRef = useRef<{ json: string; advisor: boolean } | null>(null);
  const createdOwnerRef = useRef<{ cwd: string; hostId?: string } | null>(null);
  const btw = useBtw(sessionIdRef);
  const { applyEvent: applyBtwFrame, refreshHistory: refreshBtwHistory, reconcile: reconcileBtw, openHistory: openBtwHistory, ask: sendBtw } = btw;
  // A btw ask can wait seconds on spawn + SSE attach: a second Enter must not send it twice.
  const btwAskPendingRef = useRef(false);
  // Guards stale branch/leaf context responses: two rapid navigate clicks must
  // not let the older response overwrite the newer branch's messages.
  const contextRequestSeqRef = useRef(0);
  // Concurrent loadSession calls for one session and fence share one request pair.
  const loadInFlightRef = useRef(new Map<string, {
    promise: Promise<SessionLoadResult>;
    terminal: boolean;
    showLoading: boolean;
    includeState: boolean;
    fenceRunId: number | undefined;
    requestSeq: number;
    runId: number;
  }>());
  // Mirror of the isCompacting state that survives render batching, so two
  // clicks in the same tick cannot double-send a compact command.
  const isCompactingRef = useRef(false);
  // Bumped by every compaction start and end this tab sees (its own, or omp's
  // auto-compaction): a native snapshot requested before the latest one is stale.
  const compactionGenRef = useRef(0);
  // This tab's manual compactions still in flight: omp may not have the command
  // yet, so an idle snapshot cannot release them; the command's settlement does.
  const localCompactionsRef = useRef(0);
  // omp's auto-compaction between its start and end events: a manual compaction
  // settling meanwhile leaves the control to it.
  const autoCompactingRef = useRef(false);
  // Bumped when an Edit starts: a running lookup from before it is stale.
  const editGenRef = useRef(0);
  // The session whose mount load is in flight; running-channel attaches wait for it.
  const mountLoadingRef = useRef<string | null>(null);
  // The running-channel recheck, run when a local operation releases the session.
  const runningRecheckRef = useRef<(() => void) | null>(null);
  const setCompacting = useCallback((value: boolean) => {
    isCompactingRef.current = value;
    setIsCompacting(value);
  }, []);
  // Apply omp's isCompacting from a snapshot requested at compaction generation `gen`.
  const applyNativeCompacting = useCallback((value: boolean, gen: number) => {
    if (compactionGenRef.current !== gen || (!value && localCompactionsRef.current > 0)) return;
    // An idle snapshot also settles an auto-compaction whose end event was missed.
    if (!value) autoCompactingRef.current = false;
    setCompacting(value);
  }, [setCompacting]);
  // A manual compaction this tab sends owns the compacting state until its command settles.
  const beginLocalCompaction = useCallback(() => {
    localCompactionsRef.current += 1;
    compactionGenRef.current += 1;
    setCompacting(true);
  }, [setCompacting]);
  const endLocalCompaction = useCallback(() => {
    localCompactionsRef.current -= 1;
    compactionGenRef.current += 1;
    setCompacting(localCompactionsRef.current > 0 || autoCompactingRef.current);
  }, [setCompacting]);
  // Set while an interrupt-and-reply (abort_and_prompt) is in flight: the
  // aborted turn's terminal agent_end must not tear down the new run that is
  // starting. Cleared on the new run's agent_start (or the intercept itself).
  const interruptReplyPendingRef = useRef(false);
  // Session id with a remove/promote command in flight: one at a time, so a
  // double click cannot act on a second same-text queue entry.
  const queuedRemovalRef = useRef<{ sessionId: string } | null>(null);
  const agentRunningRef = useRef(false);
  const bashRunningRef = useRef(false);
  const forkInFlightRef = useRef(false);
  const editInFlightRef = useRef<{ sessionId: string; pendingHistoryChange: AgentEvent | null } | null>(null);
  // HTTP and SSE can finish in either order, including after another Send or
  // branch selection. Keep completed edit markers beyond the request lifetime.
  const handledEditHistoryRef = useRef<{ sessionId: string; leafIds: Set<string> } | null>(null);
  const bashRecoveryIdRef = useRef(0);
  const handleAgentEventRef = useRef<((event: AgentEvent) => void) | null>(null);
  const executeBashRef = useRef<(command: string, excludeFromContext: boolean) => Promise<void> | undefined>(undefined);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const follow = useFollowBottom(scrollContainerRef, session?.id ?? null);
  const resumeFollow = follow.resume;
  const ensuringNewSessionRef = useRef<Promise<string | null> | null>(null);
  const newSessionPromotedRef = useRef(false);
  // Raw child-session events stream at token rate; coalesce the per-subagent
  // revision bumps to one per animation frame so an open dialog only re-pages
  // once per frame instead of per event.
  const subagentVersionFlushRef = useRef<Set<string> | null>(null);
  const subagentActivityFlushRef = useRef<Map<string, SubagentActivityEvent[]> | null>(null);
  const subagentVersionFlushFrameRef = useRef<number | null>(null);
  const wasRunningForGaugeRef = useRef(false);
  // so a stale get_subagents cannot target a session that was switched away.
  const rosterRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rosterRefreshInFlightRef = useRef<{ sid: string; runId: number; generation: number } | null>(null);
  const promptRunIdRef = useRef(0);
  // An idle snapshot during local startup is not evidence the new prompt finished.
  const promptDispatchPendingRef = useRef(false);
  // Coalesces concurrent reconcileAgentState triggers (15s interval,
  // visibilitychange, online, todo events) into one in-flight request per
  // run — a slow /api/agent/[id] response must not stack stale polls that
  // then overwrite newer state out of order.
  const reconcileGuardRef = useRef<ReconcileGuard | null>(null);
  // timeoutMs: a reconcile GET that never settles (hung connection, lost
  // response) must not block future calibration forever — the guard
  // auto-releases the lock and the next trigger re-issues.
  if (reconcileGuardRef.current === null) reconcileGuardRef.current = createReconcileGuard({ timeoutMs: 30_000 });
  // Last quota-like error seen during the current run, and whether the run
  // produced any assistant content. Used to surface a persistent error when
  // the agent stops without a visible failure.
  const lastQuotaErrorRef = useRef<string | null>(null);
  // Provider failures are carried by the final assistant message in OMP and
  // agent_end itself is often deliberately payload-free. Keep the message
  // until the terminal path can surface it exactly once.
  const lastRunErrorRef = useRef<string | null>(null);
  // Identity of a message-sourced error, not merely an equal-looking error frame.
  const runErrorAssistantRef = useRef<ErrorAssistantSource | null>(null);
  const independentRunErrorRef = useRef<string | null>(null);
  const unconfirmedErrorNoticeRef = useRef<{
    id: string;
    sessionId: string;
    runId: number;
    responseVersion: number;
    previousEntryIds: readonly string[];
    source: ErrorAssistantSource;
  } | null>(null);
  const lastShownExitRef = useRef<string | null>(null);
  const runHadContentRef = useRef(false);
  // Native starts/epoch changes also fence recovery, even without a local send.
  const responseRunVersionRef = useRef(0);
  // Persisted entries preceding a locally submitted run cannot supply its answer.
  // Empty on mount; null while a submitted run's boundary is still being read.
  const runPreviousEntryIdsRef = useRef<string[] | null>([]);
  const slashCommandRunRef = useRef(false);
  // Bumped on every roster clear (run end): in-flight get_subagents/history
  // responses from the finished run must not merge into the cleared (or next
  // run's) roster. The prompt runId alone is not enough — it is not
  // invalidated on terminal.
  const subagentRosterGenerationRef = useRef(0);
  const eventCoalescerRef = useRef<MessageUpdateCoalescer | null>(null);
  if (eventCoalescerRef.current === null) {
    eventCoalescerRef.current = createMessageUpdateCoalescer((event) => {
      handleAgentEventRef.current?.(event as AgentEvent);
    }, undefined, () => catchUpRef.current?.requestMissingBase());
  }
  const eventCoalescer = eventCoalescerRef.current;
  const authoritativeModelSeqRef = useRef(0);
  const modelCommandPendingRef = useRef(0);
  const modelPickSeqRef = useRef(0);
  const [modelSwitchesPending, setModelSwitchesPending] = useState(0);
  const syncActionsRef = useRef<{
    live: (snapshot: SessionLiveSnapshot, fields: SessionLiveFields) => void;
    subscribe: (force: boolean) => boolean;
    metadata: (context: SessionContext, version: number, hasLive?: boolean) => void;
  } | null>(null);
  const catchUpRef = useRef<SessionCatchUp | null>(null);
  const confirmedViewRef = useRef({ leafId: null as string | null, includePreCompaction: false, activeLeafId: null as string | null });
  if (catchUpRef.current === null) {
    catchUpRef.current = createSessionCatchUp({
      sessionId: () => sessionIdRef.current,
      // The edit's HTTP completion owns its reload; old-tail sync snapshots
      // must not race that reload or republish the selected read-only branch.
      scope: () => hookAliveRef.current && !editInFlightRef.current ? `${sessionIdRef.current}:${promptRunIdRef.current}:${contextRequestSeqRef.current}` : null,
      metadataVersion: () => authoritativeModelSeqRef.current,
      history: (context, leafId, metadata) => {
        // The server's own answer replaces a saved view wholesale and ends any read-only state.
        cachedViewRef.current = false;
        serverAnsweredRef.current = true;
        savedCopyRef.current = null;
        setCacheState("live");
        setCachedAt(null);
        confirmedViewRef.current = { ...(catchUpRef.current?.view() ?? { leafId: null, includePreCompaction: false }), activeLeafId: leafId };
        setShowPreCompactionHistory(confirmedViewRef.current.includePreCompaction);
        const pending = unconfirmedErrorNoticeRef.current;
        if (pending && sessionIdRef.current === pending.sessionId && promptRunIdRef.current === pending.runId
          && responseRunVersionRef.current === pending.responseVersion && !catchUpRef.current?.view().leafId) {
          const assistant = currentRunAssistant(context, pending.previousEntryIds);
          if (assistant?.role === "assistant" && assistant.timestamp === pending.source.timestamp
            && assistant.errorMessage?.trim() === pending.source.error) {
            dispatchNotice({ type: "remove", id: pending.id });
            unconfirmedErrorNoticeRef.current = null;
          }
        }
        // Earlier history lands above the rows in view: remember the distance from the end so the reader's rows stay put.
        if (historyViewLoadRef.current?.status === "loading") {
          const container = scrollContainerRef.current;
          historyScrollDistanceRef.current = container ? captureScrollDistance(container.scrollHeight, container.scrollTop) : null;
        }
        setMessages(context.messages);
        markOutboxRepresented([
          ...context.messages.flatMap((message) => (message.role === "user" || message.role === "custom") && message.clientMessageId ? [message.clientMessageId] : []),
          ...(context.persistedClientMessageIds ?? []), ...(context.resolvedClientMessageIds ?? []),
        ]);
        setShowCorrelatedMessages(!catchUpRef.current?.view().leafId);
        const pruneBefore = pruneBeforeEpochRef.current;
        pruneBeforeEpochRef.current = 0;
        setCorrelatedMessages((current) => current.filter((entry) => entry.epoch >= pruneBefore
          && !context.messages.some((message) => isSavedCopyOf(message, entry.message))
          && !((entry.message.role === "user" || entry.message.role === "custom")
            && entry.message.clientMessageId && context.persistedClientMessageIds?.includes(entry.message.clientMessageId))));
        setEntryIds(context.entryIds);
        setData((current) => current ? { ...current, context } : current);
        if (metadata) syncActionsRef.current?.metadata(context, metadata.version, metadata.hasLive);
        if (!agentRunningRef.current) setTodoPhases(context.todoPhases ?? []);
        applyFileGoal(context.goal);
        setActiveLeafId(leafId);
        const previous = runPreviousEntryIdsRef.current && new Set(runPreviousEntryIdsRef.current);
        if (previous && context.messages.some((message, i) => message.role === "user" && !previous.has(context.entryIds[i]))) {
          setOptimisticUserMessage(null);
        }
        setEchoedUserMessage((echoed) => echoed && context.messages.some((message) => isSameUserMessage(message, echoed)) ? null : echoed);
        // The saved toolResult, not native message_end, owns the handoff.
        setLiveToolResults((current) => {
          if (current.size === 0) return current;
          const committedTools = new Set(context.messages.filter((message) => message.role === "toolResult").map((message) => (message as ToolResultMessage).toolCallId));
          if (![...current.keys()].some((id) => committedTools.has(id))) return current;
          return new Map([...current].filter(([id]) => !committedTools.has(id)));
        });
      },
      live: (snapshot, fields) => syncActionsRef.current?.live(snapshot, fields),
      subscribe: (force) => syncActionsRef.current?.subscribe(force) ?? false,
    });
  }
  const catchUp = catchUpRef.current;

  // A switch ends once its list is on screen: one frame after the render that shows it, so the spinner outlives the
  // big render instead of vanishing while the page is still frozen.
  const historyViewShown = historyViewLoad?.status === "loading" && confirmedMessages !== historyViewBeforeRef.current
    && confirmedViewRef.current.leafId === catchUp.view().leafId && confirmedViewRef.current.includePreCompaction === catchUp.view().includePreCompaction;
  useEffect(() => {
    if (!historyViewShown) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setHistoryViewLoad(null));
    });
    return () => cancelAnimationFrame(frame);
  }, [historyViewShown, confirmedMessages, setHistoryViewLoad]);

  const receiveCorrelatedMessage = useCallback((clientMessageId: string, native: AgentMessage) => {
    const sid = sessionIdRef.current;
    if (!sid || !hookAliveRef.current || !clientMessageId || clientMessageId.length > 128
      || catchUp.view().leafId || (native.role !== "user" && native.role !== "custom")) return;
    if (native.role === "custom" && "display" in native && native.display === false) return;
    const message = { ...native, clientMessageId };
    const epoch = rewindEpochRef.current;
    setCorrelatedMessages((current) => {
      if (confirmedMessagesRef.current.some((saved) => isSavedCopyOf(saved, message))) return current;
      const existing = current.findIndex((entry) => entry.sessionId === sid && isSameNativeMessage(entry.message, message));
      return existing < 0 ? [...current, { sessionId: sid, message, epoch }]
        : current.map((entry, index) => index === existing ? { ...entry, message } : entry);
    });
    dispatch({ type: "prompt", timestamp: message.timestamp });
    markOutboxRepresented([clientMessageId]);
    // Its queue chip goes in this render too: omp's queue_update follows a frame later, and the composer would shrink
    // after the transcript had already grown.
    const queued = withoutQueuedMessage(queuedMessagesRef.current, clientMessageId);
    if (queued !== queuedMessagesRef.current) {
      queueAppliedSeqRef.current = ++queueSeqRef.current;
      updateQueuedMessages(queued);
    }
  }, [catchUp, markOutboxRepresented, updateQueuedMessages]);
  /** Stamp a quota error onto the live assistant bubble so it renders as the
   * inline chat error banner (MessageView) instead of toast-only. No-op when
   * nothing is streaming. */
  const surfaceQuotaOnStream = useCallback((errorMessage: string) => {
    const { isStreaming, streamingMessage: current } = streamStateRef.current;
    // A held (finished) reply is no live bubble: stamping it would start a
    // stream again and keep it on screen beside its saved copy.
    if (!isStreaming || !current || current.role !== "assistant") return;
    if (typeof current.errorMessage === "string" && current.errorMessage.trim()) return;
    dispatch({
      type: "update",
      message: { ...current, errorMessage, stopReason: "error" },
    });
  }, []);

  const setToolPresetState = opts.setToolPreset ?? setToolPreset;

  const currentModel = currentModelOverride ?? data?.context.model ?? pendingModel ?? null;
  // For existing sessions, the live state's resolved model wins over the
  // session file's entry: omp may have fallen back to the default model when
  // the recorded one is gone (disabled provider, renamed id), and the file
  // entry then describes a model that is not actually running. pendingModel
  // stays at the bottom (below the file entry) — it only fills the gap while
  // a brand-new session has no file data yet, and a failed new-session
  // set_model must not mask omp's actual resolved model.
  const displayModel = useMemo(
    () =>
      isNew
        ? (newSessionModel ?? newSessionDefaultModel)
        : (currentModelOverride ?? (liveModelMeta
            ? { provider: liveModelMeta.provider, modelId: liveModelMeta.modelId }
            : data?.context.model ?? pendingModel)),
    [isNew, newSessionModel, newSessionDefaultModel, currentModelOverride, liveModelMeta, data?.context.model, pendingModel],
  );

  // The levels the composer's selector offers for the display model, in its order: the cycle hotkey steps them from
  // the level on screen like Shift+Tab does. Null when neither the catalog nor the live state knows the model.
  const thinkingLadder = useMemo(() => {
    const available = displayModel
      ? resolveAvailableThinkingLevels(modelThinkingLevels[`${displayModel.provider}:${displayModel.modelId}`], displayModel, liveModelMeta)
      : null;
    return available ? selectableThinkingLevels(available) : null;
  }, [displayModel, modelThinkingLevels, liveModelMeta]);

  // Without live omp state (new or idle session), predict omp's own answer
  // from the catalog: Claude low priority is the shared config setting
  // (global); the flex tier is per session and starts off.
  const catalogSlowModel = liveSlowModeSupported === undefined && displayModel
    ? modelList.find((m) => m.provider === displayModel.provider && m.id === displayModel.modelId && m.supportsSlowMode)
    : undefined;
  const slowModeSupported = modelSwitchesPending === 0 && (liveSlowModeSupported ?? Boolean(catalogSlowModel));
  const slowModeEnabled = catalogSlowModel ? catalogSlowModel.provider === "anthropic" && anthropicSlowMode : liveSlowModeEnabled;
  const slowModeScope: SlowModeScope | undefined = catalogSlowModel
    ? (catalogSlowModel.provider === "anthropic" ? "global" : "session")
    : liveSlowModeScope;

  const sessionStats = useMemo(() => {
    if (sessionStatsOverride) return sessionStatsOverride;
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    let cost = 0;
    let userMessages = 0;
    let assistantMessages = 0;
    let toolResults = 0;
    let toolCalls = 0;
    for (const msg of messages) {
      if (msg.role === "user") userMessages += 1;
      if (msg.role === "toolResult") toolResults += 1;
      if (msg.role !== "assistant") continue;
      assistantMessages += 1;
      const u = (msg as import("@/lib/types").AssistantMessage).usage;
      toolCalls += (msg as import("@/lib/types").AssistantMessage).content.filter((c) => c.type === "toolCall").length;
      if (!u) continue;
      tokens.input += u.input ?? 0;
      tokens.output += u.output ?? 0;
      tokens.cacheRead += u.cacheRead ?? 0;
      tokens.cacheWrite += u.cacheWrite ?? 0;
      cost += u.cost?.total ?? 0;
    }
    tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
    if (tokens.total === 0 && messages.length === 0) return null;
    return {
      sessionFile: data?.filePath || undefined,
      sessionId: sessionIdRef.current ?? session?.id ?? "",
      sessionName: session?.name,
      userMessages,
      assistantMessages,
      toolCalls,
      toolResults,
      totalMessages: messages.length,
      tokens,
      cost,
      ...(contextUsage ? { contextUsage } : {}),
    } satisfies SessionStatsInfo;
  }, [messages, sessionStatsOverride, contextUsage, data?.filePath, session?.id, session?.name]);

  // Leaving a session drops its goal. A new chat getting its id keeps the goal
  // it was started with, and so does an edit that moved the session to a new id
  // and already loaded its goal.
  useEffect(() => {
    setActivePlan(null);
    const id = session?.id;
    if (!id) return;
    return () => {
      if (sessionIdRef.current === id) updateGoal((view) => view.reset());
    };
  }, [session?.id, updateGoal]);

  // A plan request is in progress only for its current agent turn.
  useEffect(() => {
    if (!agentRunning) setActivePlan(null);
  }, [agentRunning]);

  // First phase that still has unfinished work; null once everything is done
  // (or no todo list exists), which hides the status-line suffix.
  const currentTodoPhase = useMemo(() => {
    for (let index = 0; index < todoPhases.length; index++) {
      const phase = todoPhases[index];
      const tasks = Array.isArray(phase?.tasks) ? phase.tasks : [];
      const done = tasks.filter((task) => task.status === "completed").length;
      if (tasks.some((task) => task.status === "pending" || task.status === "in_progress")) {
        return { name: phase.name, index: index + 1, phaseCount: todoPhases.length, done, total: tasks.length };
      }
    }
    return null;
  }, [todoPhases]);
  // Load the per-session advisor choice on session switch; brand-new chats
  // start from the global default until the user toggles the composer icon.
  useEffect(() => {
    const sid = session?.id;
    if (!sid) {
      setAdvisorEnabled((prev) => (advisorTouchedForNewRef.current ? prev : (advisorDefault ?? false)));
      setSessionToolPresetState(null);
      return;
    }
    advisorTouchedForNewRef.current = false;
    let stored = false;
    try {
      stored = localStorage.getItem(`omp-advisor-enabled:${sid}`) === "true";
    } catch {
      stored = false;
    }
    setAdvisorEnabled(stored);
    // The spawn registry must match before any command POST can lazily start
    // the omp process; localStorage alone would leave resumed sessions dark.
    setSessionAdvisorSpawn(sid, stored);
    // The preset this session was spawned with, if this browser recorded it.
    setSessionToolPresetState(getSessionToolPreset(sid));
  }, [session?.id, advisorDefault]);

  const handleAdvisorChange = useCallback((enabled: boolean) => {
    setAdvisorEnabled(enabled);
    const sid = sessionIdRef.current;
    if (!sid) {
      advisorTouchedForNewRef.current = true;
      return;
    }
    setSessionAdvisorSpawn(sid, enabled);
    try {
      localStorage.setItem(`omp-advisor-enabled:${sid}`, String(enabled));
    } catch {
      // In-memory state still applies for this page load.
    }
  }, []);

  // Merge a batch of roster entries; ordering and live-over-history precedence
  // live in `mergeSubagentRoster` so both rules stay testable outside React.
  const mergeSubagents = useCallback((incoming: SubagentInfo[], options?: { skipNewerThan?: number }) => {
    if (!incoming.length) return;
    const generation = subagentRosterGenerationRef.current;
    const runId = promptRunIdRef.current;
    const sid = sessionIdRef.current;
    setSubagents((prev) => {
      if (subagentRosterGenerationRef.current !== generation || promptRunIdRef.current !== runId || sessionIdRef.current !== sid) return prev;
      return mergeSubagentRoster(prev, incoming, options?.skipNewerThan);
    });
  }, []);

  // Recover the ON-DISK roster from the parent session's task toolResults.
  // Survives page reloads and shows finished runs from previous sessions.
  const refreshSubagentHistory = useCallback(async (sid: string) => {
    const generation = subagentRosterGenerationRef.current;
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/subagents`);
      if (!res.ok) return;
      const data = await res.json() as { subagents?: SubagentHistoryEntry[] };
      // Fence AFTER the awaited json: the session or roster generation may
      // have changed while the response was in flight.
      if (sessionIdRef.current !== sid || subagentRosterGenerationRef.current !== generation) return;
      const entries = (data.subagents ?? []).map(historyEntryToSubagentInfo);
      setSubagents(dropSavedHistory);
      mergeSubagents(entries);
    } catch {
      // Best effort; live frames take precedence while a run is active.
    }
  }, [mergeSubagents]);

  // omp has answered, or cannot: a saved entry it did not confirm no longer runs. It stays in the work row until the
  // session file, asked again because its entry may have lost to the saved one, says what became of it.
  const settleSavedRoster = useCallback((sid: string) => {
    if (!hookAliveRef.current || sessionIdRef.current !== sid || !subagentsRef.current.some(awaitsOmp)) return;
    setSubagents(settleSavedSubagents);
    void refreshSubagentHistory(sid);
  }, [refreshSubagentHistory]);

  // Hydrate the LIVE roster from get_subagents. The registry only holds
  // currently-running subagents, so this fills gaps after an SSE reconnect or
  // a missed lifecycle frame; it never reports finished runs.
  const refreshSubagentRoster = useCallback(async (sid: string) => {
    const requestedAt = Date.now();
    const runId = promptRunIdRef.current;
    const generation = subagentRosterGenerationRef.current;
    const pending = rosterRefreshInFlightRef.current;
    if (pending?.sid === sid && pending.runId === runId && pending.generation === generation) return;
    const request = { sid, runId, generation };
    rosterRefreshInFlightRef.current = request;
    try {
      const result = await sendAgentCommand<{ subagents?: SubagentSnapshotLike[] }>(sid, { type: "get_subagents" });
      // Fence: the request may resolve after the user switched sessions, the
      // run ended and a new prompt started, or the roster was cleared — its
      // snapshot belongs to a different roster generation and must not merge
      // or prune the new one.
      if (!hookAliveRef.current || sessionIdRef.current !== sid || promptRunIdRef.current !== runId || subagentRosterGenerationRef.current !== generation) {
        // Children the end of the run left for omp to confirm still need an answer of their own.
        if (hookAliveRef.current && sessionIdRef.current === sid && subagentsRef.current.some(awaitsOmp)) void refreshRosterRef.current(sid);
        return;
      }
      const snapshots = (result.subagents ?? [])
        .map(parseSubagentSnapshot)
        .filter((subagent): subagent is SubagentInfo => subagent !== undefined);
      // The snapshot is a point-in-time view: never overwrite entries that
      // live frames updated after the request was made (their state is newer).
      mergeSubagents(snapshots, { skipNewerThan: requestedAt });
      // The registry deletes a subagent before get_subagents returns once its
      // lifecycle is terminal, so a live entry missing from the snapshot means
      // a terminal frame was missed over SSE, or that it ended and was seen to.
      // It no longer runs, but stays until the session file's answer replaces it:
      // dropped here, the work row would go and come back. Entries updated AFTER
      // the snapshot was requested are newer than the registry state we got and
      // must survive the prune.
      const liveIds = new Set(snapshots.map((s) => s.id));
      const missing = (s: SubagentInfo) => s.source === "live" && !liveIds.has(s.id) && (s.lastUpdate ?? 0) < requestedAt;
      setSubagents((prev) => {
        if (!hookAliveRef.current || sessionIdRef.current !== sid || promptRunIdRef.current !== runId || subagentRosterGenerationRef.current !== generation) return prev;
        const settled = settleSavedSubagents(prev);
        return settled.some(missing) ? settled.map((s) => (missing(s) ? { ...s, source: "history" as const, saved: true as const } : s)) : settled;
      });
      // Mid-run disk history can gain completed task calls that live frames
      // missed (a child finishing before the subscription attached is deleted
      // from the registry) — re-check so such children appear before agent_end.
      void refreshSubagentHistory(sid);
    } catch {
      // Best effort: subagent_lifecycle/progress frames are the primary source.
      settleSavedRoster(sid);
    } finally {
      if (rosterRefreshInFlightRef.current === request) rosterRefreshInFlightRef.current = null;
    }
  }, [mergeSubagents, refreshSubagentHistory, settleSavedRoster]);
  const refreshRosterRef = useRef(refreshSubagentRoster);
  refreshRosterRef.current = refreshSubagentRoster;

  // Clear per-run activity and cancel its pending rAF. Keep the bounded
  // transcript versions: an open dialog must still observe a child's final
  // revision when its lifecycle and the main agent_end arrive in one batch.
  const resetSubagentActivityState = useCallback(() => {
    if (subagentVersionFlushFrameRef.current !== null) {
      cancelAnimationFrame(subagentVersionFlushFrameRef.current);
      subagentVersionFlushFrameRef.current = null;
    }
    subagentVersionFlushRef.current = null;
    subagentActivityFlushRef.current = null;
    setSubagentEvents({});
    // Versions are capped by pruneSubagentIdMap, including across prompt runs.
  }, []);

  // Monotonic sequence for authoritative model syncs. Every async sync
  // (state fetch, model_changed GET) captures a token at START and only
  // applies its snapshot if it is still the newest — a slow stale response
  // can never clobber a newer one (e.g. an old model_changed GET landing
  // after the user picked another model).
  const beginAuthoritativeModelSync = useCallback((): number => {
    authoritativeModelSeqRef.current += 1;
    return authoritativeModelSeqRef.current;
  }, []);

  const applyLiveModes = useCallback((state: AgentStateResponse, readAt: SessionModeSeqs) => {
    const current = modeChangeSeqRef.current;
    if (state.autoRetryEnabled !== undefined && readAt.autoRetry === current.autoRetry) setAutoRetryEnabled(state.autoRetryEnabled);
    if (state.interruptMode !== undefined && readAt.interrupt === current.interrupt) setInterruptMode(state.interruptMode);
    if (state.autoCompactionEnabled !== undefined && readAt.autoCompaction === current.autoCompaction) setAutoCompactionEnabled(state.autoCompactionEnabled);
    if (state.steeringMode !== undefined && readAt.steering === current.steering) setSteeringMode(state.steeringMode);
    if (state.followUpMode !== undefined && readAt.followUp === current.followUp) setFollowUpMode(state.followUpMode);
  }, []);

  // Authoritative resolved-model sync (model_changed / config_update events,
  // post-command refreshes). A runtime model switch (retry-fallback, prewalk
  // hand-off, /model) supersedes the user's last explicit pick — the composer
  // must reflect the model actually running. `token` guards stale async
  // snapshots; synchronous event payloads apply unconditionally. Returns
  // whether the snapshot was applied — callers must drop ALL state derived
  // from a stale response (including its thinking level), not just the model.
  const applyAuthoritativeModel = useCallback((model: ThinkingModelMeta | null, token?: number): boolean => {
    if (token !== undefined && token !== authoritativeModelSeqRef.current) return false;
    authoritativeModelSeqRef.current += 1;
    setLiveModelMeta(model);
    if (!model) return true;
    setCurrentModelOverride((prev) =>
      prev && (prev.provider !== model.provider || prev.modelId !== model.modelId) ? null : prev
    );
    return true;
  }, []);

  const restoreThinking = useCallback((context: SessionContext) => {
    thinkingModeSeqRef.current += 1;
    thinkingObservationSeqRef.current += 1;
    setSessionThinking({ configuredThinkingLevel: context.configuredThinkingLevel, observedThinkingLevel: observedLevel(context) });
    setThinkingLevel(normalizeThinkingLevel(context.thinkingLevel));
  }, []);

  const applyThinking = useCallback((mode: unknown, observed: unknown) => {
    if (catchUp.view().leafId !== null || (typeof mode !== "string" && typeof observed !== "string")) return;
    if (typeof mode === "string") thinkingModeSeqRef.current += 1;
    if (typeof observed === "string") thinkingObservationSeqRef.current += 1;
    setSessionThinking((prev) => ({
      configuredThinkingLevel: typeof mode === "string" ? mode : prev.configuredThinkingLevel,
      observedThinkingLevel: typeof observed === "string" ? observed
        : typeof mode === "string" && mode !== prev.configuredThinkingLevel ? undefined : prev.observedThinkingLevel,
    }));
    if (typeof observed === "string") setThinkingLevel(observed);
  }, [catchUp]);

  const applyLiveThinking = useCallback((state: AgentStateResponse) => {
    applyThinking(state.configuredThinkingLevel, observedLevel(state));
  }, [applyThinking]);

  // Lightweight live-state sync after composer commands. A command against an
  // idle-disposed session restarts omp, which re-resolves the model from the
  // session file — the freshly resolved model (and clamped thinking level)
  // must reach the composer so the ladder/active level match reality.
  // Answers the configured thinking level a confirming read reported (undefined when it did not).
  const refreshLiveModelState = useCallback(async (
    sid: string, confirmThinking = false, confirmedInitialThinking?: string,
    confirmation?: { signal: AbortSignal; isCurrent: () => boolean },
  ): Promise<string | undefined> => {
    if (confirmation && !confirmation.isCurrent()) return undefined;
    const modeSeqs = { ...modeChangeSeqRef.current };
    const token = beginAuthoritativeModelSync();
    let confirmed: string | undefined;
    const branch = branchRevisionRef.current;
    const observationToken = thinkingObservationSeqRef.current;
    const modeToken = confirmThinking ? ++thinkingModeSeqRef.current : undefined;
    const deadline = confirmation ? undefined : thinkingConfirmDeadline();
    const signal = confirmation?.signal ?? deadline?.signal;
    const goalRead = goalView.beginRead();
    try {
      const [agentState, metadata] = await Promise.all([
        fetch(`/api/sessions/${encodeURIComponent(sid)}/state`, { signal }).then((res) => res.ok ? res.json() as Promise<{ running: boolean; state?: AgentStateResponse }> : null).catch(() => null),
        confirmThinking ? readSessionMetadata(sid, signal) : undefined,
      ]);
      if (!hookAliveRef.current || sessionIdRef.current !== sid || branchRevisionRef.current !== branch || (confirmation && !confirmation.isCurrent())) return confirmed;
      if (agentState) updateGoal((view) => view.applyState(goalRead, agentState));
      const modelCurrent = token === authoritativeModelSeqRef.current;
      if (catchUp.view().leafId === null && modeToken === thinkingModeSeqRef.current) {
        const info = metadata?.info;
        const configured = agentState?.state?.configuredThinkingLevel ?? info?.configuredThinkingLevel ?? (!metadata ? confirmedInitialThinking : undefined);
        const observationCurrent = observationToken === thinkingObservationSeqRef.current;
        const observed = observedLevel(agentState?.state) ?? observedLevel(info);
        setSessionThinking((prev) => ({ configuredThinkingLevel: configured,
          observedThinkingLevel: observationCurrent ? observed : prev.observedThinkingLevel }));
        if (observationCurrent && observed !== undefined) setThinkingLevel(observed);
        confirmed = configured;
      } else if (!confirmThinking && modelCurrent && agentState?.state) applyLiveThinking(agentState.state);
      if (!modelCurrent) return confirmed;
      if (agentState) applyAuthoritativeModel(toThinkingModelMeta(agentState.state?.model), token);
      if (!agentState) return confirmed;
      // Fast mode is family-scoped in omp: switching to a fast-supported
      // model flips the child's state without any event, so the composer
      // toggle must re-sync from the refreshed state.
      if (agentState.state?.fastModeEnabled !== undefined) {
        setFastModeEnabled(agentState.state.fastModeEnabled);
      }
      setFastModeActive(agentState.state?.fastModeActive);
      // No omp process: back to the catalog fallback.
      setSlowModeSupported(agentState.running ? (agentState.state?.slowModeSupported ?? false) : undefined);
      setSlowModeEnabled(agentState.state?.slowModeEnabled ?? false);
      setSlowModeScope(agentState.state?.slowModeScope);
      setUsageLimit(agentState.state?.usageLimit);
      setScheduledPrompts(agentState.state?.scheduledPrompts);
      if (agentState.state) applyLiveModes(agentState.state, modeSeqs);
    } catch {
      // Best effort; the next loadSession/reconcile re-syncs.
    } finally {
      deadline?.cancel();
    }
    return confirmed;
  }, [applyAuthoritativeModel, applyLiveModes, applyLiveThinking, beginAuthoritativeModelSync, catchUp, goalView, updateGoal]);
  const refreshLiveModelStateRef = useRef(refreshLiveModelState);
  refreshLiveModelStateRef.current = refreshLiveModelState;

  const confirmBranchLiveThinking = useCallback(async (sid: string, catchUpFirst = false) => {
    const branch = branchRevisionRef.current;
    const confirmation = Symbol();
    branchConfirmationRef.current = confirmation;
    setBranchConfirmPending(true);
    setSessionThinking({});
    const deadline = thinkingConfirmDeadline();
    const isCurrent = () => !deadline.signal.aborted && branchConfirmationRef.current === confirmation
      && hookAliveRef.current && sessionIdRef.current === sid && branchRevisionRef.current === branch;
    try {
      await Promise.race([
        (async () => {
          if (catchUpFirst) await catchUp.request();
          await refreshLiveModelState(sid, true, undefined, { signal: deadline.signal, isCurrent });
        })(),
        new Promise<void>((resolve) => deadline.signal.addEventListener("abort", () => resolve(), { once: true })),
      ]);
    } finally {
      deadline.cancel();
      if (branchConfirmationRef.current === confirmation) {
        branchConfirmationRef.current = null;
        if (hookAliveRef.current) setBranchConfirmPending(false);
      }
    }
  }, [catchUp, refreshLiveModelState]);

  const loadSessionFull = useCallback(async (sid: string, showLoading = false, includeState = false, fenceRunId?: number, automatic = false): Promise<SessionLoadResult> => {
    const requestSeq = ++contextRequestSeqRef.current;
    catchUp.invalidate();
    const requestRun = promptRunIdRef.current;
    const position = catchUp.position();
    const metadataVersion = includeState ? beginAuthoritativeModelSync() : authoritativeModelSeqRef.current;
    let messagesLoaded = false;
    const isInitialHydration = showLoading && includeState;
    if (isInitialHydration) {
      initialHydrationPendingRef.current = true;
      startSessionLoad();
    }
    // The web-owned outbox remains available when its host cannot serve the transcript.
    // Capture live-state revisions before either read can be overtaken by a newer update.
    const stateRequest = includeState ? {
      token: metadataVersion,
      queueRevision: ++queueSeqRef.current,
      goalRead: goalView.beginRead(),
      modeSeqs: { ...modeChangeSeqRef.current },
      response: fetch(`/api/sessions/${encodeURIComponent(sid)}/state`).then(async (stateRes) => {
        const agentState = await stateRes.json().catch(() => ({})) as SessionStatePayload;
        if (hookAliveRef.current && sessionIdRef.current === sid && contextRequestSeqRef.current === requestSeq
          && promptRunIdRef.current === requestRun && (fenceRunId === undefined || promptRunIdRef.current === fenceRunId)) {
          if (typeof agentState.outboxScope === "string") rememberOutboxScope(agentState.outboxScope);
          if (Array.isArray(agentState.outbox)) applyStateOutboxRef.current(sid, agentState.outbox, agentState.outboxSettledIds ?? [], agentState.nativeSettledIds ?? []);
        }
        return { stateRes, agentState };
      }).catch((e) => {
        console.error("Failed to load agent state:", e);
        return null;
      }),
    } : null;
    // A request that never answers must not leave a saved view in "cached" for good: once one is on screen the server
    // gets this long, then the view is kept read-only with Retry.
    const loadAbort = new AbortController();
    const loadTimer = showLoading ? setTimeout(() => {
      if (cachedViewRef.current) loadAbort.abort(new DOMException("Session load timed out", "TimeoutError"));
    }, cachedLoadTimeoutRef.current) : undefined;
    const progress = showLoading ? trackSessionLoad() : null;
    try {
      if (showLoading) {
        // A saved view stays on screen, read-only, while the server answers; only an empty screen shows the loading state.
        // An automatic retry leaves the error on screen: nobody asked, and there may be a message being written under it.
        if (cachedViewRef.current) setCacheState("cached");
        else if (!automatic) setLoading(true);
      }
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1", deferBodies: "1", tree: "slim" });
      const superseded = () => !hookAliveRef.current || sessionIdRef.current !== sid
        || contextRequestSeqRef.current !== requestSeq || promptRunIdRef.current !== requestRun;
      let saved: SavedCopy | null = null;
      if (showLoading && hydrationRef.current) {
        await withTimeout(hydrationRef.current, HYDRATION_WAIT_MS, undefined);
        if (superseded()) return null;
        if (savedCopyRef.current?.sid === sid && savedCopyRef.current.check) saved = savedCopyRef.current;
      }
      /** One read, naming `copy` so the server may leave out what it holds. Null when there is nothing left to do with it. */
      const read = async (copy: SavedCopy | null): Promise<SavedAnswer | null> => {
        if (copy?.check) params.set("saved", formatSavedParam(copy.check));
        else params.delete("saved");
        let res = await fetch(`/api/sessions/${encodeURIComponent(sid)}?${params}`, showLoading ? { signal: loadAbort.signal } : undefined);
        if (superseded()) return null;
        // The proxy answers a signed-out browser's API call with this 401: what this device saved goes before the login page loads.
        if (res.status === 401 && await handlePasswordRequired(res)) return null;
        // Hidden by the session lock: learn the lock state, which closes this chat. Nothing to report or retry.
        if (res.status === 423) {
          void refreshLockStatus();
          return null;
        }
        if (res.status === 404) {
          // The session is gone, and so is any saved copy of it.
          serverAnsweredRef.current = true;
          savedCopyRef.current = null;
          void dropCachedContext(sid, sessionHostRef.current);
          if (showLoading) {
            setData(null);
            setActiveLeafId(null);
            setMessages([]);
            setError(null);
            if (cachedViewRef.current) {
              cachedViewRef.current = false;
              setEntryIds([]);
              setTodoPhases([]);
              setSubagents([]);
              setCacheState("live");
              setCachedAt(null);
            }
            onSessionGoneRef.current?.(sid);
          }
          return null;
        }
        if (!res.ok) {
          // An unreachable host is named: without a saved view this is all the screen says.
          const body = res.status === 503 ? await res.json().catch(() => null) as { error?: string; code?: string; hostOffline?: boolean } | null : null;
          throw new Error(body?.hostOffline ? formatApiError(body) : `HTTP ${res.status}`);
        }
        if (progress) res = progress.response(res);
        const answer = await res.json() as SavedAnswer;
        return superseded() ? null : answer;
      };
      const answer = await read(saved);
      if (!answer) return null;
      let d = completeSavedAnswer(answer, saved);
      if (!d) {
        // The answer and the copy do not fit together: ask for the whole.
        const whole = await read(null);
        if (!whole) return null;
        d = completeSavedAnswer(whole, null);
        if (!d) throw new Error("The server left out parts of the session that no saved copy holds");
      }
      // A terminal reload for a finished run must not overwrite the messages
      // of a run that started while this fetch was in flight (it would delete
      // the new run's optimistic user bubble).
      if (fenceRunId !== undefined && promptRunIdRef.current !== fenceRunId) return null;
      if (catchUp.view().leafId || catchUp.view().includePreCompaction) {
        await catchUp.request();
        if (!hookAliveRef.current || sessionIdRef.current !== sid || contextRequestSeqRef.current !== requestSeq || promptRunIdRef.current !== requestRun) return null;
        d.context = catchUp.history() ?? d.context;
        setShowPreCompactionHistory(catchUp.view().includePreCompaction);
      } else {
        // The active view is loaded: a switch under way or failed no longer applies.
        if (historyViewLoadRef.current !== null) {
          historySwitchSeqRef.current += 1;
          historyScrollDistanceRef.current = null;
          setHistoryViewLoad(null);
        }
        const fullContext = d.context;
        d.context = catchUp.seed(fullContext, position);
        if (d.context === fullContext) setActiveLeafId(d.leafId);
        setShowPreCompactionHistory(false);
      }
      setData(d);
      cachedViewRef.current = false;
      serverAnsweredRef.current = true;
      savedCopyRef.current = null;
      setCacheState("live");
      setCachedAt(null);
      if (isInitialHydration) {
        markLoad("transcript-live");
        paintingRef.current = true;
      }
      // Recover on-disk subagent history (task toolResults) for this session —
      // populates the composer roster for finished/past runs.
      void refreshSubagentHistory(sid);
      setError(null);
      syncActionsRef.current?.metadata(d.context, metadataVersion);
      applyFileGoal(d.context.goal);

      messagesLoaded = true;
      if (showLoading) setLoading(false);
      if (!stateRequest) {
        settleSavedRoster(sid);
        return { context: d.context, agentState: null };
      }

      try {
        const { token, queueRevision, goalRead, modeSeqs } = stateRequest;
        const reply = await stateRequest.response;
        // The saved copy's running subagents stay in the work row until omp says which of them still run.
        if (!reply?.agentState.running) settleSavedRoster(sid);
        else if (hookAliveRef.current && sessionIdRef.current === sid && subagentsRef.current.some(awaitsOmp)) void refreshSubagentRoster(sid);
        if (!reply) {
          updateGoal((view) => view.applyUnreachable());
          if (showLoading) setLoading(false);
          return { context: d.context, agentState: null };
        }
        const { stateRes, agentState } = reply;
        if (!stateRes.ok) throw new Error(`HTTP ${stateRes.status}`);
        if (!hookAliveRef.current) return null;
        if (sessionIdRef.current !== sid) {
          if (showLoading) setLoading(false);
          return null;
        }
        if (fenceRunId !== undefined && promptRunIdRef.current !== fenceRunId) {
          return null;
        }
        if (contextRequestSeqRef.current !== requestSeq || promptRunIdRef.current !== requestRun) {
          if (showLoading) setLoading(false);
          return null;
        }

        updateGoal((view) => view.applyState(goalRead, agentState));
        const liveState = agentState.state;
        const modelApplied = applyAuthoritativeModel(toThinkingModelMeta(liveState?.model), token);
        if (liveState) {
          if (liveState.contextUsage !== undefined) setContextUsage(liveState.contextUsage ?? null);
          if (liveState.systemPrompt !== undefined) setSystemPrompt(liveState.systemPrompt || null);
          if (modelApplied) applyLiveThinking(liveState);
          if (liveState.fastModeEnabled !== undefined) setFastModeEnabled(liveState.fastModeEnabled);
          setFastModeActive(liveState.fastModeActive);
          setSlowModeSupported(agentState.running ? (liveState.slowModeSupported ?? false) : undefined);
          setSlowModeEnabled(liveState.slowModeEnabled ?? false);
          setSlowModeScope(liveState.slowModeScope);
          setUsageLimit(liveState.usageLimit);
          setScheduledPrompts(liveState.scheduledPrompts);
          applyLiveModes(liveState, modeSeqs);
          if (liveState.extensionStatuses !== undefined) setExtensionStatuses(liveState.extensionStatuses ?? []);
          if (liveState.extensionWidgets !== undefined) setExtensionWidgets(liveState.extensionWidgets ?? []);
          if (liveState.todoPhases !== undefined) setTodoPhases(liveState.todoPhases ?? []);
          applyQueueStateSnapshot(queueRevision, liveState.queuedMessages);
        } else if (!agentState.running) {
          setSlowModeSupported(undefined);
          applyQueueStateSnapshot(queueRevision, null);
        }
        if (showLoading) setLoading(false);
        return { context: d.context, agentState };
      } catch (e) {
        console.error("Failed to load agent state:", e);
        if (sessionIdRef.current === sid) updateGoal((view) => view.applyUnreachable());
        if (showLoading) setLoading(false);
        return { context: d.context, agentState: null };
      } finally {
        if (isInitialHydration) initialHydrationPendingRef.current = false;
      }
    } catch (e) {
      // loadSession runs fire-and-forget as a background reconciler (file
      // watcher, agent_end, bash, compaction) with showLoading=false. A
      // transient failure there must not replace the chat with an error
      // screen — only surface it when the user is actively waiting.
      if (showLoading) {
        // A saved view stays, read-only, when the server cannot be reached; only an empty screen becomes the error screen.
        await hydrationRef.current;
        if (cachedViewRef.current) setCacheState("stale");
        else {
          setError(String(e));
          settleSavedRoster(sid);
        }
      } else {
        console.warn("Background loadSession failed:", e);
        settleSavedRoster(sid);
      }
      if (showLoading && includeState) initialHydrationPendingRef.current = false;
      return null;
    } finally {
      clearTimeout(loadTimer);
      progress?.done();
      if (showLoading && !messagesLoaded) setLoading(false);
      // Ensure the flag is cleared even if the pre-state early-return path was taken
      if (showLoading && includeState && !messagesLoaded) initialHydrationPendingRef.current = false;
    }
  }, [catchUp, refreshSubagentHistory, refreshSubagentRoster, settleSavedRoster, applyAuthoritativeModel, applyLiveModes, applyLiveThinking, beginAuthoritativeModelSync, applyQueueStateSnapshot, goalView, updateGoal, applyFileGoal, setHistoryViewLoad]);

  // End-of-turn refresh without the transcript body: catch-up carries only the
  // new entries, and ?meta=1&includeState=1 the tree, leaf and live state. Any
  // condition it cannot prove (cursor invalid, branch or compaction change,
  // old host answer, read error, view away from the live tip) falls back to the
  // full session read, which still owns the authoritative shape.
  const loadSessionFast = useCallback(async (sid: string, includeState: boolean, fenceRunId?: number): Promise<SessionLoadResult | typeof LOAD_FULL_FALLBACK> => {
    if (catchUp.view().leafId !== null || catchUp.view().includePreCompaction) return LOAD_FULL_FALLBACK;
    const before = catchUp.history();
    if (!before || catchUp.position() === null) return LOAD_FULL_FALLBACK;
    const requestSeq = ++contextRequestSeqRef.current;
    catchUp.invalidate();
    const requestRun = promptRunIdRef.current;
    const metadataVersion = includeState ? beginAuthoritativeModelSync() : authoritativeModelSeqRef.current;
    const stateMeta = includeState ? {
      token: metadataVersion,
      queueRevision: ++queueSeqRef.current,
      goalRead: goalView.beginRead(),
      modeSeqs: { ...modeChangeSeqRef.current },
    } : null;
    const params = new URLSearchParams({ meta: "1", tree: "slim" });
    if (includeState) params.set("includeState", "1");
    const current = () => hookAliveRef.current && sessionIdRef.current === sid
      && contextRequestSeqRef.current === requestSeq && promptRunIdRef.current === requestRun
      && (fenceRunId === undefined || promptRunIdRef.current === fenceRunId);
    const metaPromise = fetch(`/api/sessions/${encodeURIComponent(sid)}?${params}`).then(async (res) => {
      if (res.status === 401 && await handlePasswordRequired(res)) return { kind: "auth" as const };
      if (res.status === 423) {
        void refreshLockStatus();
        return { kind: "locked" as const };
      }
      if (res.status === 404) return { kind: "gone" as const };
      if (!res.ok) return { kind: "error" as const };
      try {
        return { kind: "body" as const, body: await res.json() as unknown };
      } catch {
        return { kind: "error" as const };
      }
    }).catch(() => ({ kind: "error" as const }));
    const [metaResult, context] = await Promise.all([metaPromise, catchUp.request()]);
    if (!current()) return null;
    if (metaResult.kind === "auth" || metaResult.kind === "locked") return null;
    if (metaResult.kind === "gone") {
      serverAnsweredRef.current = true;
      savedCopyRef.current = null;
      void dropCachedContext(sid, sessionHostRef.current);
      return null;
    }
    if (metaResult.kind !== "body") return LOAD_FULL_FALLBACK;
    if (context === null) return LOAD_FULL_FALLBACK;
    const body = metaResult.body;
    if (!isRecord(body) || body.context !== undefined || body.sessionId !== sid
      || typeof body.filePath !== "string" || !Array.isArray(body.tree)
      || (body.leafId !== null && typeof body.leafId !== "string") || !isRecord(body.info)) return LOAD_FULL_FALLBACK;
    // A missing agent means only get_state failed (the navigation shape still
    // came back): keep the delta and skip the state application.
    const agent = includeState && isRecord(body.agent) && typeof body.agent.running === "boolean"
      ? body.agent as SessionStatePayload : null;
    // A watcher sync can land while the metadata read waits for get_state: take
    // the latest history and its own leaf instead of the older metadata leaf.
    const latest = catchUp.history();
    if (!latest || catchUp.position() === null || catchUp.view().leafId !== null || catchUp.view().includePreCompaction) return LOAD_FULL_FALLBACK;
    // A branch switch or compaction replaces the context prefix instead of extending it.
    const beforeIds = before.entryIds;
    const contextIds = latest.entryIds;
    const continues = beforeIds.length === 0
      ? contextIds.length === 0
      : contextIds.length >= beforeIds.length && beforeIds.every((id, index) => contextIds[index] === id);
    if (!continues) return LOAD_FULL_FALLBACK;
    if (!current()) return null;
    if (historyViewLoadRef.current !== null) {
      historySwitchSeqRef.current += 1;
      historyScrollDistanceRef.current = null;
      setHistoryViewLoad(null);
    }
    setShowPreCompactionHistory(false);
    const leafId = confirmedViewRef.current.activeLeafId;
    const nextData: SessionData & { info?: unknown } = {
      sessionId: sid,
      filePath: body.filePath,
      tree: body.tree as SessionTreeNode[],
      leafId,
      context: latest,
    };
    if (isRecord(body.info)) nextData.info = body.info;
    setData(nextData);
    cachedViewRef.current = false;
    serverAnsweredRef.current = true;
    savedCopyRef.current = null;
    setCacheState("live");
    setCachedAt(null);
    void refreshSubagentHistory(sid);
    setError(null);
    syncActionsRef.current?.metadata(latest, metadataVersion);
    applyFileGoal(latest.goal);
    setActiveLeafId(leafId);
    if (stateMeta) {
      if (typeof body.outboxScope === "string") rememberOutboxScope(body.outboxScope);
      if (Array.isArray(body.outbox)) {
        applyStateOutboxRef.current(sid,
          body.outbox as OutboxEntry[],
          Array.isArray(body.outboxSettledIds) ? body.outboxSettledIds as string[] : [],
          Array.isArray(body.nativeSettledIds) ? body.nativeSettledIds as string[] : []);
      }
    }
    if (includeState) {
      if (!agent?.running) settleSavedRoster(sid);
      else if (subagentsRef.current.some(awaitsOmp)) void refreshSubagentRoster(sid);
    }
    let agentState: SessionStatePayload | null = null;
    if (stateMeta && agent) {
      agentState = agent;
      try {
        updateGoal((view) => view.applyState(stateMeta.goalRead, agent));
        const liveState = agent.state;
        const modelApplied = applyAuthoritativeModel(toThinkingModelMeta(liveState?.model), stateMeta.token);
        if (liveState) {
          if (liveState.contextUsage !== undefined) setContextUsage(liveState.contextUsage ?? null);
          if (liveState.systemPrompt !== undefined) setSystemPrompt(liveState.systemPrompt || null);
          if (modelApplied) applyLiveThinking(liveState);
          if (liveState.fastModeEnabled !== undefined) setFastModeEnabled(liveState.fastModeEnabled);
          setFastModeActive(liveState.fastModeActive);
          setSlowModeSupported(agent.running ? (liveState.slowModeSupported ?? false) : undefined);
          setSlowModeEnabled(liveState.slowModeEnabled ?? false);
          setSlowModeScope(liveState.slowModeScope);
          setUsageLimit(liveState.usageLimit);
          setScheduledPrompts(liveState.scheduledPrompts);
          applyLiveModes(liveState, stateMeta.modeSeqs);
          if (liveState.extensionStatuses !== undefined) setExtensionStatuses(liveState.extensionStatuses ?? []);
          if (liveState.extensionWidgets !== undefined) setExtensionWidgets(liveState.extensionWidgets ?? []);
          if (liveState.todoPhases !== undefined) setTodoPhases(liveState.todoPhases ?? []);
          applyQueueStateSnapshot(stateMeta.queueRevision, liveState.queuedMessages);
        } else if (!agent.running) {
          setSlowModeSupported(undefined);
          applyQueueStateSnapshot(stateMeta.queueRevision, null);
        }
      } catch (e) {
        console.error("Failed to load agent state:", e);
        if (sessionIdRef.current === sid) updateGoal((view) => view.applyUnreachable());
        return { context: latest, agentState: null };
      }
    }
    return { context: latest, agentState };
  }, [catchUp, refreshSubagentHistory, refreshSubagentRoster, settleSavedRoster, applyAuthoritativeModel, applyLiveModes, applyLiveThinking, beginAuthoritativeModelSync, applyQueueStateSnapshot, goalView, updateGoal, applyFileGoal, setHistoryViewLoad]);

  const loadSession = useCallback((sid: string, showLoading = false, includeState = false, fenceRunId?: number, automatic = false): Promise<SessionLoadResult> => {
    // Only terminal reads (a turn ending for a known run) coalesce, and only
    // with a read for this same run and request sequence: every other trigger
    // must start a read that began after its change.
    const terminal = fenceRunId !== undefined;
    if (terminal) {
      const existing = loadInFlightRef.current.get(sid);
      if (existing && existing.terminal && existing.showLoading === showLoading
        && existing.fenceRunId === fenceRunId && (existing.includeState || !includeState)
        && existing.requestSeq === contextRequestSeqRef.current
        && existing.runId === promptRunIdRef.current) return existing.promise;
    } else {
      loadInFlightRef.current.delete(sid);
    }
    const entry: {
      promise: Promise<SessionLoadResult>;
      terminal: boolean;
      showLoading: boolean;
      includeState: boolean;
      fenceRunId: number | undefined;
      requestSeq: number;
      runId: number;
    } = {
      promise: Promise.resolve(null), terminal, showLoading, includeState, fenceRunId,
      requestSeq: -1, runId: promptRunIdRef.current,
    };
    const track = () => {
      entry.requestSeq = contextRequestSeqRef.current;
      entry.runId = promptRunIdRef.current;
    };
    entry.promise = (async (): Promise<SessionLoadResult> => {
      if (!showLoading && !cachedViewRef.current && serverAnsweredRef.current
        && catchUp.view().leafId === null && !catchUp.view().includePreCompaction
        && historyViewLoadRef.current === null
        && catchUp.position() !== null && catchUp.history() !== null) {
        const fast = await loadSessionFast(sid, includeState, fenceRunId);
        if (fast !== LOAD_FULL_FALLBACK) return fast;
      }
      const full = loadSessionFull(sid, showLoading, includeState, fenceRunId, automatic);
      // The full read bumped the request sequence synchronously; keep joins keyed to the read now in flight.
      track();
      return full;
    })().finally(() => {
      if (loadInFlightRef.current.get(sid) === entry) loadInFlightRef.current.delete(sid);
    });
    track();
    if (terminal) loadInFlightRef.current.set(sid, entry);
    return entry.promise;
  }, [catchUp, loadSessionFast, loadSessionFull]);

  useEffect(() => {
    if (!paintingRef.current || cacheState !== "live") return;
    paintingRef.current = false;
    markLoad("transcript-painted");
  }, [data, cacheState]);

  // Shows this browser's saved tip view of the session while the server's answer is in flight. Display state only: the
  // saved copy never goes through catch-up (no cursor, no outbox reconciliation) and the first server answer replaces it.
  const hydrateFromCache = useCallback(async (sid: string, hostId: string | undefined) => {
    const cached = await getCachedContext(sid, hostId);
    if (!cached || !hookAliveRef.current || sessionIdRef.current !== sid || serverAnsweredRef.current || cachedViewRef.current) return;
    const { data: view } = cached;
    cachedViewRef.current = true;
    setData(view);
    setMessages(view.context.messages);
    setEntryIds(view.context.entryIds);
    // The composer's work row as well: arriving after the transcript it would push it up.
    setTodoPhases(view.context.todoPhases ?? []);
    // The ref at once: the state answer, which may beat the next render, asks it for unconfirmed entries.
    subagentsRef.current = cached.subagents.map((subagent) => ({ ...subagent, saved: true }));
    setSubagents(subagentsRef.current);
    applyFileGoal(view.context.goal);
    setActiveLeafId(view.leafId);
    setCachedAt(cached.savedAt);
    setCacheState("cached");
    setLoading(false);
    markLoad("transcript-cached");
    savedCopyRef.current = { sid, data: view, check: cached.check };
  }, [applyFileGoal]);

  // Every server answer the screen holds (a successful load, a history commit) is saved for the next open. Only the
  // tip view is: a branch or pre-compaction view is not what the next open shows first. The work row's tasks and subagents
  // go along as they are on screen, and are saved again when one changes state (not on every progress frame).
  const cardsKey = useMemo(() => JSON.stringify([todoPhases, subagents.map(({ id, status, source }) => [id, status, source])]), [todoPhases, subagents]);
  const todoPhasesRef = useRef(todoPhases);
  todoPhasesRef.current = todoPhases;
  useEffect(() => {
    const sid = sessionIdRef.current;
    if (!data || !sid || data.sessionId !== sid || cacheState !== "live" || data.context.messages.length === 0) return;
    // `data` follows the confirmed view: while a switch back to the tip is under way it still holds the other one.
    if ([catchUp.view(), confirmedViewRef.current].some((view) => view.leafId || view.includePreCompaction)) return;
    scheduleCachedContext({
      sessionId: sid, hostId: sessionHostRef.current,
      data: { ...data, context: { ...data.context, todoPhases: todoPhasesRef.current } },
      subagents: subagentsRef.current,
    });
  }, [data, cacheState, catchUp, cardsKey]);

  // A chat the server could not give (a read-only saved view, or the error screen without one) is asked for again once
  // the browser reports the network is back, or the server or the chat's host is.
  const unreached = cacheState === "stale" || error !== null;
  const lastAutoRetryRef = useRef(0);
  useEffect(() => {
    if (!unreached) return;
    const retry = () => {
      const sid = sessionIdRef.current;
      lastAutoRetryRef.current = Date.now();
      if (sid && hookAliveRef.current) void loadSession(sid, true, true, undefined, true);
    };
    window.addEventListener("online", retry);
    const host = sessionHostRef.current ?? LOCAL_HOST_ID;
    // The channel sends the hosts as they are on every connect, then on every change.
    const hosts = openEventStream({ kind: "hosts" });
    // Asked again when the host goes from unreachable to reachable, and when it is up at the first sight of it: it came
    // back between the failed read and this channel, or the channel itself had to wait for the server. Not twice in a
    // row then: a host that is up and still fails the read must not be asked in a loop.
    let down = false;
    hosts.onerror = () => { down = true; };
    hosts.onmessage = (event) => {
      const snapshot: { hosts?: Pick<HostRow, "id" | "status">[] } = JSON.parse(event.data);
      const row = snapshot.hosts?.find((entry) => entry.id === host);
      if (!row) return;
      if (!isLinkUp(row.status)) down = true;
      else if (down || Date.now() - lastAutoRetryRef.current > AUTO_RETRY_GAP_MS) {
        down = false;
        retry();
      }
    };
    return () => {
      window.removeEventListener("online", retry);
      hosts.close();
    };
  }, [unreached, loadSession]);

  const loadContext = useCallback(async (sid: string, leafId: string | null, includePreCompaction = false, verifyTip = false, historySwitch = false): Promise<"loaded" | "failed" | "superseded"> => {
    // A saved view is display-only: nothing may reload or branch from it until the server has answered.
    if (cachedViewRef.current) return "superseded";
    // Another view read takes the screen: a switch under way or failed at its button no longer applies.
    if (!historySwitch && historyViewLoadRef.current !== null) {
      historySwitchSeqRef.current += 1;
      historyScrollDistanceRef.current = null;
      setHistoryViewLoad(null);
    }
    const seq = ++contextRequestSeqRef.current;
    const runId = promptRunIdRef.current;
    const changingBranch = catchUp.view().leafId !== leafId;
    if (changingBranch) branchRevisionRef.current += 1;
    const current = () => hookAliveRef.current && sessionIdRef.current === sid
      && contextRequestSeqRef.current === seq && promptRunIdRef.current === runId;
    // The earlier-history switch reports its download the way an opening session does.
    const progress = historySwitch && historyViewLoadRef.current?.status === "loading" ? trackSessionLoad() : null;
    catchUp.select({ leafId, includePreCompaction });
    setEchoedUserMessage(null);
    setShowCorrelatedMessages(!leafId);
    const position = catchUp.position();
    eventCoalescer.reset();
    dispatch({ type: "reset" });
    const deadline = thinkingConfirmDeadline();
    const expired = new Promise<never>((_, reject) => deadline.signal.addEventListener("abort",
      () => reject(new Error("History request timed out")), { once: true }));
    const metadataRequest = verifyTip && leafId
      ? Promise.race([readSessionMetadata(sid, deadline.signal), expired]).catch(() => undefined)
      : Promise.resolve(undefined);
    try {
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1", deferBodies: "1" });
      if (leafId) params.set("leafId", leafId);
      if (includePreCompaction) params.set("includePreCompaction", "1");
      const d = await Promise.race([
        fetch(`/api/sessions/${encodeURIComponent(sid)}/context?${params}`, { signal: deadline.signal }).then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return await (progress ? progress.response(res) : res).json() as Pick<SessionData, "context">;
        }), expired,
      ]);
      if (!current()) return "superseded";
      // A big list freezes the page while it renders: the spinner is painted first (the next frame paints it, the one after runs past that paint).
      if (progress) await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (!current()) return "superseded";
      const context = catchUp.seed(d.context, position);
      if (leafId !== null) restoreThinking(context);
      setShowPreCompactionHistory(includePreCompaction);
      const metadata = await metadataRequest;
      if (!current()) return "superseded";
      const selectedTip = leafId !== null && metadata?.leafId === leafId;
      if (selectedTip) {
        branchRevisionRef.current += 1;
        catchUp.select({ leafId: null, includePreCompaction });
        confirmedViewRef.current = { leafId: null, includePreCompaction, activeLeafId: leafId };
        setActiveLeafId(leafId);
      }
      deadline.cancel();
      if (selectedTip || (changingBranch && leafId === null)) await confirmBranchLiveThinking(sid);
      if (current()) void catchUp.request();
    } catch (e) {
      // The view this read was for is already on screen (a catch-up delivered it): the reader loses nothing.
      const failed = current() && (confirmedViewRef.current.leafId !== leafId || confirmedViewRef.current.includePreCompaction !== includePreCompaction);
      if (current()) {
        const view = confirmedViewRef.current;
        catchUp.select(view);
        branchRevisionRef.current += 1;
        setActiveLeafId(view.activeLeafId);
        setShowCorrelatedMessages(view.leafId === null);
        // A failed switch shows its error at its own button, with Retry; other reads toast.
        if (!historySwitch || !failed) addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
        if (view.leafId === null && leafId !== null) await confirmBranchLiveThinking(sid);
      }
      return failed ? "failed" : "superseded";
    } finally {
      deadline.cancel();
      progress?.done();
    }
    return "loaded";
  }, [addNotice, catchUp, eventCoalescer, restoreThinking, confirmBranchLiveThinking, setHistoryViewLoad]);

  const reloadActiveSessionHistory = useCallback((sid: string) => {
    catchUp.select({ leafId: null, includePreCompaction: false });
    setShowPreCompactionHistory(false);
    historySwitchSeqRef.current += 1;
    historyScrollDistanceRef.current = null;
    setHistoryViewLoad(null);
    setOptimisticUserMessage(null);
    setEchoedUserMessage(null);
    // Native history moved (an edit rewound it): once the new history is readable it replaces the echoes received so far,
    // which bridge the old tail; an echo received from here on belongs to the new one.
    pruneBeforeEpochRef.current = ++rewindEpochRef.current;
    setShowCorrelatedMessages(true);
    eventCoalescer.reset();
    dispatch({ type: "reset" });
    clearLiveToolResults();
    // Keep the composer mounted while reloading the confirmed conversation's
    // active context and tree, including a native ownership relocation.
    return loadSession(sid, false, true);
  }, [catchUp, clearLiveToolResults, eventCoalescer, loadSession, setHistoryViewLoad]);

  const togglePreCompactionHistory = useCallback(() => {
    const sid = sessionIdRef.current;
    // A second click while the switch loads changes nothing; its button is disabled too.
    if (!sid || editInFlightRef.current || historyViewLoadRef.current?.status === "loading") return;
    const target = showPreCompactionHistory ? "compact" : "earlier";
    const leafId = catchUp.view().leafId;
    const wanted = !showPreCompactionHistory;
    const switchSeq = ++historySwitchSeqRef.current;
    historyViewBeforeRef.current = confirmedMessagesRef.current;
    historyScrollDistanceRef.current = null;
    setHistoryViewLoad({ status: "loading", target });
    const selected = () => catchUp.view().leafId === leafId && catchUp.view().includePreCompaction === wanted;
    const confirmed = () => confirmedViewRef.current.leafId === leafId && confirmedViewRef.current.includePreCompaction === wanted;
    void loadContext(sid, leafId, wanted, true, true).then(async (outcome) => {
      if (historySwitchSeqRef.current !== switchSeq) return;
      // A loaded switch ends with the render that shows its list (historyViewShown).
      if (outcome === "loaded") return;
      let failed = outcome === "failed";
      // A run starting or ending mid-read superseded the sequence with the same view still selected: catch-up delivers
      // it the way the list read would have.
      if (outcome === "superseded" && hookAliveRef.current && sessionIdRef.current === sid && selected() && !confirmed()) {
        await catchUp.request();
        if (historySwitchSeqRef.current !== switchSeq) return;
        if (confirmed()) return;
        catchUp.select(confirmedViewRef.current);
        failed = true;
      }
      historyScrollDistanceRef.current = null;
      setHistoryViewLoad(failed ? { status: "failed", target } : null);
    });
  }, [catchUp, loadContext, setHistoryViewLoad, showPreCompactionHistory]);

  const promoteNewSession = useCallback((messageCount = 0, firstMessage?: string) => {
    firstMessage ??= translate("agentSession.noMessages");
    const sid = sessionIdRef.current;
    if (!isNew || !sid || newSessionPromotedRef.current) return;
    if (pooled && (!createdOwnerRef.current?.hostId || !createdOwnerRef.current.cwd)) return;
    newSessionPromotedRef.current = true;
    onSessionCreated?.({
      id: sid,
      path: "",
      cwd: createdOwnerRef.current?.cwd ?? newSessionCwd ?? "",
      name: undefined,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      messageCount,
      firstMessage,
      ...(createdOwnerRef.current?.hostId ? { hostId: createdOwnerRef.current.hostId } : newSessionHostId ? { hostId: newSessionHostId } : {}),
      ...(pooled ? { poolId: newSessionPoolId, projectId: newSessionProjectId, projectKey: `pool:${newSessionPoolId}:${newSessionProjectId}` } : {}),
    });
  }, [isNew, newSessionCwd, newSessionHostId, newSessionPoolId, newSessionProjectId, pooled, onSessionCreated]);

  // Assigned after connectEvents is defined. A runtime created for an empty
  // chat emits its startup frames before any stream exists, so it must be
  // observed (and its state snapshot recovered on stream open) right away.
  const observeCreatedSessionRef = useRef<((sid: string, confirmedInitialThinking?: string) => void) | null>(null);

  const ensureNewSession = useCallback(async () => {
    if (sessionIdRef.current) return sessionIdRef.current;
    if (!isNew) return sessionIdRef.current;
    if ((newSessionCreationId || newSessionPoolId || newSessionProjectId) && !pooled) throw new Error(translate("agentSession.invalidPoolTarget"));
    if (ensuringNewSessionRef.current) return ensuringNewSessionRef.current;

    const promise = (async () => {
      const selectedModel = newSessionModel ?? newSessionDefaultModel;
      if (selectedModel) setPendingModel(selectedModel);
      const toolNames = getToolNamesForPreset(toolPreset);
      const request = {
        ...(pooled
          ? { creationId: newSessionCreationId, poolId: newSessionPoolId, projectId: newSessionProjectId }
          : { cwd: newSessionCwd, ...(newSessionHostId ? { hostId: newSessionHostId } : {}) }),
        type: "ensure_session",
        toolNames,
        ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
        ...(thinkingLevel !== "auto" ? { thinkingLevel } : {}),
        ...(advisorEnabled ? { advisor: true } : {}),
      };
      // A journal ID describes one immutable initialization, even after a lost answer.
      if (pooled && creationBodyRef.current === null) {
        const initialization: unknown = newSessionInitialization ? JSON.parse(newSessionInitialization) : request;
        if (!isRecord(initialization) || initialization.type !== "ensure_session" || initialization.creationId !== newSessionCreationId || initialization.poolId !== newSessionPoolId || initialization.projectId !== newSessionProjectId || "cwd" in initialization || "hostId" in initialization || "message" in initialization) {
          throw new Error(translate("agentSession.invalidPoolTarget"));
        }
        creationBodyRef.current = { json: newSessionInitialization ?? JSON.stringify(request), advisor: initialization.advisor === true };
        onNewSessionInitialization?.(creationBodyRef.current.json);
      }
      const res = await fetch("/api/agent/new", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: pooled ? creationBodyRef.current!.json : JSON.stringify(request),
      });
      const body = await res.json().catch(() => ({})) as { sessionId?: unknown; hostId?: string; cwd?: string; error?: string; code?: string; hostOffline?: boolean; delivery?: string };
      const offline = res.status === 503 && (body.hostOffline === true || typeof body.sessionId === "string");
      if (!res.ok && !offline) throw new Error(formatApiError({ ...body, error: body.error ?? `HTTP ${res.status}` }));
      // A host that dropped after the spawn keeps the session (503 with its id):
      // adopt it, so a retry sends there instead of starting a second session.
      const realId = typeof body.sessionId === "string" && body.sessionId ? body.sessionId : null;
      if (!realId) {
        if (offline) throw new HostOfflineError(formatApiError(body), body.delivery === "unknown");
        return null;
      }
      sessionIdRef.current = realId;
      createdOwnerRef.current = { cwd: body.cwd ?? (pooled ? "" : newSessionCwd ?? ""), hostId: body.hostId ?? (pooled ? undefined : newSessionHostId) };
      if (pooled && (!createdOwnerRef.current.hostId || !createdOwnerRef.current.cwd)) throw new Error(translate("agentSession.uploadOwnerUnavailable"));
      // The toggle handler could not persist while the chat had no id; carry
      // the pre-prompt choice over so it survives a reload after this point.
      if (pooled ? creationBodyRef.current!.advisor : advisorEnabled) {
        setSessionAdvisorSpawn(realId, true);
        try {
          localStorage.setItem(`omp-advisor-enabled:${realId}`, "true");
        } catch {
          // Best-effort: the spawned process already has --advisor.
        }
      }
      // Record the preset this spawn used, so the badge and banner can show
      // the session's actual toolset (#356 item 2). A pooled creation reuses
      // its original body's toolNames, which may differ from the current
      // preference, so read the effective body.
      const spawnedToolNames = pooled
        ? (JSON.parse(creationBodyRef.current!.json) as { toolNames?: string[] }).toolNames
        : request.toolNames;
      const spawnedPreset = getPresetForToolNames(spawnedToolNames);
      if (spawnedPreset !== null) {
        setSessionToolPreset(realId, spawnedPreset);
        setSessionToolPresetState(spawnedPreset);
      }
      // A prompt or side question that created this runtime attaches its own stream,
      // which would only replace an observer attached here.
      if (hookAliveRef.current && !promptDispatchPendingRef.current && !btwAskPendingRef.current) {
        const submitted = pooled ? JSON.parse(creationBodyRef.current!.json) as { thinkingLevel?: string } : request;
        observeCreatedSessionRef.current?.(realId, res.ok ? submitted.thinkingLevel : undefined);
      }
      if (offline) {
        if (hookAliveRef.current && !pooled) promoteNewSession();
        if (pooled && body.delivery === "unknown" && body.hostOffline !== true) throw new Error(formatApiError(body));
        throw new HostOfflineError(formatApiError(body), body.delivery === "unknown");
      }
      return realId;
    })().catch((error: unknown) => {
      if (!pooled) throw error;
      const failure = error instanceof Error ? error : new Error(String(error));
      reportedCreationErrorsRef.current.add(failure);
      if (hookAliveRef.current) addNotice({ type: "error", message: failure.message });
      throw failure;
    });

    ensuringNewSessionRef.current = promise;
    try {
      return await promise;
    } finally {
      ensuringNewSessionRef.current = null;
    }
  }, [advisorEnabled, isNew, pooled, newSessionCwd, newSessionHostId, newSessionCreationId, newSessionPoolId, newSessionProjectId, newSessionInitialization, onNewSessionInitialization, newSessionModel, newSessionDefaultModel, toolPreset, thinkingLevel, promoteNewSession, addNotice]);

  const resolveUploadHost = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) throw new Error(translate("agentSession.uploadOwnerUnavailable"));
    const hostId = createdOwnerRef.current?.hostId ?? session?.hostId;
    if (pooled && !hostId) throw new Error(translate("agentSession.uploadOwnerUnavailable"));
    return hostId ?? "local";
  }, [ensureNewSession, pooled, session?.hostId]);

  // The system panel may initialize a dormant session, but must not create a
  // prompt or model run just to inspect the resolved system prompt.
  const loadSystemPrompt = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) return;

    const state = await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" });
    if (!hookAliveRef.current || sessionIdRef.current !== sid) return;
    setSystemPrompt(state.systemPrompt ?? "");
  }, [ensureNewSession]);

  const loadSlashCommands = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) {
      setSlashCommands([]);
      knownSlashCommandNamesRef.current = [];
      return [] as SlashCommandInfo[];
    }
    setSlashCommandsLoading(true);
    try {
      const data = await sendAgentCommand<SlashCommandsResponse>(sid, { type: "get_commands" });
      const available = Array.isArray(data?.commands) ? data.commands : [];
      // Keep the builtins too: they are hidden from the palette but omp still
      // runs them when typed, so they must not be reported as unknown (#167).
      // A reply carrying no list is not evidence that nothing is known, so it
      // must not erase a roster an earlier reply did supply.
      if (available.length > 0) knownSlashCommandNamesRef.current = available.map((command) => command.name);
      const commands = available
        .map(toSlashCommandInfo)
        .filter((c): c is SlashCommandInfo => c !== null);
      setSlashCommands(commands);
      return commands;
    } catch (e) {
      console.error("Failed to load slash commands:", e);
      setSlashCommands([]);
      knownSlashCommandNamesRef.current = [];
      return [] as SlashCommandInfo[];
    } finally {
      setSlashCommandsLoading(false);
    }
  }, [ensureNewSession]);

  // File notifications cover terminal-owned sessions and native message_end
  // arriving before persistence. An attached SSE stream does not replace this
  // confirmation that new entries can now advance the durable history cursor.
  useEffect(() => {
    return subscribeSessionsChanged((sessionIds) => {
      const sid = sessionIdRef.current;
      if (!sid || !sessionIds.includes(sid) || editInFlightRef.current?.sessionId === sid) return;
      void catchUp.request();
    });
  }, [catchUp]);

  // Reconnect actions captured after their definitions (host-tool and URI
  // registrations are per-wrapper and are not persisted by omp, and the
  // roster needs a fresh get_subagents snapshot) so the fatal-error reconnect
  // below can restore everything the mount flow sets up — not just the stream.
  const reconnectActionsRef = useRef<((sid: string) => void) | null>(null);

  const refreshAgentSnapshots = useCallback(async (sid: string) => {
    const queueRevision = ++queueSeqRef.current;
    try {
      const res = await fetch(`/api/agent/${encodeURIComponent(sid)}?systemPrompt=0`);
      if (!res.ok || !hookAliveRef.current || sessionIdRef.current !== sid) return;
      const data = await res.json() as { state?: AgentStateResponse };
      applyQueueStateSnapshot(queueRevision, data.state?.queuedMessages);
    } catch {
      // The next live update or state snapshot heals these views.
    }
  }, [applyQueueStateSnapshot]);

  const reconcileHandoff = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || !hookAliveRef.current || catchUp.view().leafId) return;
    const current = serverOutboxRef.current;
    const ids = [...current.nativeSettled].filter((id) =>
      !current.represented.has(id) && !current.uncertain.has(id) && current.known.get(id)?.sessionId === sid);
    if (ids.length === 0) return;
    const token = {
      source: eventSourceRef.current, view: contextRequestSeqRef.current,
      revision: outboxRevisionRef.current, startedAt: Date.now(),
    };
    const pending = handoffReadRef.current;
    if (pending && pending.source === token.source && pending.view === token.view && pending.revision === token.revision
      && token.startedAt - pending.startedAt < 30_000) return;
    handoffReadRef.current = token;
    const owned = () => hookAliveRef.current && sessionIdRef.current === sid && handoffReadRef.current === token
      && eventSourceRef.current === token.source && contextRequestSeqRef.current === token.view
      && outboxRevisionRef.current === token.revision && !catchUp.view().leafId;
    // Native has no trace of these (or no child is left to ask, after history caught up): stop waiting, let the user dismiss.
    const giveUp = (ids: string[]) => {
      serverOutboxRef.current = markOutboxUncertain(serverOutboxRef.current, ids.filter((id) => !serverOutboxRef.current.represented.has(id)));
      setServerOutbox(serverOutboxRef.current);
    };
    try {
      for (let index = 0; index < ids.length && owned(); index += 32) {
        const clientMessageIds = ids.slice(index, index + 32).filter((id) => !serverOutboxRef.current.represented.has(id));
        if (clientMessageIds.length === 0) continue;
        const requested = new Set(clientMessageIds);
        const queueRevision = ++queueSeqRef.current;
        let status: ClientMessageStatus | null;
        try {
          status = await sendAgentCommand<ClientMessageStatus>(sid, { type: "get_client_message_status", clientMessageIds });
        } catch (error) {
          if ((error as { code?: unknown })?.code !== "handoff_child_unavailable" || !owned()) throw error;
          // The child ended: only its saved history can still show these messages.
          await catchUp.request();
          if (owned()) giveUp(clientMessageIds);
          return;
        }
        if (!owned() || !status) return;
        for (const envelope of status.messages ?? []) {
          if (requested.has(envelope.clientMessageId) && envelope.message) receiveCorrelatedMessage(envelope.clientMessageId, envelope.message);
        }
        // A selective read shares the queue's ordering fence; rejected snapshots never represent bridge IDs.
        if (readQueueSnapshot(status.queuedMessages)) applyQueueStateSnapshot(queueRevision, status.queuedMessages);
        markOutboxRepresented((status.resolvedClientMessageIds ?? []).filter((id) => requested.has(id)));
        const persisted = (status.persistedClientMessageIds ?? []).filter((id) => requested.has(id));
        // Only the successful history callback can confirm the peer actually read those persisted IDs.
        if (persisted.length > 0) await catchUp.request();
        if (owned()) giveUp((status.unresolvedClientMessageIds ?? []).filter((id) => requested.has(id)));
      }
    } catch {
      // Missing/failed/older native reads leave the original intent visible until a later reconciliation.
    } finally {
      if (handoffReadRef.current === token) handoffReadRef.current = null;
    }
  }, [applyQueueStateSnapshot, catchUp, markOutboxRepresented, receiveCorrelatedMessage]);
  reconcileHandoffRef.current = reconcileHandoff;

  useEffect(() => {
    const sid = session?.id;
    if (!sid || ![...serverOutbox.nativeSettled].some((id) =>
      !serverOutbox.represented.has(id) && !serverOutbox.uncertain.has(id) && serverOutbox.known.get(id)?.sessionId === sid)) return;
    void reconcileHandoff();
    const timer = setInterval(() => { void reconcileHandoff(); }, 2000);
    return () => clearInterval(timer);
  }, [reconcileHandoff, serverOutbox, session?.id]);

  // A held-message stream ("connected" mode) was opened without asking omp whether a run is going; the running
  // channel treats an open stream as carrying the run, so the chat asks once that stream attaches (below).
  const adoptObservedRunRef = useRef<(sid: string, source: EventStream) => void>(() => {});
  /** `restoreWrapper`: re-register what a wrapper loses (host tools, URI schemes, roster) once attached. "connected":
   * the session may have no wrapper yet (the server opens the channel for its held messages alone, docs/specs/
   * 2026-11-04-message-outbox-design.md): do everything that talks to omp only on `connected`, which comes once one
   * is attached, since any command would start one. */
  const connectEvents = useCallback((sid: string, restoreWrapper: boolean | "connected" = false, readInitialThinking: boolean | string = false): Promise<EventStreamConnectionResult | null> => {
    // An awaited RPC can finish after its chat unmounted. No continuation may
    // acquire an observer once this instance's lifetime cleanup has run.
    if (!hookAliveRef.current || sessionIdRef.current !== sid) return Promise.resolve(null);
    // A backoff timer from an earlier CLOSED stream may still be pending (e.g.
    // the user sent a message while it waited). It must not fire later and
    // tear down the healthy stream built here — drop it before replacing.
    clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = undefined;
    cancelEventConnectionRef.current?.();
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    // A pending coalesced update belongs to the stream being replaced.
    eventCoalescer.reset();
    catchUp.disconnect();
    const es = openEventStream({ kind: "session", sessionId: sid });
    eventSourceRef.current = es;

    return new Promise((resolve) => {
      let settled = false;
      let restored = false;
      let resuming = restoreWrapper !== false || readInitialThinking;
      const restore = () => {
        if (!restoreWrapper || restored || !hookAliveRef.current || sessionIdRef.current !== sid
          || eventSourceRef.current !== es) return;
        restored = true;
        reconnectActionsRef.current?.(sid);
      };
      const settle = (status: EventStreamConnectionStatus) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (cancelEventConnectionRef.current === cancel) cancelEventConnectionRef.current = null;
        resolve({ status, source: es });
      };
      const cancel = () => settle("closed");
      cancelEventConnectionRef.current = cancel;
      const timeout = setTimeout(() => settle("timeout"), EVENT_STREAM_CONNECT_TIMEOUT_MS);
      // The stream is live as soon as the response headers land, whether or not
      // the server also sends an explicit `connected` frame. A successful open
      // resets retry backoff and catches up the persisted transcript.
      const attached = () => {
        restore();
        if (resuming && !thinkingQueues.has(sid) && !catchUp.view().leafId) void refreshLiveModelState(sid, true, typeof readInitialThinking === "string" ? readInitialThinking : undefined);
        readInitialThinking = false;
        resuming = false;
        void catchUp.request();
        // Side questions: omp re-reads the persisted history on stream open, so
        // a snapshot here catches topics asked in the terminal or another tab.
        void refreshBtwHistory(sid);
        // Subscribe, then snapshot: OMP does not replay queue or diagnostics
        // updates emitted before this stream opened.
        void refreshAgentSnapshots(sid);
        void reconcileHandoffRef.current();
        if (restoreWrapper === "connected") adoptObservedRunRef.current(sid, es);
      };
      es.onopen = () => {
        if (!hookAliveRef.current || eventSourceRef.current !== es || sessionIdRef.current !== sid) return;
        eventStreamRetryMsRef.current = EVENT_STREAM_RETRY_MIN_MS;
        settle("connected");
        if (restoreWrapper !== "connected") attached();
      };

      es.onmessage = (e) => {
        if (!hookAliveRef.current || eventSourceRef.current !== es || sessionIdRef.current !== sid) return;
        try {
          const event = JSON.parse(e.data) as AgentEvent;
          // Side-question frames never touch the transcript and useBtw batches
          // them itself; through the coalescer each would flush the pending
          // message_update and defeat display-rate coalescing of the main run.
          // Checked BEFORE catchUp.observe() on purpose: observe() classifies a
          // frame on its streamId, and a btw frame must never be able to trip
          // the "epoch" branch below (which resets the whole transcript).
          if (event.type === "btw_delta" || event.type === "btw_record") {
            applyBtwFrame(event);
            return;
          }
          // The web server's own frame, not omp's: no stream sequence to observe. Through the coalescer so it
          // applies after the omp frames before it (an echo or queue_update that replaces a held bubble).
          if (event.type === "outbox_update") {
            eventCoalescer.push(event);
            return;
          }
          const order = catchUp.observe(event);
          if (order === "stale") return;
          if (order === "epoch") {
            outboxRevisionRef.current += 1;
            responseRunVersionRef.current += 1;
            runHadContentRef.current = false;
            lastQuotaErrorRef.current = null;
            lastRunErrorRef.current = null;
            runErrorAssistantRef.current = null;
            independentRunErrorRef.current = null;
            eventCoalescer.reset();
            dispatch({ type: "reset" });
            clearLiveToolResults();
            void catchUp.request();
          }
          if (event.type === "connected") {
            settle("connected");
            if (restoreWrapper === "connected") attached();
            else {
              restore();
              void catchUp.request();
            }
          }
          // message_update frames arrive at network rate (often 30-100+/s);
          // the coalescer buffers the latest one and dispatches at display
          // rate, flushing synchronously before any other event type.
          eventCoalescer.push(event);
        } catch {
          // ignore
        }
      };
      es.onerror = () => {
        restored = false;
        // Even a stream opened for this tab's own send must rehydrate after
        // reconnect. Wait for connected so a wrapper-less held stream stays passive.
        restoreWrapper = "connected";
        // The server rejected this chat's pending host tools when its subscription left (rejectPendingHostTools), and
        // the cancel it emitted had no listener: withdraw them here so nothing answers or opens a settled call.
        resuming = true;
        if (eventSourceRef.current === es) {
          for (const controller of pendingHostToolControllersRef.current.values()) controller.abort();
        }
        if (es.readyState === EVENT_STREAM_CLOSED) {
          // Fatal error (409 unmanaged wrapper, worker failure): the stream
          // will not reconnect on its own. Settle the Promise and schedule a manual
          // reconnect with capped backoff — regardless of whether the agent is
          // running. Long-idle sessions (wrapper respawned server-side, server
          // restart, proxy timeout) previously stayed dead silently until a
          // page reload; the backoff bounds the retry loop against endpoints
          // that keep failing (e.g. a 409 "not managed" wrapper-less session).
          settle("closed");
          if (hookAliveRef.current && sessionIdRef.current === sid && eventSourceRef.current === es) {
            eventSourceRef.current = null;
            const delay = eventStreamRetryMsRef.current;
            eventStreamRetryMsRef.current = Math.min(delay * 2, EVENT_STREAM_RETRY_MAX_MS);
            clearTimeout(reconnectTimerRef.current);
            reconnectTimerRef.current = setTimeout(() => {
              reconnectTimerRef.current = undefined;
              if (hookAliveRef.current && sessionIdRef.current === sid && !isHidden(sid)) {
                // An open stream no longer proves a wrapper exists (held messages open it alone): restore on
                // `connected`, never let cold-read recovery spawn one via registration commands.
                void connectEvents(sid, "connected");
              }
            }, delay);
          }
        }
        // Recoverable errors (CONNECTING): the stream reconnects on its own.
        // The timeout above resolves only to let callers decide whether this
        // connection must be ready before they continue.
      };
    });
  }, [applyBtwFrame, catchUp, clearLiveToolResults, eventCoalescer, refreshBtwHistory, refreshAgentSnapshots, refreshLiveModelState]);
  observeCreatedSessionRef.current = (sid: string, confirmedInitialThinking?: string) => {
    if (!hookAliveRef.current || sessionIdRef.current !== sid || eventSourceRef.current) return;
    void connectEvents(sid, false, confirmedInitialThinking ?? true);
  };
  applyStateOutboxRef.current = (sid, entries, settledIds, nativeSettledIds) => {
    // A channel snapshot is newer than any HTTP answer.
    if (!outboxFrameSeenRef.current) {
      outboxRevisionRef.current += 1;
      serverOutboxRef.current = applyOutboxSnapshot(serverOutboxRef.current, entries, settledIds, nativeSettledIds);
      setServerOutbox(serverOutboxRef.current);
    }
    void reconcileConfirmedLocalOutbox(sid, localOutbox, serverOutboxRef.current.seen)
      .catch((error) => console.warn(`[omp-web] browser outbox reconciliation failed: ${error instanceof Error ? error.message : String(error)}`));
    // Held messages open the session channel even without a wrapper: subscribe to follow them.
    if (entries.length > 0 && !eventSourceRef.current) void connectEvents(sid, "connected");
  };

  useEffect(() => subscribeOutbox((event) => {
    if ("stages" in event) return setOutboxStages(event.stages);
    if ("entries" in event) {
      // Read by a Retry before React renders: a copy waiting in IndexedDB must block another at once.
      localOutboxRef.current = event.entries;
      setLocalOutbox(event.entries);
      serverOutboxRef.current = rememberLocalOutbox(serverOutboxRef.current, event.entries, sessionIdRef.current);
      setServerOutbox(serverOutboxRef.current);
      const sid = sessionIdRef.current;
      if (sid) void reconcileConfirmedLocalOutbox(sid, event.entries, serverOutboxRef.current.seen)
        .catch((error) => console.warn(`[omp-web] browser outbox reconciliation failed: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    const { stored } = event;
    // Server confirmation or a locally proven browser-only root retires the original before outbox_update arrives.
    if (stored.replaces) markOutboxRepresented([stored.replaces]);
    const sid = sessionIdRef.current;
    if (stored.sessionId !== sid) return;
    serverOutboxRef.current = rememberOutboxEntries(serverOutboxRef.current, [stored]);
    setServerOutbox(serverOutboxRef.current);
    // An add reply may arrive after the frame that removed its already-delivered entry: never resurrect it.
    if (!serverOutboxRef.current.seen.has(stored.id)) setStoredOutbox((current) => [...current.filter((entry) => entry.id !== stored.id), stored]);
    // The server holds it now, so the channel opens even without a wrapper (a first try may have been refused).
    if (hookAliveRef.current && !eventSourceRef.current) void connectEvents(sid, "connected");
  }), [connectEvents, markOutboxRepresented]);

  // ---------------------------------------------------------------------
  // Host-tool bridge: omp-web registers tools the AGENT can call. The server
  // emits host_tool_call frames; this UI executes them and answers with
  // host_tool_result (lib/rpc-manager routes registered tools to listeners).
  // The built-in `ask` tool already covers user questions via the extension
  // UI protocol, so we only register web-UI-specific capabilities.
  // ---------------------------------------------------------------------
  const HOST_TOOL_DEFINITIONS = useMemo<HostToolDefinition[]>(() => [
    {
      name: "open_url",
      description: "Open a URL in the user's browser.",
      parameters: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
    },
    {
      name: "notify",
      description: "Show a browser notification to the user.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          message: { type: "string", description: "Optional notification body." },
        },
        required: ["title"],
      },
    },
    {
      name: "open_file",
      description: "Open a file in the workspace file viewer.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Absolute or workspace-relative file path, or a local:// URL for a file in this session's local:// directory." } },
        required: ["path"],
      },
    },
  ], []);

  /** Re-register host tools on run start / SSE reconnect so the agent always
   * has them available (set_host_tools is per-wrapper, not persisted). */
  const registerHostTools = useCallback(async (sid: string) => {
    try {
      await sendAgentCommand(sid, { type: "set_host_tools", tools: HOST_TOOL_DEFINITIONS });
    } catch {
      // Older omp builds without host tools: the UI simply stays passive.
    }
  }, [HOST_TOOL_DEFINITIONS]);

  /** URI schemes the agent's read/write tools can resolve through the web UI.
   * `pi-web://clipboard` lets the agent read the user's clipboard (best-effort:
   * the browser may gate clipboard reads behind a permission prompt) and copy
   * text back. */
  const HOST_URI_SCHEMES = useMemo<HostUriSchemeDefinition[]>(() => [
    {
      scheme: "pi-web",
      description: "Browser-integrated resources: pi-web://clipboard reads/writes the user's clipboard via the web UI.",
      writable: true,
    },
  ], []);

  const registerHostUriSchemes = useCallback(async (sid: string) => {
    try {
      await sendAgentCommand(sid, { type: "set_host_uri_schemes", schemes: HOST_URI_SCHEMES });
    } catch {
      // Older omp builds: no URI bridge, nothing to do.
    }
  }, [HOST_URI_SCHEMES]);

  reconnectActionsRef.current = (sid: string) => {
    void registerHostTools(sid);
    void registerHostUriSchemes(sid);
    void refreshSubagentRoster(sid);
  };

  /** Answer a host_tool_call with a toolResult payload. */
  const respondHostTool = useCallback(async (sid: string, id: string, text: string, isError = false) => {
    try {
      await sendAgentCommand(sid, {
        type: "host_tool_result",
        id,
        isError,
        result: { content: [{ type: "text", text }] },
      });
    } catch (e) {
      console.error("Failed to send host tool result:", e);
    }
  }, []);

  const handleHostToolCall = useCallback(async (id: string, toolName: string, args: Record<string, unknown>) => {
    const sid = sessionIdRef.current;
    if (!sid || pendingHostToolControllersRef.current.has(id)) return;
    const controller = new AbortController();
    pendingHostToolControllersRef.current.set(id, controller);
    try {
      const { text, isError } = await runHostTool(toolName, args, {
        openUrl: onOpenUrl ?? ((url) => {
          window.open(url, "_blank", "noopener,noreferrer")?.focus?.();
          return `Opened ${url}`;
        }),
        openFile: onOpenFile ? (path, name, owner) => {
          if (!hookAliveRef.current) throw new Error("File not opened: the requesting chat is no longer active");
          onOpenFile(path, name, {
            sessionId: owner ?? sid, hostId: createdOwnerRef.current?.hostId ?? session?.hostId ?? newSessionHostId ?? "local", cwd: createdOwnerRef.current?.cwd ?? session?.cwd ?? newSessionCwd,
          });
        } : undefined,
      }, sid, controller.signal, session ?? { hostId: newSessionHostId, cwd: newSessionCwd ?? undefined, poolId: newSessionPoolId, projectId: newSessionProjectId });
      if (!controller.signal.aborted) await respondHostTool(sid, id, text, isError);
    } finally {
      pendingHostToolControllersRef.current.delete(id);
    }
  }, [onOpenFile, onOpenUrl, respondHostTool, session, newSessionHostId, newSessionCwd, newSessionPoolId, newSessionProjectId]);

  /** Answer a host_uri_request (agent read/write of a registered scheme). */
  const respondHostUri = useCallback(async (sid: string, id: string, frame: { content?: string; contentType?: "text/markdown" | "application/json" | "text/plain"; isError?: boolean; error?: string }) => {
    try {
      await sendAgentCommand(sid, { type: "host_uri_result", id, ...frame });
    } catch (e) {
      console.error("Failed to send host URI result:", e);
    }
  }, []);

  const handleHostUriRequest = useCallback(async (id: string, operation: "read" | "write", url: string, content?: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    const resource = url.replace(/^pi-web:\/\//i, "") || "";
    if (resource === "clipboard") {
      if (operation === "read") {
        if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
          await respondHostUri(sid, id, { isError: true, error: "Clipboard read is not available in this browser" });
          return;
        }
        try {
          const text = await navigator.clipboard.readText();
          await respondHostUri(sid, id, { content: text || "(clipboard is empty)", contentType: "text/plain" });
        } catch {
          // Permission denied / document not focused: surface a readable error.
          await respondHostUri(sid, id, { isError: true, error: "Clipboard read was denied. Click into the omp-web window and try again." });
        }
        return;
      }
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(content ?? "");
          await respondHostUri(sid, id, {});
          return;
        } catch {
          await respondHostUri(sid, id, { isError: true, error: "Clipboard write failed in this browser" });
          return;
        }
      }
      await respondHostUri(sid, id, { isError: true, error: "Clipboard write is not available in this browser" });
      return;
    }
    await respondHostUri(sid, id, { isError: true, error: `Unknown pi-web resource: ${resource}` });
  }, [respondHostUri]);

  const sendExtensionCustomInput = useCallback(async (request: UiCustomFrame, data: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "ui_input",
        id: request.id,
        data,
      });
    } catch (e) {
      console.error("Failed to send extension custom UI input:", e);
    }
  }, []);


  const addUnconfirmedRunErrorNotice = useCallback((
    error: string, source: ErrorAssistantSource | null, sid: string | null,
    runId: number, responseVersion: number, previousEntryIds: readonly string[] | null,
  ) => {
    const pending = unconfirmedErrorNoticeRef.current;
    if (pending && source && pending.sessionId === sid && pending.runId === runId
      && pending.responseVersion === responseVersion && pending.source.error === error
      && pending.source.timestamp === source.timestamp) return;
    const id = createNoticeId();
    if (source?.error === error && sid && previousEntryIds) {
      unconfirmedErrorNoticeRef.current = { id, sessionId: sid, runId, responseVersion, previousEntryIds, source };
    }
    addNotice({ id, type: "error", message: error });
  }, [addNotice]);

  const respondToExtensionUi = useCallback(async (
    request: UiDialogRequest,
    value: UiDialogValue | undefined,
  ): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!sid) {
      setExtensionDialog((current) => current?.id === request.id ? null : current);
      return true;
    }
    // Claim the dialog before awaiting: another tab answering broadcasts a
    // synchronized "cancel" for the same request id, which must not tear down
    // THIS tab's hand-off window. Cleared when the hand-off timer fires, or
    // when a genuinely new request arrives.
    locallyAnsweredDialogRef.current = request.id;
    try {
      await sendAgentCommand(sid, { type: "ui_response", id: request.id, value });
      if (!hookAliveRef.current || sessionIdRef.current !== sid) return true;
      // Keep the answered panel mounted briefly while the next question arrives.
      clearTimeout(extensionDialogClearTimerRef.current ?? undefined);
      extensionDialogClearTimerRef.current = setTimeout(() => {
        setExtensionDialog((current) => current?.id === request.id ? null : current);
        if (locallyAnsweredDialogRef.current === request.id) locallyAnsweredDialogRef.current = null;
        extensionDialogClearTimerRef.current = null;
      }, 250);
      return true;
    } catch (e) {
      console.error("Failed to send extension UI response:", e);
      if (hookAliveRef.current && sessionIdRef.current === sid) {
        addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      }
      // Let the panel take another answer: omp never got this one.
      if (locallyAnsweredDialogRef.current === request.id) locallyAnsweredDialogRef.current = null;
      return false;
    }
  }, [addNotice]);

  const dismissNotice = useCallback((id: string) => {
    dispatchNotice({ type: "remove", id });
  }, []);
  // Declared after addNotice: the dependency array below is evaluated during
  // render, so addNotice must already be initialized.
  const ensureEventsConnected = useCallback(async (sid: string) => {
    if (!hookAliveRef.current || sessionIdRef.current !== sid) throw new EventStreamConnectionError("closed");
    // Only this (send-blocking) path announces a slow connect; the mount and
    // auto-reconnect paths call connectEvents directly and stay silent.
    const slowNotice = setTimeout(() => {
      addNotice({ type: "info", message: translate("agentSession.startingAgent") });
    }, EVENT_STREAM_SLOW_CONNECT_MS);
    let result: EventStreamConnectionResult | null;
    try {
      result = await connectEvents(sid);
    } finally {
      clearTimeout(slowNotice);
    }
    if (!result) throw new EventStreamConnectionError("closed");
    const current = hookAliveRef.current && sessionIdRef.current === sid && eventSourceRef.current === result.source;
    if (current && (result.status === "connected" || result.source.readyState === EVENT_STREAM_OPEN)) return;
    if (eventSourceRef.current === result.source) eventSourceRef.current = null;
    result.source.close();
    // A running frame held back while this observer connected is the chat's again.
    runningRecheckRef.current?.();
    throw new EventStreamConnectionError(current && result.status === "timeout" ? "timeout" : "closed");
  }, [addNotice, connectEvents]);

  const openExtensionDialog = useCallback((request: UiDialogRequest) => {
    if (extensionDialogClearTimerRef.current) {
      clearTimeout(extensionDialogClearTimerRef.current);
      extensionDialogClearTimerRef.current = null;
    }
    locallyAnsweredDialogRef.current = null;
    setExtensionDialog(request);
  }, []);

  const endExtensionDialog = useCallback((id: UiDialogRequest["id"]) => {
    // Another tab's answer or omp's own close; this tab's answer keeps its hand-off window.
    if (id !== locallyAnsweredDialogRef.current) {
      setExtensionDialog((current) => current?.id === id ? null : current);
    }
  }, []);

  const handleExtensionUiFrame = useCallback((frame: UiPresentationFrame) => {
    switch (frame.method) {
      case "notify":
        addNotice({ message: frame.message, type: frame.notifyType ?? "info" });
        break;
      case "setStatus":
        setExtensionStatuses((prev) => {
          const rest = prev.filter((item) => item.key !== frame.statusKey);
          return frame.statusText ? [...rest, { key: frame.statusKey, text: frame.statusText }] : rest;
        });
        break;
      case "setWidget":
        setExtensionWidgets((prev) => {
          const rest = prev.filter((item) => item.key !== frame.widgetKey);
          return frame.widgetLines
            ? [...rest, {
                key: frame.widgetKey,
                lines: frame.widgetLines,
                placement: frame.widgetPlacement ?? "aboveEditor",
              }]
            : rest;
        });
        break;
      case "setTitle":
        if (frame.title) document.title = frame.title;
        break;
      case "set_editor_text":
        opts.chatInputRef?.current?.insertText(frame.text);
        break;
      case "custom":
        setExtensionCustomUi((current) => {
          if (frame.closed) return current?.id === frame.id ? null : current;
          return frame;
        });
        break;
    }
  }, [addNotice, opts.chatInputRef]);

  const finishPromptWithoutStream = useCallback(async (sid: string | null = sessionIdRef.current, runId = promptRunIdRef.current) => {
    clearTerminalReconcileTimer();
    // Bail out before loadSession too: a stale finish for a previous run
    // must not overwrite the messages of the run currently streaming.
    if (runId !== undefined && promptRunIdRef.current !== runId) return;
    const responseVersion = responseRunVersionRef.current;
    let hadContent = runHadContentRef.current;
    const quotaMessage = lastQuotaErrorRef.current;
    let runError = lastRunErrorRef.current;
    const allowEmptyResponse = slashCommandRunRef.current;
    const previousEntryIds = runPreviousEntryIdsRef.current;
    if (previousEntryIds === null) return;
    let provisionalError: string | null = null;
    const initialSource = runErrorAssistantRef.current;
    if (agentRunningRef.current && sid && runError && !isQuotaLikeError(runError)
      && independentRunErrorRef.current !== runError && initialSource?.error === runError) {
      const history = catchUp.history();
      const assistant = history && !catchUp.view().leafId ? currentRunAssistant(history, previousEntryIds) : null;
      if (assistant?.role !== "assistant" || assistant.timestamp !== initialSource.timestamp
        || assistant.errorMessage?.trim() !== runError) {
        addUnconfirmedRunErrorNotice(runError, initialSource, sid, runId, responseVersion, previousEntryIds);
        provisionalError = runError;
      }
    }
    let recoveredAssistant: AgentMessage | null = null;
    let recoveryLoaded = false;
    let transcriptRead = false;
    let stillBusy = false;
    let ompRunning = false;
    try {
      // Pass the fence into loadSession: the pre-check above only guards the
      // start — a next prompt that begins while the reload is in flight must
      // not be overwritten by the finished run's snapshot.
      const loaded = sid ? await loadSession(sid, false, true, runId) : null;
      if (loaded) {
        transcriptRead = true;
        // A successful state response may report no wrapper; null instead
        // means the state request failed and cannot prove an empty completion.
        recoveryLoaded = loaded.agentState !== null;
        ompRunning = loaded.agentState?.running === true;
        const state = loaded.agentState?.state;
        stillBusy = !!(state?.isStreaming || state?.isPromptRunning || state?.isCompacting);
        if (!promptDispatchPendingRef.current && state?.responseObserved) hadContent = true;
        const { messages, entryIds } = loaded.context;
        const userIndex = messages.findLastIndex((message) => message.role === "user");
        if (userIndex >= 0 && entryIds[userIndex] && !previousEntryIds.includes(entryIds[userIndex])) {
          for (let i = userIndex + 1; i < messages.length; i += 1) {
            const message = messages[i];
            if (message.role !== "assistant") continue;
            hadContent ||= hasVisibleAssistantContent(message);
            runError = readAgentError(message) ?? runError;
          }
        }
        recoveredAssistant = currentRunAssistant(loaded.context, previousEntryIds);
      }
    } finally {
      if (!hookAliveRef.current || promptRunIdRef.current !== runId || sessionIdRef.current !== sid
        || responseRunVersionRef.current !== responseVersion || stillBusy) return;
      // Live frames can arrive while the snapshot is loading.
      hadContent ||= runHadContentRef.current;
      runError = lastRunErrorRef.current ?? runError;
      // File success alone cannot prove an empty answer when state failed.
      // Keep recovery active unless visible content or an explicit error settled it.
      if (!recoveryLoaded && !hadContent && !runError && !quotaMessage && !allowEmptyResponse) return;
      if (!agentRunningRef.current) return;
      if (runError) {
        const source = independentRunErrorRef.current === runError ? null : runErrorAssistantRef.current;
        const currentHistory = catchUp.history();
        if (source && currentHistory && !catchUp.view().leafId) {
          recoveredAssistant = currentRunAssistant(currentHistory, previousEntryIds);
        }
        const transcriptIsSource = !lastRunErrorRef.current;
        const sameAssistant = transcriptIsSource || (source?.error === runError
          && recoveredAssistant?.timestamp !== undefined && source.timestamp === recoveredAssistant.timestamp);
        const represented = !catchUp.view().leafId && sameAssistant
          && recoveredAssistant?.role === "assistant" && recoveredAssistant.errorMessage?.trim() === runError;
        if (isQuotaLikeError(runError)) {
          addNotice({ type: "error", message: runError });
          surfaceQuotaOnStream(runError);
        } else if (!represented && !(provisionalError === runError && independentRunErrorRef.current === runError)) {
          addUnconfirmedRunErrorNotice(runError, source, sid, runId, responseVersion, previousEntryIds);
        }
      } else if (quotaMessage && isQuotaLikeError(quotaMessage) && !hadContent) {
        // Silent stop: no assistant bubble to stamp — the shelf notice is the
        // in-chat message. Mid-run quota already toasted via the notice path.
        addNotice({ type: "error", message: quotaMessage });
      } else if (!hadContent && !allowEmptyResponse) {
        // Fallback for silent stops with no visible content and no explicit
        // error — never leave the user with a disappeared spinner and no
        // explanation. Builtin slash commands are allowed to complete without
        // an assistant message, hence allowEmptyResponse above.
        const message = translate("agentSession.responseFailed");
        addNotice({ type: "error", message });
      }
      catchUp.invalidate();
      eventCoalescer.reset();
      agentRunningRef.current = false;
      setAgentRunning(false);
      setAgentPhase(null);
      clearLiveToolResults();
      setRetryInfo(null);
      // A stopped omp has no children left, and asking it would start it again.
      setSubagents(ompRunning ? endSubagents : (roster) => settleSavedSubagents(endSubagents(roster)));
      setAdvisorActiveAt(0);
      subagentRosterGenerationRef.current += 1;
      // Drop per-run activity; retain bounded transcript versions for open dialogs.
      resetSubagentActivityState();
      // loadSession above already hydrated on-disk history, but it may have
      // resolved BEFORE this clear — re-issue so finished runs repopulate the
      // roster (merge is idempotent). omp says which children work on in the
      // background (the ordinary end below asks it through loadSession).
      if (sid) void refreshSubagentHistory(sid);
      if (sid && ompRunning && subagentsRef.current.some(isRunningSubagent)) void refreshSubagentRoster(sid);
      dispatch({ type: "end" });
      if (transcriptRead) dispatch({ type: "settle" });
      runHadContentRef.current = false;
      lastQuotaErrorRef.current = null;
      lastRunErrorRef.current = null;
      runErrorAssistantRef.current = null;
      independentRunErrorRef.current = null;
      slashCommandRunRef.current = false;
      onAgentEnd?.();
    }
  }, [addNotice, addUnconfirmedRunErrorNotice, catchUp, eventCoalescer, clearLiveToolResults, clearTerminalReconcileTimer, loadSession, onAgentEnd, refreshSubagentHistory, refreshSubagentRoster, resetSubagentActivityState, surfaceQuotaOnStream]);
  const waitForPromptSettlement = useCallback(async (sid: string, runId?: number) => {
    await delay(PROMPT_SETTLE_INITIAL_DELAY_MS);
    const startedAt = Date.now();

    while (
      hookAliveRef.current
      && sessionIdRef.current === sid
      && agentRunningRef.current
      && Date.now() - startedAt < PROMPT_SETTLE_MAX_MS
    ) {
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}?systemPrompt=0`);
        if (res.ok) {
          const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
          const state = data.state;
          if (!data.running || !state || (!state.isStreaming && !state.isPromptRunning)) {
            await finishPromptWithoutStream(sid, runId);
            return;
          }
        }
      } catch {
        // SSE remains the primary completion path.
      }
      await delay(PROMPT_SETTLE_POLL_MS);
    }
  }, [finishPromptWithoutStream]);

  const waitForBashSettlement = useCallback(async (sid: string) => {
    const recoveryId = bashRecoveryIdRef.current + 1;
    bashRecoveryIdRef.current = recoveryId;

    while (
      bashRunningRef.current
      && bashRecoveryIdRef.current === recoveryId
      && sessionIdRef.current === sid
    ) {
      await delay(BASH_STATE_RECONCILE_MS);
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}?systemPrompt=0`);
        if (!res.ok) continue;
        const data = await res.json() as { state?: AgentStateResponse };
        if (data.state?.isBashRunning) continue;

        await loadSession(sid);
        if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid) return;
        bashRunningRef.current = false;
        setBashRunning(false);
        setPendingBash(null);
        return;
      } catch {
        // Keep polling while the page is mounted; network recovery is transparent.
      }
    }
  }, [loadSession]);

  // The 2 s gauge and the 15 s reconcile read the same get_state snapshot.
  // Unchanged small polled fields keep their state identity (scheduledPrompts
  // is [] on every fresh reply), so a poll that sees the same answer does not
  // re-render the chat.
  const applyGaugeState = useCallback((state: AgentStateResponse | undefined, revision: number) => {
    const tps = state?.tokensPerSecond;
    setTokensPerSecond(typeof tps === "number" && Number.isFinite(tps) && tps > 0 ? tps : null);
    if (!state) return;
    setUsageLimit((prev) => (JSON.stringify(prev) === JSON.stringify(state.usageLimit) ? prev : state.usageLimit));
    if (revision === scheduledRevisionRef.current) {
      setScheduledPrompts((prev) => (JSON.stringify(prev) === JSON.stringify(state.scheduledPrompts) ? prev : state.scheduledPrompts));
    }
  }, []);

  // Reconcile client streaming state with the server. When SSE events are
  // missed (network drop, mobile tab backgrounded, half-open connection),
  // agent_end never arrives and the UI stays in streaming state forever.
  // If the server reports idle while we still think it's running, finish
  // through the same path as prompt_done.
  const reconcileAgentState = useCallback(async (sid: string) => {
    if (!agentRunningRef.current && !isCompactingRef.current) return;
    const runId = promptRunIdRef.current;
    const responseVersion = responseRunVersionRef.current;
    const compactionGen = compactionGenRef.current;
    // One request at a time per run: concurrent triggers coalesce into the
    // in-flight request and re-issue on its completion (see release below).
    const guard = reconcileGuardRef.current;
    if (!guard) return;
    const token = guard.tryAcquire();
    if (token === null) return;
    try {
      const queueRevision = ++queueSeqRef.current;
      const scheduledRevision = scheduledRevisionRef.current;
      const goalRead = goalView.beginRead();
      const res = await fetch(`/api/agent/${encodeURIComponent(sid)}?systemPrompt=0`);
      if (!res.ok) return;
      const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
      // A slow response can straddle a run boundary (previous run finished
      // and the user already started the next one while this request was in
      // flight) — everything in it is stale, drop it.
      if (!hookAliveRef.current || sessionIdRef.current !== sid || promptRunIdRef.current !== runId
        || responseRunVersionRef.current !== responseVersion) return;
      const state = data.state;
      if (!promptDispatchPendingRef.current && state?.responseObserved) runHadContentRef.current = true;
      // Manual compaction emits no completion event; native state releases
      // its controls independently of live transcript hydration. No state
      // (wrapper destroyed) means nothing is compacting. A compaction that
      // started or ended meanwhile, or one this tab is still sending, wins.
      applyNativeCompacting(state?.isCompacting ?? false, compactionGen);
      // Also mid-run: this poll is the only todo-phase refresh while streaming.
      if (state?.todoPhases !== undefined) setTodoPhases(state.todoPhases ?? []);
      updateGoal((view) => view.applyState(goalRead, data));
      // And the only reliable re-sync for a missed subagent lifecycle frame. Not for a stopped omp: the question starts it.
      if (data.running) void refreshSubagentRoster(sid);
      applyQueueStateSnapshot(queueRevision, state?.queuedMessages);
      const busy = data.running && state
        && (state.isStreaming || state.isPromptRunning || state.isCompacting);
      // Mid-run, not after it: context usage grows with every token and the
      // ring has no other live source. A run that continues an old
      // conversation starts with none at all, so waiting for the idle branch
      // below left the ring blank for the whole generation and let it fill in
      // only when the run ended (#187).
      if (state?.contextUsage !== undefined) setContextUsage(state.contextUsage ?? null);
      if (busy) applyGaugeState(state, scheduledRevision);
      if (busy || !agentRunningRef.current) return;
      if (state) {
        if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt ?? null);
        if (state.extensionStatuses !== undefined) setExtensionStatuses(state.extensionStatuses ?? []);
        if (state.extensionWidgets !== undefined) setExtensionWidgets(state.extensionWidgets ?? []);
      }
      await finishPromptWithoutStream(sid, runId);
    } catch {
      // Network still down — the next poll / visibility / online tick retries.
    } finally {
      // A trigger that landed while this request was in flight must not be
      // lost: re-issue one reconcile immediately (only if still relevant).
      // The token scopes the release: if a new run reset the guard (or this
      // request lost ownership to a newer acquire), the stale owner's
      // release() is a no-op — it must not clear the new run's lock.
      const reissue = guard.release(token);
      if (reissue && (agentRunningRef.current || isCompactingRef.current) && promptRunIdRef.current === runId && sessionIdRef.current === sid) {
        void reconcileAgentState(sid);
      }
    }
  }, [applyGaugeState, applyNativeCompacting, applyQueueStateSnapshot, finishPromptWithoutStream, refreshSubagentRoster, goalView, updateGoal]);

  // Recovery net for missed SSE events: while a prompt or compaction runs, verify
  // against the server periodically and whenever the tab returns to the
  // foreground or the network comes back. This fixes missed `agent_end` events
  // from background tabs or half-open connections.
  useEffect(() => {
    const reconcile = () => {
      // Read the ref on every tick: for brand-new sessions the id is
      // assigned only after ensure_session returns.
      const sid = sessionIdRef.current;
      if (sid) {
        void catchUp.request();
        void reconcileAgentState(sid);
        // A running side question has the same half-open-SSE exposure.
        reconcileBtw(sid);
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    const interval = agentRunning || isCompacting ? setInterval(reconcile, AGENT_STATE_RECONCILE_MS) : undefined;
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", reconcile);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", reconcile);
    };
  }, [agentRunning, isCompacting, catchUp, reconcileAgentState, reconcileBtw]);

  // A session can be mid-run without omp-web owning the process (someone is
  // driving it from a terminal, or from another omp-web window). Nothing
  // streams in that case, so derive activity from the transcript tail and poll
  // the sync endpoint for the duration — otherwise the current turn sits folded
  // and frozen while the agent works (#136).
  // The running look lasts only while the transcript still grows: a crashed foreign run must not look busy forever.
  const [externalStale, setExternalStale] = useState(false);
  useEffect(() => {
    setExternalStale(false);
    const timer = setTimeout(() => setExternalStale(true), EXTERNAL_RUN_STALE_MS);
    return () => clearTimeout(timer);
  }, [messages]);
  const externalRunActive = useMemo(
    () => cacheState === "live" && !agentRunning && !bashRunning && !externalStale && looksLikeRunningTurn(messages),
    [cacheState, agentRunning, bashRunning, externalStale, messages],
  );
  useEffect(() => {
    if (!externalRunActive) return;
    const timer = setInterval(() => {
      if (!hookAliveRef.current || !sessionIdRef.current) return;
      void catchUp.request();
    }, EXTERNAL_RUN_POLL_MS);
    return () => clearInterval(timer);
  }, [externalRunActive, catchUp]);

  // Sample omp's own tokensPerSecond (get_state) at a gauge-friendly cadence
  // while a run is active; the 15s reconcile above is too slow for a gauge.
  // On run end take one trailing sample: omp publishes its final throughput
  // right around agent_end, possibly after the last in-run poll.
  useEffect(() => {
    if (!agentRunning) {
      if (!wasRunningForGaugeRef.current) return;
      wasRunningForGaugeRef.current = false;
      const sid = sessionIdRef.current;
      if (!sid) return;
      let cancelled = false;
      const revision = scheduledRevisionRef.current;
      void fetch(`/api/agent/${encodeURIComponent(sid)}?systemPrompt=0`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { state?: AgentStateResponse } | null) => {
          if (cancelled) return;
          applyGaugeState(data?.state, revision);
        })
        .catch(() => {});
      return () => { cancelled = true; };
    }
    wasRunningForGaugeRef.current = true;
    let cancelled = false;
    const id = setInterval(() => {
      const sid = sessionIdRef.current;
      if (!sid) return;
      const revision = scheduledRevisionRef.current;
      void fetch(`/api/agent/${encodeURIComponent(sid)}?systemPrompt=0`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { state?: AgentStateResponse } | null) => {
          // A sample in flight when the run ends must not overwrite the end-of-run state.
          if (cancelled) return;
          applyGaugeState(data?.state, revision);
        })
        .catch(() => {});
    }, 2000);
    return () => { cancelled = true; clearInterval(id); };
  }, [agentRunning, applyGaugeState]);

  // A different session starts from a clean slate — no stale gauge carry-over.
  useEffect(() => {
    setTokensPerSecond(null);
  }, [data?.sessionId]);

  // Counts runs that ended (any client's), so a delayed Stop can tell that
  // the run it targeted is over and whatever runs now is not its to abort.
  // Bumped on each accepted terminal agent_end (before any recovery reload)
  // and on every idle render as the reconciliation fallback.
  const runsEndedRef = useRef(0);
  useEffect(() => {
    agentRunningRef.current = agentRunning;
    if (!agentRunning) runsEndedRef.current += 1;
  }, [agentRunning]);


  /** Cancel one pending message in omp. The chip itself leaves through omp's
   *  queue snapshot; resolves to the removed message's images (empty when it
   *  had none or omp does not return them) only when omp confirms the
   *  removal, else false. */
  const removeQueuedMessage = useCallback(async (text: string, queue: "steering" | "followUp"): Promise<ChatDraftImage[] | false> => {
    const sid = sessionIdRef.current;
    if (!hookAliveRef.current || !sid || !text) return false;
    if (!queuedMessagesRef.current[queue].includes(text)) {
      addNotice({ type: "warning", message: translate("agentSession.queuedRemovalUnavailable") });
      return false;
    }
    if (queuedRemovalRef.current?.sessionId === sid) return false;
    const removal = { sessionId: sid };
    queuedRemovalRef.current = removal;
    try {
      const result = await sendAgentCommand<{ removed: boolean; images?: unknown }>(sid, {
        type: "remove_queued_message", message: text, queue,
      });
      if (result?.removed === true) return toDraftImages(result.images);
      if (hookAliveRef.current && sessionIdRef.current === sid) {
        addNotice({ type: "warning", message: translate("agentSession.queuedRemovalUnavailable") });
      }
      return false;
    } catch (error) {
      if (hookAliveRef.current && sessionIdRef.current === sid) {
        addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
      return false;
    } finally {
      if (queuedRemovalRef.current === removal) queuedRemovalRef.current = null;
    }
  }, [addNotice]);

  /** Move the first matching follow-up into omp's steering queue; the chip
   *  relabels through omp's queue snapshot. Never enqueue a copy via steer. */
  const promoteQueuedToSteer = useCallback(async (text: string) => {
    const sid = sessionIdRef.current;
    if (!hookAliveRef.current || !sid || !text || !queuedMessagesRef.current.followUp.includes(text)) return;
    if (queuedRemovalRef.current?.sessionId === sid) return;
    const promotion = { sessionId: sid };
    queuedRemovalRef.current = promotion;
    try {
      const result = await sendAgentCommand<{ promoted: boolean }>(sid, {
        type: "promote_queued_message",
        message: text,
      });
      if (result?.promoted !== true && hookAliveRef.current && sessionIdRef.current === sid) {
        addNotice({ type: "warning", message: translate("agentSession.queuedPromotionUnavailable") });
      }
    } catch (error) {
      if (!hookAliveRef.current || sessionIdRef.current !== sid) return;
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      if (queuedRemovalRef.current === promotion) queuedRemovalRef.current = null;
    }
  }, [addNotice]);

  const handleAgentEvent = useCallback((event: AgentEvent) => {
    if ((event.type === "message_start" || event.type === "message_end") && typeof event.clientMessageId === "string" && event.message) {
      const message = event.message as AgentMessage;
      if (event.type === "message_end" || message.role === "user") receiveCorrelatedMessage(event.clientMessageId, message);
      if (event.type === "message_start" && (message.role === "user" || message.role === "custom")) return;
    }
    switch (event.type) {
      case "session_history_changed": {
        const sid = sessionIdRef.current;
        if (!sid || !hookAliveRef.current) break;
        const handled = handledEditHistoryRef.current;
        if (handled?.sessionId === sid && typeof event.leafId === "string" && handled.leafIds.has(event.leafId)) break;
        const edit = editInFlightRef.current;
        if (edit?.sessionId === sid) {
          // Until HTTP identifies our marker this may be an external edit.
          // One deferred event suffices: its reload reads the latest history.
          edit.pendingHistoryChange = event;
          break;
        }
        // Other observers leave any old read-only leaf and follow the newly
        // selected runtime history in this same session.
        void reloadActiveSessionHistory(sid).then(() => {
          if (hookAliveRef.current && sessionIdRef.current === sid && !editInFlightRef.current) void catchUp.request();
        });
        break;
      }
      case "host_status":
        setHostFrame({ sessionId: sessionIdRef.current, status: event.status as HostStatus });
        break;
      case "outbox_update":
        if (Array.isArray(event.entries)) {
          outboxFrameSeenRef.current = true;
          const delivering = (event.entries as OutboxEntry[]).find((entry) => entry.state === "delivering" && Array.isArray(entry.previousEntryIds));
          dispatchBaselineRef.current = delivering?.previousEntryIds && delivering.id !== consumedBaselineIdRef.current
            ? { id: delivering.id, entryIds: delivering.previousEntryIds } : null;
          outboxRevisionRef.current += 1;
          serverOutboxRef.current = applyOutboxSnapshot(
            serverOutboxRef.current, event.entries as OutboxEntry[],
            Array.isArray(event.settledIds) ? event.settledIds as string[] : [],
            Array.isArray(event.nativeSettledIds) ? event.nativeSettledIds as string[] : [],
          );
          setServerOutbox(serverOutboxRef.current);
          const sid = sessionIdRef.current;
          if (sid) void reconcileConfirmedLocalOutbox(sid, localOutboxRef.current, serverOutboxRef.current.seen)
            .catch((error) => console.warn(`[omp-web] browser outbox reconciliation failed: ${error instanceof Error ? error.message : String(error)}`));
          // Retire only confirmations the server has listed or settled; an older empty snapshot can overtake an ACK.
          setStoredOutbox((current) => current.filter((entry) => !serverOutboxRef.current.seen.has(entry.id)));
        }
        break;
      case "queue_update": {
        const snapshot = readQueueSnapshot(event);
        if (snapshot) {
          queueAppliedSeqRef.current = ++queueSeqRef.current;
          updateQueuedMessages(snapshot);
        }
        break;
      }
      case "agent_start":
        agentStartCountRef.current += 1;
        if (!agentRunningRef.current) {
          // Outbox and external turns start here, not at Send: fence the previous turn's pending reads and remember
          // its saved entries so terminal recovery cannot reuse an older answer.
          promptRunIdRef.current += 1;
          runPreviousEntryIdsRef.current = takeDispatchBaseline() ?? catchUp.history()?.entryIds ?? [];
          if (sessionIdRef.current) void refreshSubagentRoster(sessionIdRef.current);
        }
        catchUp.invalidate();
        contextRequestSeqRef.current += 1;
        responseRunVersionRef.current += 1;
        interruptReplyPendingRef.current = false;
        if (!agentRunningRef.current) setRunAttached(false);
        agentRunningRef.current = true;
        setAgentRunning(true);
        setAgentPhase({ kind: "waiting_model" });
        clearLiveToolResults();
        promptDispatchPendingRef.current = false;
        dispatch({ type: catchUp.view().leafId ? "reset" : "start" });
        runHadContentRef.current = false;
        lastQuotaErrorRef.current = null;
        lastRunErrorRef.current = null;
        runErrorAssistantRef.current = null;
        independentRunErrorRef.current = null;
        break;
      case "agent_end": {
        // isTerminal === false means an async delivery resumes this run soon.
        if (event.isTerminal === false) break;
        // An interrupt-and-reply aborts the current turn: its terminal
        // agent_end arrives while abort_and_prompt is already starting the new
        // run — keep the running state alive for it.
        if (interruptReplyPendingRef.current) {
          interruptReplyPendingRef.current = false;
          break;
        }
        runsEndedRef.current += 1;
        clearTerminalReconcileTimer();
        catchUp.invalidate();
        eventCoalescer.reset();
        // A late agent_end can arrive over SSE after reconcileAgentState
        // already finished this run — don't re-trigger completion.
        if (!agentRunningRef.current) break;
        // Capture fallback before clearing: if the run produced no visible
        // assistant content and we saw a quota error, surface it persistently
        // even when omp sent no terminal notice.
        const hadContent = runHadContentRef.current;
        const quotaMessage = lastQuotaErrorRef.current;
        const terminalError = readTerminalAgentError(event) ?? lastRunErrorRef.current;
        const wasSlashCommand = slashCommandRunRef.current;
        if (!hadContent && !terminalError && !wasSlashCommand) {
          // On resume, even agent_end can arrive without the answer frames.
          // Reload before classifying an apparently empty completion.
          void finishPromptWithoutStream(sessionIdRef.current, promptRunIdRef.current);
          break;
        }
        if (terminalError && isQuotaLikeError(terminalError)) {
          lastQuotaErrorRef.current = terminalError;
        }
        // terminalError always surfaces (including a quota error carried on
        // the final assistant message). The stored quotaMessage is only a
        // fallback for silent stops — mid-run quota notices already toasted,
        // and re-toasting a content-producing run would duplicate the toast.
        const errorMessage = terminalError
          ?? (!hadContent && quotaMessage && isQuotaLikeError(quotaMessage) ? quotaMessage : null);
        if (errorMessage) {
          if (isQuotaLikeError(errorMessage)) {
            // Inline chat banner on the live bubble when still streaming;
            // otherwise the shelf notice is the in-chat message. No toast —
            // quota must read as a chat message, not a transient popup.
            surfaceQuotaOnStream(errorMessage);
            addNotice({ type: "error", message: errorMessage });
          } else {
            // A frame-level error is independent even if its text happens to
            // equal an earlier message. Only a saved copy of the originating
            // assistant message can replace its notice.
            const source = independentRunErrorRef.current === errorMessage ? null
              : readTerminalAgentError(event) ? terminalErrorAssistant(event, errorMessage) : runErrorAssistantRef.current;
            const previousEntryIds = runPreviousEntryIdsRef.current;
            const endedSid = sessionIdRef.current;
            const endedRunId = promptRunIdRef.current;
            const responseVersion = responseRunVersionRef.current;
            if (source?.error === errorMessage && endedSid) {
              const history = catchUp.history();
              const assistant = history && !catchUp.view().leafId
                ? currentRunAssistant(history, previousEntryIds) : null;
              if (assistant?.role !== "assistant" || assistant.timestamp !== source.timestamp
                || assistant.errorMessage?.trim() !== errorMessage) {
                addUnconfirmedRunErrorNotice(errorMessage, source, endedSid, endedRunId, responseVersion, previousEntryIds);
              }
            } else {
              addNotice({ type: "error", message: errorMessage });
            }
          }
        }
        // async, and a next prompt (or session switch) that starts while it is
        // in flight must not be overwritten by this finished run's snapshot.
        const endedSid = sessionIdRef.current;
        const endedRunId = promptRunIdRef.current;
        agentRunningRef.current = false;
        setAgentRunning(false);
        setAgentPhase(null);
        // Finished results stay until the transcript has them; only running ones are gone.
        setLiveToolResults((current) => [...current.values()].some((result) => result.partial)
          ? new Map([...current].filter(([, result]) => !result.partial)) : current);
        setRetryInfo(null);
        setSubagents(endSubagents);
        setAdvisorActiveAt(0);
        subagentRosterGenerationRef.current += 1;
        resetSubagentActivityState();
        dispatch({ type: "end" });
        // Reset per-run trackers after dispatch so fallback above can read them.
        runHadContentRef.current = false;
        lastQuotaErrorRef.current = null;
        lastRunErrorRef.current = null;
        runErrorAssistantRef.current = null;
        independentRunErrorRef.current = null;
        slashCommandRunRef.current = false;
        if (endedSid) {
          // One read pair for the end of the turn: catch-up appends only new
          // entries, and the navigation/state read carries the tree, leaf,
          // queue and totals (falling back to the full read when needed).
          void loadSession(endedSid, false, true, endedRunId).then((loaded) => {
            if (loaded && hookAliveRef.current && sessionIdRef.current === endedSid && promptRunIdRef.current === endedRunId) dispatch({ type: "settle" });
          });
        }
        onAgentEnd?.();
        break;
      }
      case "prompt_result":
        // A prompt handled entirely by a builtin/extension slash command:
        // no agent_start/agent_end pair will follow.
        if (event.agentInvoked !== false) break;
        if (!agentRunningRef.current) {
          // Slash commands such as /slow change session state without a run;
          // the running path below re-reads it via loadSession instead.
          if (sessionIdRef.current) void refreshLiveModelState(sessionIdRef.current);
          break;
        }
        // Fence with the current run id like agent_end does: the reload below
        // is async, and a prompt that starts while it is in flight must not be
        // overwritten by this finished run's snapshot.
        void finishPromptWithoutStream(sessionIdRef.current, promptRunIdRef.current);
        break;
      case "prompt_error": {
        const promptMsg = readAgentError(event.errorMessage)
          ?? readAgentError(event.error)
          ?? readAgentError(event.message)
          ?? translate("agentSession.commandFailed");
        lastRunErrorRef.current = promptMsg;
        runErrorAssistantRef.current = null;
        independentRunErrorRef.current = promptMsg;
        unconfirmedErrorNoticeRef.current = null;
        // A failed prompt is terminal: no agent_end follows it. Without this the
        // spinner and the locked input wait for the 15s reconcile poll. Fenced
        // with the run id for the same reason as prompt_result above.
        if (agentRunningRef.current) void finishPromptWithoutStream(sessionIdRef.current, promptRunIdRef.current);
        else {
          addNotice({ type: "error", message: promptMsg });
          if (isQuotaLikeError(promptMsg)) surfaceQuotaOnStream(promptMsg);
        }
        break;
      }
      case "error":
      case "agent_error":
      case "turn_error":
      case "model_error":
      case "server_error":
      case "internal_error":
      case "rpc_frame_error": {
        const message = readTerminalAgentError(event) ?? translate("agentSession.responseFailed");
        lastRunErrorRef.current = message;
        runErrorAssistantRef.current = null;
        unconfirmedErrorNoticeRef.current = null;
        independentRunErrorRef.current = message;
        if (!agentRunningRef.current) addNotice({ type: "error", message });
        break;
      }
      case "notice": {
        const level = event.level as string | undefined;
        const update = isRecord(event.branchUpdate) ? event.branchUpdate : null;
        const message = update
          ? translate(`agentSession.branchUpdate.${String(update.status)}`, {
            branch: String(update.branch), upstream: String(update.upstream), detail: String(update.detail),
            files: Array.isArray(update.files) ? update.files.slice(0, 5).join(", ") : "",
          })
          : readAgentError(event.message)
            ?? readAgentError(event.errorMessage)
            ?? readAgentError(event.error)
            ?? "";
        if (/^xd:\/\/:\s*mounted\s+mcp__/i.test(message)) {
          toast.info("MCP tools updated", message, { clamp: true });
        } else {
          const noticeType = level === "error" ? "error" : level === "warning" ? "warning" : "info";
          addNotice({
            type: noticeType,
            message,
          });
          if (!update && isQuotaLikeError(message)) {
            lastQuotaErrorRef.current = message;
            // Quota errors are actionable (wait 4h / upgrade) — show them as
            // an inline chat error on the live assistant bubble, plus a shelf
            // entry. Toast is omitted: the in-chat banner is the message.
            if (noticeType !== "error") addNotice({ type: "error", message });
            surfaceQuotaOnStream(message);
          }
        }
        break;
      }
      case "command_output": {
        const text = (event.text as string | undefined)?.trim() ?? "";
        if (/^xd:\/\/:\s*mounted\s+mcp__/i.test(text)) toast.info("MCP tools updated", text, { clamp: true });
        else if (text) {
          addNotice({ type: "info", message: text });
          if (isQuotaLikeError(text)) {
            lastQuotaErrorRef.current = text;
            surfaceQuotaOnStream(text);
          }
        }
        break;
      }
      case "thinking_level_changed": {
        const mode = event.configuredThinkingLevel ?? event.configured;
        const observed = event.thinkingLevel;
        if (catchUp.view().leafId !== null) break;
        authoritativeModelSeqRef.current += 1;
        applyThinking(mode, observed);
        // Native fixed picks omit configured; a clear may omit both fields.
        // Only the persisted summary distinguishes a pin from an observation.
        const sid = sessionIdRef.current;
        if (typeof mode !== "string" && sid) {
          const modeToken = ++thinkingModeSeqRef.current;
          const branch = branchRevisionRef.current;
          const observationToken = thinkingObservationSeqRef.current;
          void readSessionMetadata(sid).then((metadata) => {
            if (!hookAliveRef.current || sessionIdRef.current !== sid || branchRevisionRef.current !== branch || thinkingModeSeqRef.current !== modeToken) return;
            const restoreObservation = typeof observed !== "string" && thinkingObservationSeqRef.current === observationToken;
            const recorded = observedLevel(metadata?.info);
            setSessionThinking((prev) => ({ configuredThinkingLevel: metadata?.info?.configuredThinkingLevel,
              observedThinkingLevel: restoreObservation ? recorded : prev.observedThinkingLevel }));
            if (restoreObservation) setThinkingLevel(normalizeThinkingLevel(recorded));
          });
        }
        break;
      }
      case "model_changed": {
        // Bare event: omp switched the resolved model (explicit /model,
        // retry-fallback, prewalk hand-off). No payload — sync from state.
        const sid = sessionIdRef.current;
        if (!sid) break;
        const modeSeqs = { ...modeChangeSeqRef.current };
        const token = beginAuthoritativeModelSync();
        void fetch(`/api/agent/${encodeURIComponent(sid)}?systemPrompt=0`)
          .then((r) => (r.ok ? r.json() as Promise<{ state?: AgentStateResponse }> : null))
          .then((d) => {
            if (!d?.state?.model) return;
            if (sessionIdRef.current !== sid) return;
            const applied = applyAuthoritativeModel(toThinkingModelMeta(d.state.model), token);
            if (!applied) return; // stale snapshot — drop its thinking level too
            applyLiveThinking(d.state);
            if (d.state.fastModeEnabled !== undefined) setFastModeEnabled(d.state.fastModeEnabled);
            setFastModeActive(d.state.fastModeActive);
            setSlowModeSupported(d.state.slowModeSupported ?? false);
            setSlowModeEnabled(d.state.slowModeEnabled ?? false);
            setSlowModeScope(d.state.slowModeScope);
            setUsageLimit(d.state.usageLimit);
            setScheduledPrompts(d.state.scheduledPrompts);
            applyLiveModes(d.state, modeSeqs);
          })
          .catch(() => {});
        break;
      }
      case "config_update": {
        // Payload event: model + thinkingLevel snapshot after a
        // config-affecting slash command (e.g. /model).
        const model = event.model as { provider?: string; id?: string; name?: string; reasoning?: boolean; thinking?: { efforts?: string[] } } | undefined;
        if (model) applyAuthoritativeModel(toThinkingModelMeta(model));
        else if (event.thinkingLevel !== undefined || event.configuredThinkingLevel !== undefined || event.configured !== undefined) authoritativeModelSeqRef.current += 1;
        applyThinking(event.configuredThinkingLevel ?? event.configured, event.thinkingLevel);
        break;
      }
      case "available_commands_update": {
        const commands = (event.commands as RpcAvailableSlashCommand[] | undefined) ?? [];
        knownSlashCommandNamesRef.current = commands.map((command) => command.name);
        setSlashCommands(commands.map(toSlashCommandInfo).filter((c): c is SlashCommandInfo => c !== null));
        break;
      }
      case "message_start":
      case "message_update": {
        // Ignore streaming events arriving after this run already finished
        // (e.g. SSE data buffered while the tab was frozen, flushed after
        // reconcile) — they would resurrect a ghost streaming bubble.
        if (!agentRunningRef.current || catchUp.view().leafId) break;
        const msg = event.message as Partial<AgentMessage> | undefined;
        const messageError = readAgentError(msg);
        if (messageError) {
          lastRunErrorRef.current = messageError;
          runErrorAssistantRef.current = msg?.role === "assistant" && msg.errorMessage?.trim() === messageError
            && msg.timestamp !== undefined ? { error: messageError, timestamp: msg.timestamp } : null;
        }
        // Neither prompts nor tool results stream as a message of their own.
        if (msg?.role === "user") {
          break;
        }
        if (msg?.role === "toolResult") {
          setAgentPhase(null);
          break;
        }
        if (msg?.role === "custom" && (msg as CustomMessage).customType === "advisor") {
          // The advisor review streams in mid-run: light the composer thunder
          // while it works, not only once its message completes. Functional
          // update keeps per-frame updates from re-rendering needlessly.
          setAdvisorActiveAt((prev) => (prev === 0 ? Date.now() : prev));
        }
        if (msg) {
          if (hasVisibleAssistantContent(msg)) runHadContentRef.current = true;
          const text = extractMessageText(msg);
          if (text && isQuotaLikeError(text)) lastQuotaErrorRef.current = text.slice(0, 800);
          dispatch({ type: "update", message: normalizeToolCalls(msg as AgentMessage) });
        }
        setAgentPhase(null);
        break;
      }
      case "message_end": {
        void catchUp.request();
        const completed = event.message as AgentMessage | undefined;
        // Same late-event guard: after reconcile finished this run,
        // loadSession already loaded this message from the session file —
        // appending it again would duplicate it.
        if (!agentRunningRef.current) break;
        if (completed?.role === "user" && !event.clientMessageId && !catchUp.view().leafId
          && !confirmedMessagesRef.current.some((message) => isSameUserMessage(message, completed))) {
          setEchoedUserMessage(completed);
          dispatch({ type: "prompt", timestamp: completed.timestamp });
        }
        const messageError = readAgentError(completed);
        if (messageError) {
          lastRunErrorRef.current = messageError;
          runErrorAssistantRef.current = completed?.role === "assistant" && completed.errorMessage?.trim() === messageError
            && completed.timestamp !== undefined ? { error: messageError, timestamp: completed.timestamp } : null;
        }
        if (completed) {
          if (hasVisibleAssistantContent(completed)) runHadContentRef.current = true;
          const text = extractMessageText(completed as Partial<AgentMessage>);
          if (text && isQuotaLikeError(text)) lastQuotaErrorRef.current = text.slice(0, 800);
        }
        if (completed?.role === "custom" && (completed as CustomMessage).customType === "xdev-mount-notice") {
          toast.info("MCP tools updated", describeMcpMountNotice(completed as CustomMessage), { clamp: true });
        } else if (completed) {
          // The advisor model injects its review as a custom message mid-run;
          // surface it as live advisor activity for the composer thunder icon.
          if ((completed as CustomMessage).customType === "advisor") setAdvisorActiveAt(Date.now());
        }
        if (completed?.role === "assistant") {
          clearTerminalReconcileTimer();
          const targetSid = sessionIdRef.current;
          const targetRunId = promptRunIdRef.current;
          if (targetSid) {
            terminalReconcileTimerRef.current = setTimeout(() => {
              terminalReconcileTimerRef.current = null;
              if (
                hookAliveRef.current &&
                agentRunningRef.current &&
                sessionIdRef.current === targetSid &&
                promptRunIdRef.current === targetRunId
              ) {
                void reconcileAgentState(targetSid);
              }
            }, 1000);
          }
        }
        // A finished message stays on screen until the transcript shows its saved copy (streamReducer). A past-branch
        // view never receives that copy, so it keeps nothing.
        const keeps = !catchUp.view().leafId && completed !== undefined && ((completed.role === "assistant" && hasContentToHold(completed))
          || (completed.role === "custom" && !event.clientMessageId
            && !isMountNotice(completed as AgentMessage) && !isPassiveToolContext(completed)));
        dispatch({ type: "finish", message: keeps ? normalizeToolCalls(completed) : null });
        setAgentPhase({ kind: "waiting_model" });
        break;
      }
      case "turn_end": {
        const messageError = readTerminalAgentError(event);
        if (messageError) {
          lastRunErrorRef.current = messageError;
          runErrorAssistantRef.current = terminalErrorAssistant(event, messageError);
          if (!runErrorAssistantRef.current) {
            independentRunErrorRef.current = messageError;
            unconfirmedErrorNoticeRef.current = null;
          }
        }
        break;
      }
      case "tool_execution_start": {
        const id = event.toolCallId as string;
        const name = event.toolName as string;
        // Seed the live entry immediately: the row must show a running tool
        // from the first frame, before any output exists.
        setLiveToolResult(id, { role: "toolResult", toolCallId: id, toolName: name, content: [], partial: true });
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          if (!tools.some((t) => t.id === id)) tools.push({ id, name });
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "tool_execution_update": {
        // omp streams the FULL accumulated partial result per output chunk, so
        // the newest frame replaces the previous snapshot (the SSE coalescer
        // already drops superseded frames within a display frame).
        const id = event.toolCallId as string;
        const partial = isRecord(event.partialResult) ? event.partialResult : null;
        const content = Array.isArray(partial?.content) ? (partial.content as ToolResultMessage["content"]) : [];
        const toolName = typeof event.toolName === "string" ? event.toolName : undefined;
        setLiveToolResults((prev) => {
          const existing = prev.get(id);
          const next = new Map(prev);
          next.set(id, {
            role: "toolResult",
            toolCallId: id,
            ...(toolName ?? existing?.toolName ? { toolName: toolName ?? existing?.toolName } : {}),
            content,
            ...(partial?.details !== undefined ? { details: partial.details } : {}),
            partial: true,
          });
          return next;
        });
        break;
      }
      case "tool_execution_end": {
        const id = event.toolCallId as string;
        const finalResult = isRecord(event.result) ? event.result : null;
        // Hold the final snapshot (no longer `partial`) until the committed
        // toolResult message lands a frame later, so the row never blanks out.
        setLiveToolResult(id, {
          role: "toolResult",
          toolCallId: id,
          toolName: typeof event.toolName === "string" ? event.toolName : undefined,
          content: Array.isArray(finalResult?.content) ? (finalResult.content as ToolResultMessage["content"]) : [],
          isError: finalResult?.isError === true || event.isError === true,
          ...(finalResult?.details !== undefined ? { details: finalResult.details } : {}),
        });
        if (event.toolName === "todo" && sessionIdRef.current) {
          void reconcileAgentState(sessionIdRef.current);
        }
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          const tools = prev.tools.filter((t) => t.id !== id);
          if (tools.length === 0) return { kind: "waiting_model" };
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "goal_updated": {
        const completed = updateGoal((view) => view.applyEvent(event));
        if (completed) {
          addNotice({
            type: "success",
            message: translate("agentSession.goalComplete", {
              objective: completed.objective,
              time: formatGoalElapsed(completed.timeUsedSeconds * 1000),
              tokens: formatCompactNumber(completed.tokensUsed),
            }),
          });
        }
        break;
      }
      case "todo_reminder":
      case "todo_auto_clear":
        if (sessionIdRef.current) void reconcileAgentState(sessionIdRef.current);
        break;
      case "auto_retry_start": {
        const msg = event.errorMessage as string | undefined;
        const delayMs = typeof event.delayMs === "number" && Number.isFinite(event.delayMs) && event.delayMs > 0 ? event.delayMs : undefined;
        setRetryInfo({
          attempt: event.attempt as number,
          maxAttempts: event.maxAttempts as number,
          delayMs,
          startedAt: delayMs !== undefined ? Date.now() : undefined,
          errorMessage: msg,
        });
        if (msg && isQuotaLikeError(msg)) lastQuotaErrorRef.current = msg;
        break;
      }
      case "auto_retry_end":
        setRetryInfo(null);
        break;
      case "scheduled_prompts_update":
        scheduledRevisionRef.current++;
        setScheduledPrompts(Array.isArray(event.prompts) ? event.prompts as ScheduledPromptInfo[] : []);
        break;
      case "auto_compaction_start":
        compactionGenRef.current += 1;
        autoCompactingRef.current = true;
        setCompacting(true);
        setCompactError(null);
        setCompactResult(null);
        break;
      case "auto_compaction_end":
        compactionGenRef.current += 1;
        autoCompactingRef.current = false;
        if (localCompactionsRef.current === 0) setCompacting(false);
        if (event.errorMessage) {
          setCompactError(event.errorMessage as string);
          setCompactResult(null);
        } else if (!event.aborted && !event.skipped) {
          setCompactResult(readCompactResult(event.result, "auto"));
          if (sessionIdRef.current) void loadSession(sessionIdRef.current);
        }
        break;
      case "subagent_lifecycle": {
        // Roster fed by omp's subagent_lifecycle frames. Payload mirrors
        // SubagentLifecyclePayload (oh-my-pi task/types.ts); defensive
        // parsing degrades to ignoring the frame, never breaking the run.
        const info = parseSubagentLifecycle(event.payload);
        if (!info) break;
        mergeSubagents([info]);
        if (info.status !== "started") {
          // The final child event may have been throttled. Consume any queued
          // bump for this child and invalidate its disk transcript immediately.
          subagentVersionFlushRef.current?.delete(info.id);
          setSubagentTranscriptVersions((prev) => pruneSubagentIdMap({ ...prev, [info.id]: (prev[info.id] ?? 0) + 1 }));
        }
        break;
      }
      case "host_tool_call": {
        // The wrapper only forwards REGISTERED host tools (see rpc-manager),
        // so a frame here is always one this UI can answer.
        const id = typeof event.id === "string" ? event.id : "";
        const toolName = typeof event.toolName === "string" ? event.toolName : "";
        const args = isRecord(event.arguments) ? event.arguments : {};
        if (id && toolName) void handleHostToolCall(id, toolName, args);
        break;
      }
      case "host_tool_cancel": {
        if (typeof event.targetId === "string") pendingHostToolControllersRef.current.get(event.targetId)?.abort();
        break;
      }
      case "host_uri_request": {
        // The wrapper only forwards REGISTERED schemes (see rpc-manager).
        const id = typeof event.id === "string" ? event.id : "";
        const url = typeof event.url === "string" ? event.url : "";
        const operation = event.operation === "write" ? "write" as const : "read" as const;
        const content = typeof event.content === "string" ? event.content : undefined;
        if (id && url) void handleHostUriRequest(id, operation, url, content);
        break;
      }
      case "subagent_progress": {
        // Progress frames carry the full AgentProgress snapshot (throttled to
        // one per 150ms and flushed at terminal). The reliable key is
        // progress.id; parentToolCallId/index are fallbacks.
        const payload = event.payload as { index?: unknown; agent?: unknown; agentSource?: unknown; task?: unknown; parentToolCallId?: unknown; sessionFile?: unknown; assignment?: unknown; detached?: unknown; progress?: unknown } | undefined;
        const progress = parseSubagentProgress(payload?.progress);
        const progressId = progress?.id;
        const index = typeof payload?.index === "number" ? payload.index : (progress?.index ?? -1);
        const parentToolCallId = typeof payload?.parentToolCallId === "string" ? payload.parentToolCallId : null;
        const task = typeof payload?.task === "string" && payload.task.trim() ? payload.task : (progress?.task ?? null);
        const assignment = typeof payload?.assignment === "string" ? payload.assignment : progress?.assignment;
        if (!progressId && !task && !parentToolCallId && index < 0) break;
        // Progress keeps arriving if the start frame was missed or the roster
        // was cleared while detached children kept running. Recover from omp's
        // registry, not from this possibly late frame (which may be stale).
        if (progressId && (progress?.status === "running" || progress?.status === "pending")
          && !subagentsRef.current.some((subagent) => subagent.id === progressId && !subagent.saved)) {
          const sid = sessionIdRef.current;
          if (sid) void refreshSubagentRoster(sid);
        }
        // Fence progress frames against roster clear / new run (same as mergeSubagents).
        const progressGeneration = subagentRosterGenerationRef.current;
        const progressRunId = promptRunIdRef.current;
        const progressSid = sessionIdRef.current;
        setSubagents((prev) => {
          if (subagentRosterGenerationRef.current !== progressGeneration || promptRunIdRef.current !== progressRunId || sessionIdRef.current !== progressSid) return prev;
          if (prev.length === 0) return prev;
          let target = -1;
          if (progressId) {
            // A valid progress frame names its subagent; if that id is gone the
            // frame is stale (terminal frame was missed, then cleared) — falling
            // back to parentToolCallId/index could overwrite a DIFFERENT child.
            target = prev.findIndex((subagent) => subagent.id === progressId);
          } else {
            // ID-less fallback frames: prefer the exact (parent, index) pair
            // (batch children share parentToolCallId), then each key alone.
            if (parentToolCallId && index >= 0) {
              target = prev.findIndex((subagent) => subagent.parentToolCallId === parentToolCallId && subagent.index === index);
            }
            if (target === -1 && parentToolCallId) target = prev.findIndex((subagent) => subagent.parentToolCallId === parentToolCallId);
            if (target === -1 && index >= 0) target = prev.findIndex((subagent) => subagent.index === index);
          }
          if (target === -1 || prev[target].saved) return prev;
          const current = prev[target];
          const nextEntry: SubagentInfo = {
            ...current,
            agent: typeof payload?.agent === "string" ? payload.agent : current.agent,
            // The snapshot's agent-source literal lives in payload.agentSource,
            // not payload.agent (which holds the agent name).
            agentSource:
              typeof payload?.agentSource === "string"
                && (payload.agentSource === "bundled" || payload.agentSource === "user" || payload.agentSource === "project")
                ? payload.agentSource
                : current.agentSource,
            ...(typeof payload?.sessionFile === "string" ? { sessionFile: payload.sessionFile } : {}),
            ...(typeof payload?.detached === "boolean" ? { detached: payload.detached } : {}),
            ...(task ? { task } : {}),
            ...(assignment !== undefined ? { assignment } : {}),
            ...(progress ? { progress } : {}),
            lastUpdate: Date.now(),
            source: "live",
          };
          // Progress frames arrive every ~150ms; skip rerender when no displayed field changed.
          // Avoid double JSON.stringify on hot path — field compare is cheaper than serializing whole entries.
          if (
            current.agent === nextEntry.agent &&
            current.agentSource === nextEntry.agentSource &&
            current.sessionFile === nextEntry.sessionFile &&
            current.detached === nextEntry.detached &&
            current.task === nextEntry.task &&
            current.assignment === nextEntry.assignment &&
            JSON.stringify(current.progress) === JSON.stringify(nextEntry.progress)
          ) return prev;
          const next = [...prev];
          next[target] = nextEntry;
          return next;
        });
        break;
      }
      case "subagent_event": {
        // An events-level subscription embeds raw child-session events here.
        // The transcript remains paged on the server; a per-child revision
        // tells an open subagent view to fetch only the appended byte range. Also
        // keep a bounded live-activity buffer for that view.
        const payload = event.payload as { id?: unknown; event?: unknown } | undefined;
        const subagentId = typeof payload?.id === "string" ? payload.id : null;
        if (subagentId) {
          const pending = subagentVersionFlushRef.current ?? (subagentVersionFlushRef.current = new Set());
          pending.add(subagentId);
          const activity = parseSubagentActivityEvent(payload);
          if (activity) {
            const actMap = subagentActivityFlushRef.current ?? (subagentActivityFlushRef.current = new Map());
            const list = actMap.get(subagentId) ?? [];
            list.push(activity);
            actMap.set(subagentId, list);
          }
          if (subagentVersionFlushFrameRef.current === null) {
            subagentVersionFlushFrameRef.current = requestAnimationFrame(() => {
              subagentVersionFlushFrameRef.current = null;
              const queued = subagentVersionFlushRef.current;
              subagentVersionFlushRef.current = null;
              const queuedActs = subagentActivityFlushRef.current;
              subagentActivityFlushRef.current = null;
              if (queued && queued.size > 0) {
                setSubagentTranscriptVersions((prev) => {
                  let next = prev;
                  for (const id of queued) next = { ...next, [id]: (next[id] ?? 0) + 1 };
                  return pruneSubagentIdMap(next);
                });
              }
              if (queuedActs && queuedActs.size > 0) {
                setSubagentEvents((prev) => {
                  const next = { ...prev };
                  for (const [id, acts] of queuedActs.entries()) {
                    const existing = next[id] ?? [];
                    const merged = [...existing, ...acts];
                    const trimmed = merged.length > SUBAGENT_ACTIVITY_BUFFER_MAX
                      ? merged.slice(merged.length - SUBAGENT_ACTIVITY_BUFFER_MAX)
                      : merged;
                    delete next[id];
                    next[id] = trimmed;
                  }
                  return pruneSubagentIdMap(next);
                });
              }
            });
          }
        }
        break;
      }
      case "ui_request":
        openExtensionDialog(event as unknown as UiDialogRequest);
        break;
      case "ui_end":
        if (typeof event.id === "number" || typeof event.id === "string") endExtensionDialog(event.id);
        break;
      case "ui":
        handleExtensionUiFrame(event as unknown as UiPresentationFrame);
        break;
    }
  }, [addNotice, addUnconfirmedRunErrorNotice, catchUp, eventCoalescer, clearLiveToolResults, clearTerminalReconcileTimer, endExtensionDialog, finishPromptWithoutStream, handleExtensionUiFrame, handleHostToolCall, handleHostUriRequest, loadSession, reloadActiveSessionHistory, mergeSubagents, onAgentEnd, openExtensionDialog, receiveCorrelatedMessage, reconcileAgentState, refreshLiveModelState, refreshSubagentRoster, resetSubagentActivityState, applyAuthoritativeModel, applyLiveModes, applyThinking, applyLiveThinking, beginAuthoritativeModelSync, setCompacting, setLiveToolResult, surfaceQuotaOnStream, updateQueuedMessages, updateGoal]);
  handleAgentEventRef.current = handleAgentEvent;
  syncActionsRef.current = {
    metadata: (context, version, hasLive = liveModelMeta !== null || currentModelOverride !== null) => {
      const selectedBranch = catchUp.view().leafId !== null;
      if (selectedBranch) {
        restoreThinking(context);
        return;
      }
      if (version !== authoritativeModelSeqRef.current || modelCommandPendingRef.current > 0 || agentRunningRef.current || hasLive || (isNew && pendingModel)) return;
      restoreThinking(context);
      // A current file-only snapshot is authoritative again after its wrapper disappears.
      setLiveModelMeta(null);
      setCurrentModelOverride(null);
    },
    subscribe: (force) => {
      const sid = sessionIdRef.current;
      const source = eventSourceRef.current;
      if (hookAliveRef.current && sid && (force || !source || source.readyState === EVENT_STREAM_CLOSED)) {
        if (force) {
          responseRunVersionRef.current += 1;
          runHadContentRef.current = false;
          lastQuotaErrorRef.current = null;
          lastRunErrorRef.current = null;
          runErrorAssistantRef.current = null;
          independentRunErrorRef.current = null;
        }
        void connectEvents(sid, true);
        return true;
      }
      return false;
    },
    live: (snapshot, fields) => {
      if (catchUp.view().leafId) return;
      // Newer queued message/tool events belong to fields we will retain below.
      // Flush rather than dropping them when another snapshot field is recoverable.
      eventCoalescer.flush();
      // A compaction keeps a running prompt alive (omp may compact mid-run), but alone it is no
      // prompt run: nothing would end it with a reply, and settling it reported an empty response.
      const promptBusy = snapshot.isStreaming || snapshot.isPromptRunning;
      const busy = promptBusy || snapshot.isCompacting;
      if (fields.lifecycle) {
        if (promptBusy && !agentRunningRef.current) {
          promptRunIdRef.current += 1;
          runPreviousEntryIdsRef.current = takeDispatchBaseline() ?? catchUp.history()?.entryIds ?? [];
          if (sessionIdRef.current) void refreshSubagentRoster(sessionIdRef.current);
          responseRunVersionRef.current += 1;
          runHadContentRef.current = false;
          lastQuotaErrorRef.current = null;
          lastRunErrorRef.current = null;
          runErrorAssistantRef.current = null;
          independentRunErrorRef.current = null;
        }
        if (!promptDispatchPendingRef.current && snapshot.responseObserved) runHadContentRef.current = true;
        applyNativeCompacting(snapshot.isCompacting, compactionGenRef.current);
        if (!busy && agentRunningRef.current) {
          // Startup may still be sending the prompt; only a dispatched run can settle.
          if (!promptDispatchPendingRef.current && sessionIdRef.current) void reconcileAgentState(sessionIdRef.current);
          return;
        }
        if (promptBusy && !agentRunningRef.current) {
          setRunAttached(true);
          agentRunningRef.current = true;
          setAgentRunning(true);
        }
      }
      if (fields.message) {
        dispatch(snapshot.streamingMessage
          ? { type: "update", message: normalizeToolCalls(displayMessage(snapshot.streamingMessage) as AgentMessage) }
          // Between message_end and its saved copy the server has no message:
          // a held reply stays.
          : { type: "idle", streaming: snapshot.isStreaming });
        if (!promptDispatchPendingRef.current && hasVisibleAssistantContent(snapshot.streamingMessage)) runHadContentRef.current = true;
        const messageError = readAgentError(snapshot.streamingMessage);
        if (messageError) {
          lastRunErrorRef.current = messageError;
          const message = snapshot.streamingMessage;
          runErrorAssistantRef.current = message?.role === "assistant" && message.errorMessage?.trim() === messageError
            && message.timestamp !== undefined ? { error: messageError, timestamp: message.timestamp } : null;
        }
      }
      // omp's next delta applies to this snapshot, or completes deltas that arrived without their message.
      eventCoalescer.seed(snapshot.streamingMessageId ?? null, snapshot.streamingMessage, snapshot.cursor.sequence, fields.message);
      if (fields.tools) {
        const preserve = fields.tools;
        setLiveToolResults((current) => new Map([...current].filter(([id]) => preserve.has(id))));
        setAgentPhase((current) => {
          const tools = current?.kind === "running_tools" ? current.tools.filter(({ id }) => preserve.has(id)) : [];
          return tools.length ? { kind: "running_tools", tools } : agentRunningRef.current ? { kind: "waiting_model" } : null;
        });
        for (const event of snapshot.toolEvents) {
          if (preserve.has(event.toolCallId)) continue;
          handleAgentEvent({ ...event, type: "tool_execution_start" });
          if (event.type === "tool_execution_update") handleAgentEvent(event);
        }
      }
    },
  };

  // A thinking change shows in the composer at once and reaches omp one request at a time per session. Picks within
  // THINKING_COALESCE_MS of each other become one command; a pick made while a command is out is remembered and goes
  // when that one settles (skipped when omp just confirmed that very level), so a failure of the older request never
  // undoes the newer choice. Until the read-back after its command lands the wanted level stays on screen, and every
  // other read (polls, events, transcript sync) only fills the confirmed pair behind it.
  const deliverThinking = useCallback(async (sid: string): Promise<void> => {
    for (;;) {
      const queue = thinkingQueues.get(sid);
      const wish = thinkingWishes.get(sid);
      if (!queue || !wish) {
        thinkingQueues.delete(sid);
        return;
      }
      const waiting = queue.waiters;
      queue.waiters = new Set();
      thinkingModeSeqRef.current += 1;
      authoritativeModelSeqRef.current += 1;
      modelCommandPendingRef.current += 1;
      let outcome: "confirmed" | "refused" | "unknown" = "confirmed";
      let failure: unknown;
      let confirmed: string | undefined;
      try {
        const request = sendAgentCommand(sid, wish.level === undefined ? { type: "cycle_thinking_level" } : { type: "set_thinking_level", level: wish.level });
        const answer = () => { command.done = true; };
        const command: NonNullable<ThinkingQueue["command"]> = { wish, sentAt: Date.now(), answered: request.then(answer, answer), done: false };
        queue.command = command;
        try {
          await request;
        } catch (error) {
          failure = error;
          outcome = thinkingDeliveryUnknown(error) ? "unknown" : "refused";
        }
        // The chat showing the session now (the one that picked it, or a later mount of it) reads the level back, which
        // also settles a newer pick made meanwhile (skipped when omp just confirmed that level). That newer choice is
        // the one on screen, so the request it replaced keeps silent about its own failure.
        const reader = thinkingReaders.get(sid);
        const superseded = thinkingWishes.get(sid) !== wish;
        if (reader) {
          if (outcome === "refused") {
            if (!superseded) reader.notify({ type: "error", message: failure instanceof Error ? failure.message : String(failure) });
          } else {
            if (outcome === "unknown" && !superseded) reader.notify({ type: "warning", message: translate("agentSession.thinkingChangeUnconfirmed") });
            confirmed = await reader.confirm(sid);
          }
        }
      } finally {
        modelCommandPendingRef.current -= 1;
      }
      // Over: the read-back (or a definite refusal) put the confirmed pair back on screen, unless a newer choice waits.
      if (thinkingWishes.get(sid) === wish) setThinkingWish(sid, null);
      for (const resolve of waiting) resolve();
      const newest = thinkingWishes.get(sid);
      if (!newest || (outcome !== "refused" && newest.level !== undefined && newest.level === confirmed)) {
        if (newest) setThinkingWish(sid, null);
        for (const resolve of queue.waiters) resolve();
        thinkingQueues.delete(sid);
        return;
      }
    }
  }, []);

  /** A message on its way runs with the level just picked: the session's wanted level goes out now, and the message
   *  waits until omp answered it, not for the read-back (bounded: a slow or hung command must not hold the message back). */
  const settleThinkingLevel = useCallback(async (sid: string) => {
    const queue = thinkingQueues.get(sid);
    if (!queue) return;
    if (queue.timer !== null) {
      clearTimeout(queue.timer);
      queue.timer = null;
      queue.delivery = deliverThinking(sid);
    }
    const deadline = (queue.command?.sentAt ?? Date.now()) + THINKING_SEND_WAIT_MS;
    while (queue.command && !(queue.command.done && queue.command.wish === (thinkingWishes.get(sid) ?? queue.command.wish))) {
      const left = deadline - Date.now();
      if (left <= 0) return;
      // An answered command with a newer pick behind it: the chain sends that one after its read-back.
      await Promise.race([queue.command.done ? delay(50) : queue.command.answered, delay(left)]);
    }
  }, [deliverThinking]);

  // Hotkeys and picker commits share delivery, ownership and read-back rules. Answers once the change settled.
  const changeThinking = useCallback(async (level?: ThinkingLevelOption): Promise<void> => {
    if (catchUp.view().leafId !== null || branchConfirmationRef.current !== null) return;
    let sid = sessionIdRef.current;
    if (!sid) {
      // A new chat carries its level into the spawn, so no command goes for it; one whose session is being created
      // already takes the pick too, and its command follows once the session exists.
      if (level !== undefined) setThinkingLevel(level);
      // A failed creation already explained itself elsewhere; the pick stays the draft's level.
      const creating = isNew ? ensuringNewSessionRef.current : null;
      sid = creating ? await creating.catch(() => null) : null;
      if (!sid) return;
    }
    if (level !== undefined && (thinkingWishes.get(sid)?.level ?? configuredThinkingLevel) === level) return;
    const queue: ThinkingQueue = thinkingQueues.get(sid) ?? { delivery: null, command: null, timer: null, waiters: new Set() };
    thinkingQueues.set(sid, queue);
    setThinkingWish(sid, { level });
    // One command at a time: a pick while one is out is remembered for the delivery under way; otherwise it goes
    // after a short pause, so stepping over several levels sends one command (a message on its way flushes it).
    if (!queue.delivery && queue.timer === null) {
      queue.timer = setTimeout(() => {
        queue.timer = null;
        queue.delivery = deliverThinking(sid);
      }, THINKING_COALESCE_MS);
    }
    return new Promise<void>((resolve) => { queue.waiters.add(resolve); });
  }, [catchUp, configuredThinkingLevel, deliverThinking, isNew]);

  /** Ctrl/⌘+Alt+T steps the selector's ladder from the level on screen, like Shift+Tab; omp picks its own next level
   *  only for a model whose ladder is unknown here. */
  const handleCycleThinkingLevel = useCallback((): Promise<void> => {
    if (!thinkingLadder) return changeThinking();
    const shown = isNew && !sessionIdRef.current ? thinkingLevel
      : thinkingWishes.get(sessionIdRef.current ?? "")?.level ?? configuredThinkingLevel;
    return changeThinking(thinkingLadder[(thinkingLadder.indexOf(shown ?? "") + 1) % thinkingLadder.length]);
  }, [changeThinking, configuredThinkingLevel, isNew, thinkingLadder, thinkingLevel]);

  /** Holds a message in the outbox (docs/specs/2026-11-04-message-outbox-design.md): true once this browser has
   * stored it, after which omp-web delivers it whatever this tab does next. It shows as a held bubble until omp has it. */
  const holdMessage = useCallback(async (sid: string, mode: OutboxMode, message: string, images?: Pick<AttachedImage, "data" | "mimeType">[], uploads?: string[], uploadProofs?: Record<string, string>, replaces?: string) => {
    // It runs with the thinking level just picked: that command goes out first.
    await settleThinkingLevel(sid);
    try {
      await addToOutbox({
        id: newOutboxId(),
        sessionId: sid,
        scope: await getOutboxScope(sid),
        advisor: advisorEnabled,
        mode,
        message,
        ...(images?.length ? { images: images.map(({ data, mimeType }) => ({ type: "image" as const, data, mimeType })) } : {}),
        ...(uploads?.length ? { uploads } : {}),
        ...(uploadProofs ? { uploadProofs } : {}),
        ...(replaces ? { replaces } : {}),
        createdAt: Date.now(),
      });
    } catch (e) {
      addNotice({ type: "error", message: translate("agentSession.sendFailed", { detail: e instanceof Error ? e.message : String(e) }) });
      return false;
    }
    if (hookAliveRef.current && sessionIdRef.current === sid) {
      // Follow the held bubble to the end of the transcript.
      resumeFollow();
      if (!eventSourceRef.current) void connectEvents(sid, "connected");
    }
    return true;
  }, [addNotice, connectEvents, advisorEnabled, resumeFollow, settleThinkingLevel]);

  const snapshotRunEntries = useCallback(async (sid: string) => {
    // Read immediately before dispatch, not from React's last rendered state:
    // the previous terminal reload or interrupted turn can still be in flight.
    // Unlike loadSession, this must not replace the optimistic user bubble.
    const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/context?boundary=1`);
    if (res.status === 404) {
      // A session whose prompts so far were all local slash commands (skill
      // activation, …) never started an agent run, so omp wrote no session
      // file yet. There is no prior run to diff against — proceed with an
      // empty baseline instead of failing the send.
      return [];
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const snapshot = await res.json() as { entryIds: string[] };
    return snapshot.entryIds;
  }, []);

  const handleSend = useCallback(async (message: string, images?: AttachedImage[], uploads?: string[], uploadProofs?: Record<string, string>, options?: PromptSendOptions): Promise<PromptSubmissionResult> => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage && !images?.length && !uploads?.length) return { status: "rejected" };
    if (bashRunningRef.current || editInFlightRef.current) return { status: "rejected" };
    if (initialHydrationPendingRef.current) return { status: "rejected" };
    // Shell commands run during a turn too, as in omp's terminal: omp holds the
    // result back until a later prompt starts.
    const isBashCommand = !options?.promptOnly && !images?.length && !uploads?.length && trimmedMessage.startsWith("!");
    if (isBashCommand) {
      const isExcluded = trimmedMessage.startsWith("!!");
      const bashCmd = (isExcluded ? trimmedMessage.slice(2) : trimmedMessage.slice(1)).trim();
      if (!bashCmd) return { status: "rejected" };
      await executeBashRef.current?.(bashCmd, isExcluded);
      return { status: "accepted" };
    }
    if (agentRunningRef.current) return { status: "rejected" };
    const isSlashCommandPrompt = !images?.length && !uploads?.length && trimmedMessage.startsWith("/");
    // omp runs TUI-only commands such as `/guided-goal` nowhere but its own
    // terminal, so over RPC the text is sent as an ordinary prompt and the turn
    // looks like it obeyed. Say so once per name instead of staying silent
    // (#167). The prompt itself is still sent: the roster is not proof that the
    // command is unavailable, and the user may mean the literal text.
    if (isSlashCommandPrompt && isUnknownSlashCommand(trimmedMessage, knownSlashCommandNamesRef.current)) {
      const name = slashCommandName(trimmedMessage);
      if (name && !warnedSlashCommandsRef.current.has(name)) {
        warnedSlashCommandsRef.current.add(name);
        addNotice({ type: "warning", message: translate("agentSession.unknownSlashCommand", { name }) });
      }
    }

    // This is the final dispatch boundary, after web slash commands have been
    // expanded. Keep programmatic callers from entering optimistic state with
    // a body the agent route will reject.
    const promptError = validateOutgoingPrompt(message, images);
    if (promptError) {
      addNotice({ type: "error", message: promptError });
      return { status: "rejected" };
    }

    if (!isNew && session) {
      const sid = sessionIdRef.current ?? session.id;
      // The outbox owns delivery from here: Send ends once this browser has stored it, and the run state starts
      // from omp's own frames when the web server dispatches it (agent_start), not from this click.
      if (catchUp.view().leafId) {
        contextRequestSeqRef.current += 1;
        catchUp.select({ leafId: null, includePreCompaction: catchUp.view().includePreCompaction });
        branchRevisionRef.current += 1;
        void confirmBranchLiveThinking(sid, true);
      }
      return await holdMessage(sid, "prompt", message, images, uploads, uploadProofs)
        ? { status: "accepted" }
        : { status: "rejected" };
    }

    const promptRunId = promptRunIdRef.current + 1;
    clearTerminalReconcileTimer();
    promptDispatchPendingRef.current = true;

    const { userMsg, piImages } = buildOutgoingPrompt(message, images);
    setOptimisticUserMessage(userMsg);
    if (catchUp.view().leafId) catchUp.select({ leafId: null, includePreCompaction: catchUp.view().includePreCompaction });
    else catchUp.invalidate();
    eventCoalescer.reset();
    promptRunIdRef.current = promptRunId;
    runHadContentRef.current = false;
    lastQuotaErrorRef.current = null;
    lastRunErrorRef.current = null;
    runErrorAssistantRef.current = null;
    independentRunErrorRef.current = null;
    runPreviousEntryIdsRef.current = sessionIdRef.current ? null : [];
    setRunAttached(false);
    agentRunningRef.current = true;
    slashCommandRunRef.current = isSlashCommandPrompt;
    // A new run starts fresh: drop any rescued in-flight reconcile state from
    // the previous run (its late response is fenced out by the new run id).
    reconcileGuardRef.current?.reset();
    clearLiveToolResults();
    setAgentRunning(true);
    setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : { kind: "waiting_model" });
    setAdvisorActiveAt(0);
    dispatch({ type: "start" });
    resumeFollow();

    let recoveryKey = sessionIdRef.current ?? (pooled ? `new:pool:${newSessionPoolId}:${newSessionProjectId}` : newSessionCwd ? newChatDraftKey(newSessionCwd, newSessionHostId) : undefined);
    // Set just before the prompt goes out: a lost reply from any earlier command (get_state, set_model) ran no prompt.
    let promptIssued = false;
    try {
      let sentSessionId: string | null = null;
      // The agent route degrades a prompt into omp's follow-up queue when a
      // `!!` shell command owns the session (another tab or device started it,
      // so this composer never saw a run). No turn starts then, and the
      // optimistic one must not sit there spinning.
      let queuedBehindShell = false;
      if (isNew) {
        const selectedModel = newSessionModel;
        const existingSid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
        const sid = existingSid ?? await ensureNewSession();
        // Spawning takes seconds: the user may have opened another chat while
        // it was in flight (this instance is unmounted). Deliver their prompt
        // in the background, but never promote — switching the fresh chat
        // into this session's history is the "new chat shows old history" bug.
        const ownerGone = !hookAliveRef.current;

        if (sid) {
          sentSessionId = sid;
          // omp assigns the real id before the first prompt finishes. Promote
          // now so the sidebar can show this active session during streaming.
          if (!ownerGone) {
            promoteNewSession(1, message);
            if (onSessionCreated) recoveryKey = sid;
          }
          if (selectedModel) {
            setPendingModel(selectedModel);
            if (existingSid) {
              await sendAgentCommand(sid, { type: "set_model", provider: selectedModel.provider, modelId: selectedModel.modelId });
            }
          }
          // No UI left to update on a dead instance — and attaching an
          // event stream now would leak it, since this instance's unmount
          // cleanup already ran.
          if (!ownerGone) {
            await ensureEventsConnected(sid);
            void refreshSubagentRoster(sid);
          }
          if (existingSid) {
            const previousEntryIds = await snapshotRunEntries(sid);
            if (promptRunIdRef.current === promptRunId) runPreviousEntryIdsRef.current = previousEntryIds;
          }
          // The first prompt runs with the thinking level just picked too.
          await settleThinkingLevel(sid);
          promptIssued = true;
          queuedBehindShell = isQueuedWhileShellRunning(await sendAgentCommand(sid, {
            type: "prompt",
            message,
            ...(piImages?.length ? { images: piImages } : {}),
            ...(uploads?.length ? { uploads } : {}),
            ...(uploadProofs ? { uploadProofs } : {}),
          }));
        }
      }
      if (promptRunIdRef.current === promptRunId) promptDispatchPendingRef.current = false;
      if (queuedBehindShell) {
        // omp accepted the text into its follow-up queue, so this turn never
        // started: drop the optimistic bubble (the queue chip omp publishes is
        // the message's home) without putting the text back into the composer,
        // and say where it went instead of failing.
        setOptimisticUserMessage(null);
        catchUp.invalidate();
        eventCoalescer.reset();
        agentRunningRef.current = false;
        setAgentRunning(false);
        setAgentPhase(null);
        clearLiveToolResults();
        lastQuotaErrorRef.current = null;
        lastRunErrorRef.current = null;
        runErrorAssistantRef.current = null;
        independentRunErrorRef.current = null;
        slashCommandRunRef.current = false;
        dispatch({ type: "end" });
        addNotice({ type: "info", message: translate("agentSession.queuedWhileShellRunning") });
        return { status: "accepted" };
      }
      if (isSlashCommandPrompt && sentSessionId) {
        void waitForPromptSettlement(sentSessionId, promptRunId);
      }
      return { status: "accepted" };
    } catch (e) {
      if (promptRunIdRef.current !== promptRunId) return { status: "superseded" };
      promptDispatchPendingRef.current = false;
      console.error("Failed to send message:", e);
      // Every failure here (stream connect, startup, set_model, or the prompt
      // POST itself) leaves no run to show, so roll back the optimistic bubble.
      setOptimisticUserMessage(null);
      const alreadyReported = e instanceof Error && reportedCreationErrorsRef.current.has(e);
      const mayHaveRun = alreadyReported ? false : toastStoppedSend(e, promptIssued);
      if (!alreadyReported && mayHaveRun === null) {
        addNotice({
          type: "error",
          message: e instanceof EventStreamConnectionError
            ? e.message
            : translate("agentSession.sendFailed", { detail: e instanceof Error ? e.message : String(e) }),
        });
      }
      // The composer owns refused-send recovery (text, file contents and images)
      // using the draft key captured at submission, including after navigation.
      agentRunningRef.current = false;
      catchUp.invalidate();
      eventCoalescer.reset();
      setAgentRunning(false);
      setAgentPhase(null);
      clearLiveToolResults();
      lastQuotaErrorRef.current = null;
      lastRunErrorRef.current = null;
      runErrorAssistantRef.current = null;
      independentRunErrorRef.current = null;
      slashCommandRunRef.current = false;
      dispatch({ type: "end" });
      return mayHaveRun ? { status: "accepted" } : { status: "rejected", recoveryKey: sessionIdRef.current ?? recoveryKey };
    }
  }, [catchUp, eventCoalescer, isNew, pooled, newSessionPoolId, newSessionProjectId, newSessionCwd, newSessionHostId, newSessionModel, session, ensureNewSession, ensureEventsConnected, promoteNewSession, onSessionCreated, waitForPromptSettlement, addNotice, refreshSubagentRoster, clearLiveToolResults, clearTerminalReconcileTimer, snapshotRunEntries, holdMessage, confirmBranchLiveThinking, resumeFollow, settleThinkingLevel]);

  /** Abort the running agent and send the message as a fresh prompt
   * (abort_and_prompt). Only valid mid-run; the old turn's agent_end is
   * consumed by the pending-interrupt guard so the new run keeps streaming. */
  const handleInterruptAndReply = useCallback(async (message: string, images?: AttachedImage[]): Promise<boolean> => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage && !images?.length) return false;
    const sid = sessionIdRef.current;
    if (!sid || !agentRunningRef.current || editInFlightRef.current) return false;

    // Same dispatch boundary as handleSend: refuse a body the agent route
    // would reject with 413 before the optimistic bubble and run state exist.
    const promptError = validateOutgoingPrompt(trimmedMessage, images);
    if (promptError) {
      addNotice({ type: "error", message: promptError });
      return false;
    }

    clearTerminalReconcileTimer();
    // Advance the run generation so late agent_end / prompt_error / stale
    // loadSession from the aborted turn cannot stop or clobber the replacement.
    const promptRunId = ++promptRunIdRef.current;
    promptDispatchPendingRef.current = true;
    runHadContentRef.current = false;
    lastQuotaErrorRef.current = null;
    lastRunErrorRef.current = null;
    runErrorAssistantRef.current = null;
    independentRunErrorRef.current = null;
    const previousRunEntryIds = runPreviousEntryIdsRef.current;
    runPreviousEntryIdsRef.current = null;

    const { userMsg, piImages: interruptPiImages } = buildOutgoingPrompt(message, images);
    setOptimisticUserMessage(userMsg);
    catchUp.invalidate();
    eventCoalescer.reset();
    interruptReplyPendingRef.current = true;
    resumeFollow();
    try {
      await ensureEventsConnected(sid);
      void refreshSubagentRoster(sid);
      const previousEntryIds = await snapshotRunEntries(sid);
      if (promptRunIdRef.current === promptRunId && sessionIdRef.current === sid) {
        runPreviousEntryIdsRef.current = previousEntryIds;
      }
      await sendAgentCommand(sid, {
        type: "abort_and_prompt",
        message: trimmedMessage,
        ...(interruptPiImages?.length ? { images: interruptPiImages } : {}),
      });
      if (promptRunIdRef.current === promptRunId) promptDispatchPendingRef.current = false;
      return true;
    } catch (e) {
      if (promptRunIdRef.current !== promptRunId || sessionIdRef.current !== sid) return false;
      promptDispatchPendingRef.current = false;
      console.error("Failed to interrupt and reply:", e);
      if (promptRunIdRef.current === promptRunId && sessionIdRef.current === sid) {
        runPreviousEntryIdsRef.current = previousRunEntryIds;
      }
      interruptReplyPendingRef.current = false;
      setOptimisticUserMessage(null);
      // The reply may be lost after the interrupt ran: the composer must not offer the text again (a resend would
      // interrupt the replacement turn), as in handleSend. Otherwise the interrupt never started: hand the text back.
      const mayHaveRun = toastStoppedSend(e);
      if (mayHaveRun === null) addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      if (mayHaveRun) return true;
      if (trimmedMessage) opts.chatInputRef?.current?.insertIfEmpty(trimmedMessage, { promptOnly: true });
      return false;
    }
  }, [addNotice, catchUp, eventCoalescer, ensureEventsConnected, refreshSubagentRoster, clearTerminalReconcileTimer, opts.chatInputRef, snapshotRunEntries, resumeFollow]);

  const executeBash = useCallback(async (command: string, excludeFromContext: boolean) => {
    if (bashRunningRef.current || editInFlightRef.current) return;
    // Invalidate snapshots and recovery waiters from before this local command.
    bashRecoveryIdRef.current += 1;
    const inputText = `${excludeFromContext ? "!!" : "!"}${command}`;
    bashRunningRef.current = true;
    setPendingBash({ command, excludeFromContext });
    setBashRunning(true);
    const after = newestStampRef.current;
    try {
      const sid = sessionIdRef.current ?? session?.id ?? await ensureNewSession();
      if (!sid) throw new Error(translate("agentSession.shellSessionFailed"));
      const result = await sendAgentCommand<BashResultInfo>(sid, {
        type: "bash",
        command,
        excludeFromContext,
      });
      if (result?.deferred) {
        setHeldBash((prev) => [...prev, {
          command,
          after,
          message: {
            role: "bashExecution",
            command,
            output: result.output,
            exitCode: result.exitCode,
            cancelled: result.cancelled,
            truncated: result.truncated,
            timestamp: Date.now(),
          },
        }]);
      } else if (hookAliveRef.current && !agentRunningRef.current) {
        // Same abandonment rule as handleSend: navigating away mid-spawn must
        // not pull the fresh chat into this session's history. A run this tab
        // still shows as live reloads at its agent_end instead.
        await loadSession(sid);
        promoteNewSession(1, inputText);
      }
    } catch (e) {
      console.error("Failed to execute shell command:", e);
      // A stopped connection may have delivered the command: it toasts and the composer does not offer it again.
      const alreadyReported = e instanceof Error && reportedCreationErrorsRef.current.has(e);
      const mayHaveRun = alreadyReported ? false : toastStoppedSend(e);
      if (!alreadyReported && mayHaveRun === null) addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      if (!mayHaveRun) opts.chatInputRef?.current?.insertIfEmpty(inputText);
    } finally {
      bashRunningRef.current = false;
      setPendingBash(null);
      setBashRunning(false);
    }
  }, [addNotice, ensureNewSession, loadSession, opts.chatInputRef, promoteNewSession, session]);
  executeBashRef.current = executeBash;

  const withdrawAndAbort = useCallback(async (sid: string, onAbortSent: () => void) => {
    // Captured at the click: no abort below may reach a run that started
    // since (this client's next prompt or another device's).
    const runId = promptRunIdRef.current;
    const runsEnded = runsEndedRef.current;
    const sameRun = () => promptRunIdRef.current === runId && runsEndedRef.current === runsEnded;
    // Like the TUI's Esc, omp takes every pending user message back and then
    // aborts, in one step: it also catches a steer this client's queue
    // snapshot does not list yet, or one the run already claimed but never
    // recorded, which a removal by text cannot reach and which omp would
    // otherwise run as a new turn right after the abort. The texts and images
    // return to this session's draft (omp drops the images from a response
    // over its transport limit). Known window: they exist only in the
    // response until the abort finishes, so a reload during a slow abort
    // loses them.
    type RestoredQueue = { steering?: Array<{ text?: unknown; images?: unknown[]; origin?: unknown }>; followUp?: Array<{ text?: unknown; images?: unknown[]; origin?: unknown }> };
    let restoredQueue: RestoredQueue | null | undefined;
    let unsupported = false;
    let failures = 0;
    // A failure after omp already withdrew would lose the texts on the
    // per-entry path (the queue is empty by then). Retrying the same command
    // is safe instead: omp returns whatever is still queued.
    for (let attempt = 0; attempt < 2 && restoredQueue === undefined && !unsupported && (attempt === 0 || sameRun()); attempt++) {
      try {
        restoredQueue = (await sendAgentCommand<RestoredQueue>(sid, { type: "abort_and_restore_queue" })) ?? null;
      } catch (error) {
        unsupported = error instanceof Error && error.message.includes("Unknown command");
        if (!unsupported) failures += 1;
      }
    }
    if (!unsupported) {
      const steering = Array.isArray(restoredQueue?.steering) ? restoredQueue.steering : [];
      const followUp = Array.isArray(restoredQueue?.followUp) ? restoredQueue.followUp : [];
      // Origin messages (a wake-up, another session, GitHub) are not the user's draft: skip them.
      const entries = [...steering, ...followUp].filter((entry) => entry.origin == null);
      const texts = entries
        // An image-only message comes back as omp's "[Image]" chip label,
        // which is not text to put back; a literal "[Image]" without images is.
        .filter((entry) => !(entry.text === "[Image]" && Array.isArray(entry.images) && entry.images.length > 0))
        .map((entry) => entry.text)
        .filter((text): text is string => typeof text === "string" && text.length > 0);
      const images = entries.flatMap((entry) => toDraftImages(entry.images));
      if (texts.length > 0 || images.length > 0) recoverDraft(sid, { text: texts.join("\n\n"), images, promptOnly: true });
      // A failed attempt may have withdrawn messages whose texts were in the
      // lost response; say so unless the retry brought texts back.
      if (failures > 0 && texts.length === 0 && hookAliveRef.current && sessionIdRef.current === sid) {
        addNotice({ type: "warning", message: translate("agentSession.queueRestoreUncertain") });
      }
      return;
    }
    // omp before abort_and_restore_queue: take pending messages back out of
    // omp BEFORE the abort: omp runs a queued steer as soon as an abort lands
    // (and keeps a follow-up for after the next reply, #130). A message the
    // model already took (removed: false) lands in the transcript instead. A
    // steer whose send has not reached omp's queue snapshot yet is not withdrawn.
    const pending = queuedMessagesRef.current;
    const origins = pending.messageOrigins;
    const entries = [
      ...pending.steering.flatMap((text, index) => origins?.steering?.[index] ? [] : [{ text, queue: "steering" as const }]),
      ...pending.followUp.flatMap((text, index) => origins?.followUp?.[index] ? [] : [{ text, queue: "followUp" as const }]),
    ];
    const removed: boolean[] = [];
    const restored: boolean[] = [];
    let recoveredBlock = "";
    let failed = false;
    // Recover confirmed withdrawals in queue order. A later batch rewrites the
    // earlier block in order while the draft still starts with it.
    const recoverWithdrawn = () => {
      const fresh = entries.filter((_, i) => removed[i] && !restored[i]).map((entry) => entry.text);
      if (fresh.length === 0) return;
      entries.forEach((_, i) => { if (removed[i]) restored[i] = true; });
      const block = entries.filter((_, i) => restored[i]).map((entry) => entry.text).join("\n\n");
      recoverDraft(sid, { text: block, replace: recoveredBlock ? { lead: recoveredBlock, fallback: fresh.join("\n\n") } : undefined, promptOnly: true });
      recoveredBlock = block;
    };
    const removals = Promise.all(entries.map(async (entry, i) => {
      // A promotion that landed after this snapshot moved the message into
      // steering (removal from steering never moves it back): try both.
      const queues = entry.queue === "followUp" ? ["followUp", "steering"] as const : ["steering"] as const;
      try {
        for (const queue of queues) {
          // A late refusal must not reach into a newer run's steering queue.
          if (queue === "steering" && entry.queue === "followUp"
            && (promptRunIdRef.current !== runId || runsEndedRef.current !== runsEnded)) return;
          const result = await sendAgentCommand<{ removed: boolean }>(sid, { type: "remove_queued_message", message: entry.text, queue });
          if (result?.removed === true) {
            removed[i] = true;
            return;
          }
        }
      } catch (error) {
        console.error("Failed to withdraw queued message:", error);
        failed = true;
      }
    }));
    // A slow removal must not hold Stop hostage; late answers still recover
    // text. (Executor form: Promise.withResolvers is missing in Safari < 17.4.)
    let clearDeadline = () => {};
    await Promise.race([removals, new Promise((resolve) => {
      const timer = setTimeout(resolve, WITHDRAW_BEFORE_ABORT_MS);
      clearDeadline = () => clearTimeout(timer);
    })]);
    clearDeadline();
    // Text omp already gave back must survive a reload while a slower
    // removal is still pending.
    recoverWithdrawn();
    // The targeted run may have ended during the wait and another prompt
    // (this client's or another device's) started: this Stop is not for it.
    if (sameRun()) {
      try {
        await sendAgentCommand(sid, { type: "abort" });
      } catch (e) {
        console.error("Failed to abort:", e);
      }
    }
    // From here only late recovery remains: a new run's Stop must not wait on it.
    onAbortSent();
    await removals;
    recoverWithdrawn();
    if (failed && hookAliveRef.current && sessionIdRef.current === sid) {
      addNotice({ type: "warning", message: translate("agentSession.queueDiscardFailed") });
    }
  }, [addNotice]);

  // Button, Esc, and the global shortcut can all fire while a withdrawal is
  // in flight: one Stop at a time, or two recoveries interleave their text.
  // The guard covers withdrawal and abort only; late recovery of a stalled
  // removal must not swallow the Stop of a run that starts afterwards.
  const stopInFlightRef = useRef<Promise<void> | null>(null);
  const handleAbort = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    // As omp's Esc: a running turn is stopped first; a `!` command beside it keeps running.
    if (bashRunningRef.current && !agentRunningRef.current) {
      try {
        await sendAgentCommand(sid, { type: "abort_bash" });
      } catch (e) {
        console.error("Failed to abort bash:", e);
      }
      return;
    }
    if (stopInFlightRef.current) return stopInFlightRef.current;
    // An older Stop never clears a newer one's guard.
    const release = () => { if (stopInFlightRef.current === stop) stopInFlightRef.current = null; };
    const stop: Promise<void> = withdrawAndAbort(sid, release).finally(release);
    stopInFlightRef.current = stop;
    return stop;
  }, [withdrawAndAbort]);

  const handleEdit = useCallback(async (entryId: string, content: string): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!hookAliveRef.current || !sid || isNew || !entryId || initialHydrationPendingRef.current || cachedViewRef.current
      || bashRunningRef.current || agentRunningRef.current || isCompactingRef.current
      || forkInFlightRef.current || editInFlightRef.current) return false;
    const edit = { sessionId: sid, pendingHistoryChange: null as AgentEvent | null };
    editInFlightRef.current = edit;
    editGenRef.current += 1;
    setEditingEntryId(entryId);
    contextRequestSeqRef.current += 1;
    catchUp.invalidate();
    const isCurrent = () => hookAliveRef.current && sessionIdRef.current === edit.sessionId && editInFlightRef.current === edit;
    try {
      const result = await sendAgentCommand<{ cancelled: boolean; leafId: string | null; sessionId: string }>(sid, {
        type: "edit_message",
        entryId,
      });
      if (!isCurrent()) return false;
      if (!result || typeof result.sessionId !== "string" || !result.sessionId
        || typeof result.cancelled !== "boolean" || (result.leafId !== null && typeof result.leafId !== "string")) {
        throw new Error(translate("agentSession.commandFailed"));
      }
      if (result.cancelled) return false;
      // The backend accepts a changed id only through its native ownership-move
      // registry; a genuine session switch fails there. Never infer movement
      // from a history echo or a change of the user's selected session.
      const moved = result.sessionId !== sid;
      edit.sessionId = result.sessionId;
      sessionIdRef.current = result.sessionId;
      if (typeof result.leafId === "string") {
        let handled = handledEditHistoryRef.current;
        if (moved && handled?.sessionId === sid) handled.sessionId = edit.sessionId;
        if (!handled || handled.sessionId !== edit.sessionId) {
          handled = { sessionId: edit.sessionId, leafIds: new Set<string>() };
          handledEditHistoryRef.current = handled;
        }
        // Record before reloading: an echo during or after that reload must
        // not reset a later branch selection, optimistic prompt, or live turn.
        handled.leafIds.add(result.leafId);
        if (handled.leafIds.size > MAX_HANDLED_EDIT_HISTORY_MARKERS) {
          const oldest = handled.leafIds.values().next().value;
          if (oldest !== undefined) handled.leafIds.delete(oldest);
        }
        if (edit.pendingHistoryChange?.leafId === result.leafId) edit.pendingHistoryChange = null;
      }
      if (moved) void connectEvents(edit.sessionId);
      const loaded = await reloadActiveSessionHistory(edit.sessionId);
      if (!isCurrent()) return false;
      if (moved) {
        // Snapshot after the reload: typing and attachments added while it
        // awaited still belong to this edit's composer. Its identity changes
        // without remounting; only a confirmed history load may seed edit text.
        const draft = getDraft(sid) ?? { value: "", images: [], files: [] };
        const destination = getDraft(edit.sessionId);
        const value = destination ? mergeRecoveredText(destination.value, { text: draft.value }) : draft.value;
        // Free the source slot before inserting an absent target: moving a
        // draft at capacity must not evict an unrelated conversation's draft.
        clearDraft(sid);
        // Model text prefilled into an empty merged draft is model input even when it starts with `!` (its images are not restored).
        const prefilled = loaded && !value.trim() && content.trim() !== "";
        setDraft(edit.sessionId, {
          value: loaded && !value.trim() ? content : value,
          images: destination ? [...draft.images, ...destination.images] : draft.images,
          files: destination ? [...draft.files, ...destination.files] : draft.files,
          ...((prefilled || draft.promptOnly || destination?.promptOnly) ? { promptOnly: true } : {}),
          // The same upload may sit in both drafts (an id is one file): keep its first occurrence.
          uploads: destination
            ? [...(draft.uploads ?? []), ...(destination.uploads ?? [])].filter((upload, at, all) => all.findIndex((other) => other.id === upload.id) === at)
            : draft.uploads,
        });
        onSessionMoved?.(sid, edit.sessionId, draft);
      }
      if (!loaded) throw new Error(translate("agentSession.commandFailed"));
      // A moved composer adopts the merged target snapshot during its identity
      // transition; writing through the old ref could overwrite target text.
      if (!moved) opts.chatInputRef?.current?.insertIfEmpty(content, { promptOnly: true });
      return true;
    } catch (error) {
      if (isCurrent()) {
        addNotice({ type: "error", message: error instanceof Error ? error.message : translate("agentSession.commandFailed") });
      }
      return false;
    } finally {
      if (editInFlightRef.current === edit) {
        editInFlightRef.current = null;
        if (hookAliveRef.current) {
          setEditingEntryId(null);
          if (sessionIdRef.current === edit.sessionId) {
            // A cancelled/failed edit has no own marker; a distinct event must
            // still refresh the active history once this owner releases it.
            if (edit.pendingHistoryChange) handleAgentEventRef.current?.(edit.pendingHistoryChange);
            else void catchUp.request();
          }
        }
      }
    }
  }, [addNotice, catchUp, connectEvents, isNew, onSessionMoved, opts.chatInputRef, reloadActiveSessionHistory]);

  // editPrompt: omp's `branch` drops the chosen user prompt from the fork and
  // returns its text — put it in the fork's composer (edit-and-resend).
  const handleFork = useCallback(async (entryId: string, editPrompt: boolean, clone?: boolean) => {
    if (cachedViewRef.current || bashRunningRef.current || agentRunningRef.current || forkInFlightRef.current || editInFlightRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    forkInFlightRef.current = true;
    setForkingEntryId(entryId);
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string; text?: string }>(sid, {
        type: "fork",
        entryId,
        // The newest reply clones the whole session; entryId only names the
        // row for the forking state (lib/chat-fork.ts, #365).
        ...(clone ? { clone: true } : {}),
      });
      const { cancelled, newSessionId, text } = result ?? {};
      if (!cancelled && newSessionId) {
        if (editPrompt && text) setDraft(newSessionId, { value: text, images: [], files: [], promptOnly: true });
        // The forked child keeps its spawn flags: carry the advisor choice to
        // the new id, or the toggle flips off on switch and the next prompt
        // respawns the fork without --advisor.
        if (advisorEnabled) {
          setSessionAdvisorSpawn(newSessionId, true);
          try {
            localStorage.setItem(`omp-advisor-enabled:${newSessionId}`, "true");
          } catch {
            // In-memory registry still applies for this page load.
          }
        }
        // Same for the spawn toolset: the fork keeps the parent's tools.
        if (sessionToolPreset) setSessionToolPreset(newSessionId, sessionToolPreset);
        onSessionForked?.(newSessionId);
      }
    } catch (e) {
      console.error("Fork failed:", e);
    } finally {
      forkInFlightRef.current = false;
      setForkingEntryId(null);
    }
  }, [advisorEnabled, sessionToolPreset, onSessionForked]);

  const handleLeafChange = useCallback(async (leafId: string | null) => {
    if (cachedViewRef.current || bashRunningRef.current || agentRunningRef.current || editInFlightRef.current) return;
    setActiveLeafId(leafId);
    const sid = sessionIdRef.current;
    if (!sid) return;
    await loadContext(sid, leafId, false, true);
  }, [loadContext]);

  const handleModelChange = useCallback(async (provider: string, modelId: string) => {
    // The saved view's session is not connected: a model change has nothing to apply to.
    if (cachedViewRef.current) return;
    authoritativeModelSeqRef.current += 1;
    modelCommandPendingRef.current += 1;
    const choice = { provider, modelId };
    const pick = ++modelPickSeqRef.current;
    setModelSwitchesPending((count) => count + 1);
    try {
      if (isNew) {
        setNewSessionModel({ provider, modelId });
        setPendingModel({ provider, modelId });
        const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
        if (!sid) return;
        await sendAgentCommand(sid, { type: "set_model", provider, modelId });
        // A spawned new session reports /slow support per model.
        await refreshLiveModelState(sid);
        return;
      }
      const sid = sessionIdRef.current;
      if (!sid) return;
      // Show the pick at once: set_model may wait for omp to start.
      setCurrentModelOverride(choice);
      await sendAgentCommand(sid, { type: "set_model", provider, modelId });
      await refreshLiveModelState(sid);
    } catch (e) {
      // A cold-start failure (e.g. an unrestorable saved model, #277) must not
      // keep claiming the new model: drop the optimistic pick unless a newer
      // one replaced it, and explain why in a notice.
      setCurrentModelOverride((cur) => (cur === choice ? null : cur));
      console.error("Failed to set model:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      // The cached live model can predate an earlier successful pick whose
      // refresh this pick superseded: re-read what omp runs. Only for the
      // latest pick; a newer one's optimistic display would be cleared.
      const sid = sessionIdRef.current;
      if (!isNew && sid && pick === modelPickSeqRef.current) await refreshLiveModelState(sid);
    } finally {
      setModelSwitchesPending((count) => count - 1);
      modelCommandPendingRef.current -= 1;
    }
  }, [isNew, setNewSessionModel, refreshLiveModelState, addNotice]);

  const handleFastModeChange = useCallback(async (enabled: boolean) => {
    // A brand-new session has no runtime yet: the model picker updates local
    // state (so the Fast button appears), but set_fast_mode is a live-process
    // command — without spawning the session the click silently no-ops.
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current ?? await ensureNewSession();
    if (!sid) return;
    try {
      const result = await sendAgentCommand<{ enabled?: boolean; active?: boolean }>(sid, { type: "set_fast_mode", enabled });
      setFastModeEnabled(result?.enabled ?? enabled);
      setFastModeActive(result?.active);
      void refreshLiveModelState(sid);
    } catch (error) {
      console.error("Failed to change Fast mode:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice, ensureNewSession, refreshLiveModelState]);

  const handleSlowModeChange = useCallback(async (enabled: boolean) => {
    // Before omp runs, the toggle comes from the catalog: spawn it like Fast.
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current ?? await ensureNewSession();
    if (!sid) return;
    try {
      const result = await sendAgentCommand<{ enabled?: boolean }>(sid, { type: "set_slow_mode", enabled });
      setSlowModeEnabled(result?.enabled ?? enabled);
      void refreshLiveModelState(sid);
    } catch (error) {
      console.error("Failed to change Slow mode:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice, ensureNewSession, refreshLiveModelState]);

  /** Toggle automatic retry for transient model failures. */
  const handleAutoRetryChange = useCallback(async (enabled: boolean) => {
    modeChangeSeqRef.current.autoRetry += 1;
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setAutoRetryEnabled(enabled);
    try {
      await sendAgentCommand(sid, { type: "set_auto_retry", enabled });
    } catch (error) {
      setAutoRetryEnabled((current) => (current === enabled ? !enabled : current));
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice]);

  /** Change how steering interrupts the running agent (immediate vs wait). */
  const handleInterruptModeChange = useCallback(async (mode: "immediate" | "wait") => {
    modeChangeSeqRef.current.interrupt += 1;
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setInterruptMode(mode);
    try {
      await sendAgentCommand(sid, { type: "set_interrupt_mode", mode });
    } catch (error) {
      console.error("Failed to change interrupt mode:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice]);

  /** Toggle automatic context compaction on the live session. */
  const handleAutoCompactionChange = useCallback(async (enabled: boolean) => {
    modeChangeSeqRef.current.autoCompaction += 1;
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setAutoCompactionEnabled(enabled);
    try {
      await sendAgentCommand(sid, { type: "set_auto_compaction", enabled });
    } catch (error) {
      console.error("Failed to change auto-compaction:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice]);

  /** Change how queued steering messages are delivered (all at once / one at a time). */
  const handleSteeringModeChange = useCallback(async (mode: "all" | "one-at-a-time") => {
    modeChangeSeqRef.current.steering += 1;
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setSteeringMode(mode);
    try {
      await sendAgentCommand(sid, { type: "set_steering_mode", mode });
    } catch (error) {
      console.error("Failed to change steering mode:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice]);

  /** Change how queued follow-up messages are delivered. */
  const handleFollowUpModeChange = useCallback(async (mode: "all" | "one-at-a-time") => {
    modeChangeSeqRef.current.followUp += 1;
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setFollowUpMode(mode);
    try {
      await sendAgentCommand(sid, { type: "set_follow_up_mode", mode });
    } catch (error) {
      console.error("Failed to change follow-up mode:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice]);

  /** Cycle to the next available model (⌘/Ctrl+Alt+M). */
  const handleCycleModel = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    authoritativeModelSeqRef.current += 1;
    modelPickSeqRef.current += 1;
    modelCommandPendingRef.current += 1;
    try {
      await sendAgentCommand(sid, { type: "cycle_model" });
      await refreshLiveModelState(sid);
    } catch (error) {
      console.error("Failed to cycle model:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      modelCommandPendingRef.current -= 1;
    }
  }, [addNotice, refreshLiveModelState]);

  /** Stop an in-progress automatic retry from the retry banner. */
  const handleAbortRetry = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    setRetryInfo(null);
    try {
      await sendAgentCommand(sid, { type: "abort_retry" });
    } catch (error) {
      console.error("Failed to abort retry:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice]);

  const runScheduledPromptCommand = useCallback(async (type: "cancel_scheduled_prompt" | "send_scheduled_prompt_now", id: number) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    scheduledRevisionRef.current++;
    const removed = liveScheduledPrompts?.find((prompt) => prompt.id === id);
    setScheduledPrompts((prompts) => prompts?.filter((prompt) => prompt.id !== id));
    try {
      await sendAgentCommand(sid, { type, id });
    } catch (error) {
      if (removed) setScheduledPrompts((prompts) => prompts?.some((prompt) => prompt.id === id) ? prompts : [...(prompts ?? []), removed].sort((a, b) => a.dueAt - b.dueAt));
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice, liveScheduledPrompts]);
  const cancelScheduledPrompt = useCallback((id: number) => runScheduledPromptCommand("cancel_scheduled_prompt", id), [runScheduledPromptCommand]);
  const sendScheduledPromptNow = useCallback((id: number) => runScheduledPromptCommand("send_scheduled_prompt_now", id), [runScheduledPromptCommand]);
  const sessionScheduledPrompt = session?.scheduledPrompt;
  const scheduledPrompt = useMemo(() => {
    if (liveScheduledPrompts) return liveScheduledPrompts.reduce<ScheduledPromptInfo | null>((soonest, prompt) => soonest && soonest.dueAt <= prompt.dueAt ? soonest : prompt, null);
    if (!sessionScheduledPrompt) return null;
    return { dueAt: sessionScheduledPrompt.dueAt, usageReset: sessionScheduledPrompt.usageReset ? { attempt: 1, maxAttempts: 1 } : undefined };
  }, [liveScheduledPrompts, sessionScheduledPrompt]);

  const handleHandoff = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || isCompactingRef.current || agentRunningRef.current || bashRunningRef.current || editInFlightRef.current) return;
    try {
      await sendAgentCommand(sid, { type: "handoff" });
      await loadSession(sid, true);
      void refreshLiveModelState(sid);
    } catch (error) {
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice, loadSession, refreshLiveModelState]);

  const handleCompact = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || isCompactingRef.current || isCompacting || editInFlightRef.current) return;
    beginLocalCompaction();
    setCompactError(null);
    setCompactResult(null);
    try {
      const result = await sendAgentCommand<CompactCommandResult>(sid, { type: "compact" });
      setCompactResult(readCompactResult(result, "manual"));
      await loadSession(sid, true);
      void refreshLiveModelState(sid);
    } catch (e) {
      setCompactError(e instanceof Error ? e.message : String(e));
      setCompactResult(null);
    } finally {
      endLocalCompaction();
    }
  }, [beginLocalCompaction, endLocalCompaction, isCompacting, loadSession, refreshLiveModelState]);

  // A remote workspace's path means nothing on this machine: its models come from the global list.
  const remoteWorkspace = session ? remoteHostId(session.hostId) !== undefined : newSessionHostId !== undefined;
  const loadModels = useCallback(async (signal?: AbortSignal) => {
    setModelsLoading(true);
    try {
      const modelCwd = remoteWorkspace ? "" : newSessionCwd ?? session?.cwd ?? "";
      const modelsUrl = modelCwd ? `/api/models?cwd=${encodeURIComponent(modelCwd)}` : "/api/models";
      const res = await fetch(modelsUrl, { cache: "no-store", ...(signal ? { signal } : {}) }).catch(() => null);
      // A dropped connection, or a restarting server behind its proxy, says nothing about the models: ask again.
      if (!res || res.status === 502 || res.status === 503 || res.status === 504) {
        if (!signal?.aborted) setModelsMissed((missed) => missed + 1);
        return;
      }
      setModelsMissed(0);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as ModelsResponse;
      setModelNames(d.models);
      setModelError(d.modelError ?? null);
      setModelThinkingLevels(d.thinkingLevels ?? {});
      setModelThinkingLevelMaps(d.thinkingLevelMaps ?? {});
      const nextModelList = d.modelList ?? [];
      setModelList(nextModelList);
      setRecentModels(Array.isArray(d.recentModels) ? d.recentModels.filter((key): key is string => typeof key === "string") : []);
      setAnthropicSlowMode(d.anthropicSlowMode === true);
      if (isNew) {
        const match = d.defaultModel
          ? nextModelList.find((m) => m.id === d.defaultModel?.modelId && m.provider === d.defaultModel?.provider)
          : undefined;
        const displayModel = match ?? nextModelList[0];
        setNewSessionDefaultModel(displayModel ? { provider: displayModel.provider, modelId: displayModel.id } : null);
      }
    } catch (e) {
      // Surface fetch/parse failures instead of silently rendering an empty
      // model list with no error state.
      if (!signal?.aborted) setModelError(e instanceof Error ? e.message : String(e));
    } finally {
      setModelsLoading(false);
    }
  }, [isNew, newSessionCwd, remoteWorkspace, session?.cwd]);

  /** Ask a side question, or a follow-up in `recordId`'s topic. It runs beside
   * any main turn and never enters the transcript. False = refused (toasted),
   * or the chat was left meanwhile: its composer must not clear a draft that
   * now belongs to wherever the user went (e.g. the shared new-chat key). */
  const askBtw = useCallback(async (question: string, recordId?: string): Promise<boolean> => {
    if (btwAskPendingRef.current) return false;
    btwAskPendingRef.current = true;
    try {
      const sid = sessionIdRef.current ?? await ensureNewSession();
      if (!sid) {
        toast.error(translate("agentSession.noActiveSession"));
        return false;
      }
      // Spawning a fresh chat takes seconds: the user may have left it. The
      // question is still asked (omp keeps the answer in the session's BTW
      // history), but an unmounted chat must not attach a stream (its cleanup
      // already ran, so it would leak) nor promote itself — as in handleSend.
      const ownerGone = !hookAliveRef.current;
      // The session channel is observer-only: start the wrapper and attach
      // before asking, so the first deltas are not missed.
      if (!ownerGone && eventSourceRef.current?.readyState !== EVENT_STREAM_OPEN) {
        await sendAgentCommand(sid, { type: "get_state" });
        await ensureEventsConnected(sid);
      }
      const accepted = await sendBtw(sid, question, recordId);
      const ownerCurrent = hookAliveRef.current && sessionIdRef.current === sid;
      // omp wrote the session to disk to ask: leave the unsaved new-chat view
      // (URL, sidebar) like a first prompt does. No-op for existing sessions.
      if (accepted && ownerCurrent) promoteNewSession();
      return ownerCurrent;
    } catch (error) {
      if (!(error instanceof Error && reportedCreationErrorsRef.current.has(error))) toastBtwError(error);
      return false;
    } finally {
      btwAskPendingRef.current = false;
    }
  }, [ensureEventsConnected, ensureNewSession, promoteNewSession, sendBtw]);

  /** Runs one goal action against this session's omp; a new chat creates its session first. */
  const runGoal = useCallback(async (command: GoalOperation): Promise<BuiltinSlashCommandResult> => {
    if (goalBusyRef.current || editInFlightRef.current) return { handled: true, retainInput: true };
    // Setting or resuming a goal starts a turn: refuse before omp holds a goal that cannot get one.
    const blocked: GoalRefusal | null = command.action !== "create" && command.action !== "resume" ? null
      : initialHydrationPendingRef.current ? "loading"
      : bashRunningRef.current && !agentRunningRef.current ? "shell" : null;
    if (blocked) {
      const message = translate(GOAL_REFUSAL_KEYS[blocked]);
      addNotice({ type: "error", message });
      return { handled: true, error: message };
    }
    goalBusyRef.current = true;
    setGoalBusy(true);
    const notSent = new Error("objective not sent");
    let startsBefore = agentStartCountRef.current;
    try {
      // A just-flipped "Keep going" switch must have reached omp, or this starts two turns or none.
      await goalContinuationSettled();
      const sid = sessionIdRef.current ?? (command.action === "create" ? await ensureNewSession() : null);
      if (!sid) {
        const message = translate(command.action === "create" ? "agentSession.noActiveSession" : GOAL_REFUSAL_KEYS.noGoal);
        addNotice({ type: "error", message });
        return { handled: true, error: message };
      }
      // Goal events must reach this tab from the first command on.
      if (hookAliveRef.current && eventSourceRef.current?.readyState !== EVENT_STREAM_OPEN) {
        await sendAgentCommand(sid, { type: "get_state" });
        await ensureEventsConnected(sid);
      }
      const port: GoalPort = {
        send: async (goalCommand) => {
          if (goalCommand.op === "create" || goalCommand.op === "resume") startsBefore = agentStartCountRef.current;
          const read = goalView.beginRead();
          const result = await sendAgentCommand<{ state?: unknown } | null>(sid, { type: "goal", ...goalCommand });
          if (sessionIdRef.current !== sid) throw new Error(translate("agentSession.noActiveSession"));
          return updateGoal((view) => view.applyAnswer(read, result?.state));
        },
        lost: () => {
          const shown = goalView.shown();
          return shown?.lost ? shown : null;
        },
        forget: (id) => updateGoal((view) => view.forget(id)),
        assertSendable: async () => {
          if (initialHydrationPendingRef.current) throw new GoalRefusedError("loading");
          if (agentRunningRef.current) return;
          if (bashRunningRef.current) throw new GoalRefusedError("shell");
          // A shell command another tab or device started.
          const state = await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" });
          if (state?.isBashRunning && !state.isStreaming && !state.isPromptRunning) throw new GoalRefusedError("shell");
        },
        turnRunning: async () => {
          if (agentRunningRef.current) return true;
          const state = await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" });
          return Boolean(state?.isStreaming || state?.isPromptRunning);
        },
        continuesByItself: async () => {
          if (!remoteWorkspace) return readGoalContinuation().catch(() => false);
          // Another machine's setting cannot be read here: see whether a turn starts, even one already over.
          await delay(GOAL_TURN_START_MS);
          return agentStartCountRef.current !== startsBefore || port.turnRunning();
        },
        sendObjective: async (objective) => {
          const sent = await handleSend(objective, undefined, undefined, undefined, { promptOnly: true });
          // A turn that started meanwhile carries the goal already.
          if (sent.status !== "accepted" && !agentRunningRef.current) throw notSent;
        },
        abort: async () => { await sendAgentCommand(sid, { type: "abort" }); },
      };
      if (command.action === "create") {
        await createGoal(port, command.objective);
        // omp starting the turn itself sends no prompt that would list the new session.
        if (hookAliveRef.current) promoteNewSession(1, command.objective);
      } else if (command.action === "pause") {
        await pauseGoal(port);
      } else if (command.action === "resume") {
        await resumeGoal(port);
      } else {
        await dropGoal(port);
        addNotice({ type: "success", message: translate("agentSession.goalEnded") });
      }
      return { handled: true };
    } catch (error) {
      // Session creation reports its own failures, and so does handleSend except for these states.
      if (error === notSent) {
        if (bashRunningRef.current || initialHydrationPendingRef.current || editInFlightRef.current) {
          addNotice({ type: "warning", message: translate("agentSession.goalNotSent") });
        }
        return { handled: true, retainInput: true };
      }
      if (error instanceof Error && reportedCreationErrorsRef.current.has(error)) return { handled: true, error: error.message };
      const message = error instanceof GoalRefusedError ? translate(GOAL_REFUSAL_KEYS[error.reason]) : error instanceof Error ? error.message : String(error);
      addNotice({ type: "error", message });
      return { handled: true, error: message };
    } finally {
      goalBusyRef.current = false;
      setGoalBusy(false);
    }
  }, [addNotice, ensureEventsConnected, ensureNewSession, goalView, handleSend, promoteNewSession, remoteWorkspace, updateGoal]);

  const goalControls = useMemo<GoalControls>(() => ({
    goal: activeGoal,
    collapsed: goalCollapsed,
    busy: goalBusy,
    confirmingDrop: activeGoal !== null && confirmingDropId === activeGoal.id,
    local: !remoteWorkspace,
    setCollapsed: setGoalCollapsed,
    setConfirmingDrop: setConfirmingGoalDrop,
    run: (action) => { void runGoal({ action }); },
  }), [activeGoal, goalCollapsed, goalBusy, confirmingDropId, remoteWorkspace, setGoalCollapsed, setConfirmingGoalDrop, runGoal]);

  const handleBuiltinSlashCommand = useCallback(async (text: string): Promise<BuiltinSlashCommandResult> => {
    if (editInFlightRef.current) return { handled: true, retainInput: true };
    if (!text.startsWith("/")) return { handled: false };
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };

    const [, commandName, rawArgs = ""] = match;
    const args = rawArgs.trim();
    const complete = (result: BuiltinSlashCommandResult): BuiltinSlashCommandResult => {
      if (!result.handled) return result;
      if (result.error) {
        addNotice({ type: "error", message: result.error });
      } else if (result.action !== "openSessionStats") {
        addNotice({ type: "success", message: result.message ?? translate("agentSession.commandCompleted") });
      }
      return result;
    };

    let ownsCompaction = false;
    try {
      // Commands that talk to the runtime create it here. /btw <question> and the web
      // prompt commands create it inside askBtw/handleSend, which attach their own stream.
      const ensureRuntime = async () => sessionIdRef.current ?? await ensureNewSession();
      switch (commandName) {
        case "compact": {
          const sid = await ensureRuntime();
          if (!sid || isCompactingRef.current || isCompacting) return complete({ handled: true, error: translate("agentSession.noSessionToCompact") });
          ownsCompaction = true;
          beginLocalCompaction();
          setCompactError(null);
          setCompactResult(null);
          const result = await sendAgentCommand<CompactCommandResult>(sid, {
            type: "compact",
            ...(args ? { customInstructions: args } : {}),
          });
          setCompactResult(readCompactResult(result, "manual"));
          await loadSession(sid, true);
          // loadSession resolves to null unless state was requested, so promote
          // unconditionally — promoteNewSession no-ops for existing sessions and
          // is idempotent via newSessionPromotedRef.
          promoteNewSession();
          return complete({ handled: true, message: translate("agentSession.compactedContext") });
        }

        case "reload": {
          const sid = await ensureRuntime();
          if (!sid) return complete({ handled: true, error: translate("agentSession.noSessionToReload") });
          await sendAgentCommand(sid, { type: "reload" });
          await Promise.all([
            loadSession(sid, false, true),
            loadSlashCommands(),
            loadModels(),
          ]);
          return complete({ handled: true, message: translate("agentSession.reloadedResources") });
        }

        case "name": {
          const sid = await ensureRuntime();
          if (!sid) return complete({ handled: true, error: translate("agentSession.noSessionToName") });
          if (!args) return complete({ handled: true, error: translate("agentSession.nameUsage") });
          await sendAgentCommand(sid, { type: "set_session_name", name: args });
          await loadSession(sid);
          promoteNewSession();
          return complete({ handled: true, message: translate("agentSession.sessionRenamed", { name: args }) });
        }

        case "session": {
          const sid = await ensureRuntime();
          if (!sid) return complete({ handled: true, error: translate("agentSession.noActiveSession") });
          const stats = await sendAgentCommand<SessionStatsInfo>(sid, { type: "get_session_stats" });
          if (stats) {
            setSessionStatsOverride(stats);
          }
          onSessionStatsPanelOpen?.();
          return complete({ handled: true, action: "openSessionStats" });
        }

        case "btw": {
          // `/btw` alone opens the history; with a question it asks one.
          if (!args) {
            const sid = await ensureRuntime();
            if (!sid) return complete({ handled: true, error: translate("agentSession.noActiveSession") });
            void openBtwHistory(sid);
            return { handled: true };
          }
          return await askBtw(args) ? { handled: true } : { handled: true, retainInput: true };
        }

        case "copy": {
          const sid = await ensureRuntime();
          if (!sid) return complete({ handled: true, error: translate("agentSession.noActiveSession") });
          const data = await sendAgentCommand<LastAssistantTextResponse>(sid, { type: "get_last_assistant_text" });
          const textToCopy = data?.text ?? "";
          if (!textToCopy) return complete({ handled: true, error: translate("agentSession.noMessageToCopy") });
          await navigator.clipboard.writeText(textToCopy);
          return complete({ handled: true, message: translate("agentSession.copiedLastMessage") });
        }

        case "goal": {
          const command = parseGoalCommand(args);
          if (command.action === "show" || command.action === "usage" || command.action === "budget") {
            if (command.action === "budget") return complete({ handled: true, error: translate("agentSession.goalBudgetUnsupported") });
            if (command.action === "show" && goalView.shown()) {
              setGoalCollapsed(false);
              return { handled: true };
            }
            return complete({
              handled: true,
              error: translate("agentSession.commandRequiresArgs", { command: "/goal", usage: translate("chatInput.cmdGoalArg") }),
            });
          }
          // Ending a goal is confirmed first, as in the terminal.
          if (command.action === "drop" && goalView.shown()) {
            setConfirmingGoalDrop(true);
            return { handled: true };
          }
          return await runGoal(command);
        }

        default: {
          // Web-native prompt commands (/plan, /review, ...). omp's same-named
          // builtins are TUI-only and never execute over RPC, so the palette
          // shows these instead (CLIENT_BUILTIN_COMMAND_NAMES drops omp's
          // copies). handleSend runs the full prompt pipeline — optimistic
          // bubble, running state, settlement — with the expanded text.
          // /advisor is gated on the per-chat composer toggle: refuse with a
          // pointer to that toggle while the advisor is disabled.
          if (commandName === "advisor" && !advisorEnabled) {
            return complete({ handled: true, error: translate("agentSession.advisorDisabled") });
          }
          const expansion = expandWebSlashCommand(text);
          if (expansion.kind === "not-web") return { handled: false };
          if (expansion.kind === "usage-error") {
            // error keeps the user's text in the input so they can append args.
            return complete({
              handled: true,
              error: translate("agentSession.commandRequiresArgs", {
                command: expansion.command,
                usage: translate(expansion.argumentHintKey),
              }),
            });
          }
          if (commandName === "plan") setActivePlan({ objective: args });
          const sent = await handleSend(expansion.prompt);
          if (sent.status !== "accepted") {
            if (commandName === "plan") setActivePlan(null);
            return { handled: true, retainInput: true };
          }
          return { handled: true };
        }
      }
    } catch (e) {
      if (e instanceof Error && reportedCreationErrorsRef.current.has(e)) return { handled: true, error: e.message };
      return complete({ handled: true, error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (ownsCompaction) {
        endLocalCompaction();
      }
    }
  }, [addNotice, advisorEnabled, askBtw, beginLocalCompaction, endLocalCompaction, ensureNewSession, goalView, handleSend, isCompacting, loadModels, loadSession, loadSlashCommands, openBtwHistory, promoteNewSession, onSessionStatsPanelOpen, runGoal, setGoalCollapsed, setConfirmingGoalDrop]);

  // A steer or follow-up is held in the outbox like a prompt: its held bubble becomes omp's queue chip (queue_update)
  // or, delivered at once, the user message omp echoes. A slash command keeps its text; the server sends it as a
  // `prompt` with this streamingBehavior, the only command in which omp runs it.
  const handleQueued = useCallback(async (mode: "steer" | "followUp", message: string, images?: AttachedImage[], uploads?: string[], uploadProofs?: Record<string, string>) => {
    const sid = sessionIdRef.current;
    if (!sid || editInFlightRef.current) return false;
    return holdMessage(sid, mode, message, images, uploads, uploadProofs);
  }, [holdMessage]);
  const handleSteer = useCallback((message: string, images?: AttachedImage[], uploads?: string[], uploadProofs?: Record<string, string>) => handleQueued("steer", message, images, uploads, uploadProofs), [handleQueued]);
  const handleFollowUp = useCallback((message: string, images?: AttachedImage[], uploads?: string[], uploadProofs?: Record<string, string>) => handleQueued("followUp", message, images, uploads, uploadProofs), [handleQueued]);

  const heldMessagesRef = useRef(heldMessages);
  heldMessagesRef.current = heldMessages;
  localOutboxRef.current = localOutbox;
  const heldDeletionsRef = useRef(new Set<string>());
  /** Delete of a held bubble: one this browser still holds leaves IndexedDB; the server's only until dispatched (omp
   * may have it from then on, answered 409 outbox_dispatched). An uncertain bridge is a view of an id the server
   * settled, so only the browser's own copy of it (the worker still holds it if the server settled the id before the
   * worker saw its add receipt) leaves IndexedDB, and the row hides once that commits: a reload cannot bring it back. */
  const deleteHeldMessage = useCallback(async (id: string) => {
    const sid = sessionIdRef.current;
    const held = heldMessagesRef.current.find((entry) => entry.id === id);
    if (!sid || !held || held.state === "sending" || held.state === "delivering" || heldDeletionsRef.current.has(id)) return;
    heldDeletionsRef.current.add(id);
    try {
      if (serverOutboxRef.current.uncertain.has(id)) {
        if (localOutboxRef.current.some((entry) => entry.id === id)) await dropFromOutbox(id);
        markOutboxRepresented([id]);
        setStoredOutbox((entries) => entries.filter((entry) => entry.id !== id));
        setLocalOutbox((entries) => entries.filter((entry) => entry.id !== id));
      } else if (held.local) await dropFromOutbox(id);
      else await sendAgentCommand(sid, { type: "outbox_remove", id });
    } catch (e) {
      if (hookAliveRef.current && sessionIdRef.current === sid) addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
    } finally {
      heldDeletionsRef.current.delete(id);
    }
  }, [addNotice, markOutboxRepresented]);

  const heldRetriesRef = useRef(new Set<string>());
  /** Retry keeps the failed bubble's exact mode and payload, and records its lineage in IndexedDB. The server
   * atomically retires a known root; for a browser-only root, acceptance retires only same-session exact-intent
   * local lineage. A refused copy leaves the root intact, and the IDB transaction makes concurrent retries reuse one copy. */
  const retryHeldMessage = useCallback(async (id: string) => {
    const sid = sessionIdRef.current;
    const held = heldMessagesRef.current.find((entry) => entry.id === id);
    if (!sid || !held || held.state !== "failed" || editInFlightRef.current || heldRetriesRef.current.has(id) || heldDeletionsRef.current.has(id)) return;
    if (serverOutboxRef.current.represented.has(id)) return;
    if (localOutboxRef.current.some((entry) => entry.replaces === id && entry.state === "sending")) return;
    heldRetriesRef.current.add(id);
    try {
      const serverIds = serverOutboxRef.current.seen;
      const confirmedIds = new Set(localOutboxRef.current
        .filter((entry) => entry.sessionId === sid && entry.replaces !== undefined && serverIds.has(entry.id))
        .map((entry) => entry.id));
      if (serverIds.has(id)) confirmedIds.add(id);
      if (confirmedIds.size > 0) await reconcileOutbox(sid, [...confirmedIds]);

      if (!hookAliveRef.current || sessionIdRef.current !== sid || editInFlightRef.current || serverOutboxRef.current.represented.has(id)) return;
      const current = heldMessagesRef.current.find((entry) => entry.id === id);
      if (!current || current.state !== "failed") return;
      if (held.local && !localOutboxRef.current.some((entry) => entry.id === id)) return;
      if (localOutboxRef.current.some((entry) => entry.replaces === id && entry.state === "sending")) return;
      await holdMessage(sid, current.mode, current.message, current.images, current.uploads, current.uploadProofs, id);
    } catch (error) {
      if (hookAliveRef.current && sessionIdRef.current === sid) {
        addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      heldRetriesRef.current.delete(id);
    }
  }, [addNotice, holdMessage]);

  const handleAbortCompaction = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "abort_compaction" });
    } catch (e) {
      console.error("Failed to abort compaction:", e);
    }
  }, []);

  const handleToolPresetChange = useCallback(async (preset: ToolPreset) => {
    setToolPresetState(preset);
    setPreferredToolPreset(preset);
    // The preset is applied at spawn time (--tools/--no-tools flags); omp's
    // RPC protocol cannot change the toolset of an already-running session.
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (sid) {
      addNotice({ type: "info", message: translate("agentSession.toolPresetNotice") });
    }
  }, [setToolPresetState, addNotice]);

  // Apply a run omp has going for `sid` to this chat: its phase, bridges, roster and settlement waits.
  const applyLiveRun = useCallback((sid: string, agentState: { running?: boolean; state?: AgentStateResponse }, compactionGen: number) => {
    if (agentState.state?.isCompacting !== undefined) applyNativeCompacting(agentState.state.isCompacting, compactionGen);
    if (agentState.state?.isStreaming || agentState.state?.isPromptRunning) {
      if (!agentRunningRef.current) setRunAttached(true);
      agentRunningRef.current = true;
      setAgentRunning(true);
      setAgentPhase(agentState.state.isStreaming ? { kind: "waiting_model" } : { kind: "running_command" });
      dispatch({ type: "start" });
      // Register the host-tool + URI bridges so the agent can call
      // open_url/notify/open_file and resolve pi-web://clipboard.
      void registerHostTools(sid);
      void registerHostUriSchemes(sid);
      // Rehydrate the live roster (missed lifecycle/progress frames).
      // Tracked + session-guarded: a session switch during the delay must
      // not issue a stale get_subagents against the old session.
      if (rosterRefreshTimerRef.current) {
        clearTimeout(rosterRefreshTimerRef.current);
        rosterRefreshTimerRef.current = null;
      }
      rosterRefreshTimerRef.current = setTimeout(() => {
        rosterRefreshTimerRef.current = null;
        if (sessionIdRef.current !== sid) return;
        void refreshSubagentRoster(sid);
      }, 600);
      if (!agentState.state.isStreaming && agentState.state.isPromptRunning) {
        void waitForPromptSettlement(sid);
      }
    }
    if (agentState.state?.isBashRunning) {
      bashRunningRef.current = true;
      setBashRunning(true);
      void waitForBashSettlement(sid);
    }
  }, [applyNativeCompacting, refreshSubagentRoster, registerHostTools, registerHostUriSchemes, waitForBashSettlement, waitForPromptSettlement]);
  // Attach to a run omp has going for `sid` when this chat has no stream yet: on
  // load, and when the running channel reports a run that started after the load
  // (another tab or device, or a send from a chat instance the user left).
  const attachLiveRun = useCallback((sid: string, agentState: { running?: boolean; state?: AgentStateResponse }, compactionGen: number) => {
    if (!agentState.running || eventSourceRef.current) return;
    void connectEvents(sid);
    applyLiveRun(sid, agentState, compactionGen);
  }, [applyLiveRun, connectEvents]);
  adoptObservedRunRef.current = (sid, source) => {
    if (agentRunningRef.current || bashRunningRef.current) return;
    // Any local operation that started meanwhile owns the session's state: this answer would be stale.
    const generation = () => `${promptRunIdRef.current}:${bashRecoveryIdRef.current}:${editGenRef.current}:${compactionGenRef.current}`;
    const before = generation();
    const compactionGen = compactionGenRef.current;
    void fetch(`/api/agent/${encodeURIComponent(sid)}?systemPrompt=0`)
      .then((res) => (res.ok ? res.json() as Promise<{ running?: boolean; state?: AgentStateResponse }> : null))
      .then((data) => {
        if (!data?.running || !hookAliveRef.current || sessionIdRef.current !== sid || eventSourceRef.current !== source
          || generation() !== before || agentRunningRef.current || bashRunningRef.current) return;
        applyLiveRun(sid, data, compactionGen);
        void refreshLiveModelState(sid);
      })
      .catch(() => {
        // The stream's own frames (agent_end, the next agent_start) still carry the run.
      });
  };
  // The running-frame attach has no loadSession behind it: the run (maybe from another
  // device) can use another model or thinking level, so sync them as a command does.
  const attachStartedRunRef = useRef<(sid: string, agentState: { running?: boolean; state?: AgentStateResponse }, compactionGen: number) => void>(() => {});
  attachStartedRunRef.current = (sid, agentState, compactionGen) => {
    attachLiveRun(sid, agentState, compactionGen);
    if (agentState.running) void refreshLiveModelState(sid);
  };

  // The sidebar's running badge comes from this channel; a chat showing that
  // session without a stream rechecks omp and attaches, so it never needs a reload.
  useEffect(() => {
    const sid = session?.id;
    if (!sid) return;
    const source = openEventStream({ kind: "running" });
    let active = true;
    // The latest running frame named this session and no lookup has settled it yet.
    let wanted = false;
    let checking = false;
    let frames = 0;
    let failures = 0;
    let retryTimer: NodeJS.Timeout | undefined;
    const current = () => active && hookAliveRef.current && sessionIdRef.current === sid;
    // The chat's own open stream, or the reconnect that restores it, carries the run. A stream still
    // connecting does not: its readiness wait can still fail and close it.
    const covered = () => eventSourceRef.current?.readyState === EVENT_STREAM_OPEN || Boolean(reconnectTimerRef.current);
    // The mount's first load, a stream still connecting, and a local send, shell, Edit or compaction own
    // the session until they settle; the frame stays wanted and their release rechecks it (runningRecheckRef).
    const blocked = () => mountLoadingRef.current === sid || Boolean(eventSourceRef.current) || agentRunningRef.current
      || bashRunningRef.current || Boolean(editInFlightRef.current) || localCompactionsRef.current > 0;
    // Any local operation that started meanwhile makes a lookup stale.
    const localGeneration = () => `${promptRunIdRef.current}:${bashRecoveryIdRef.current}:${editGenRef.current}:${compactionGenRef.current}`;
    const checkRunning = () => {
      clearTimeout(retryTimer);
      retryTimer = undefined;
      if (!wanted || !current()) return;
      if (covered()) {
        wanted = false;
        return;
      }
      // A lookup in flight rechecks when it settles.
      if (blocked() || checking) return;
      checking = true;
      const generation = localGeneration();
      const compactionGen = compactionGenRef.current;
      const framesBefore = frames;
      let failed = false;
      void fetch(`/api/agent/${encodeURIComponent(sid)}?systemPrompt=0`)
        .then((res) => (res.ok ? res.json() as Promise<{ running?: boolean; state?: AgentStateResponse }> : null))
        .then((data) => {
          if (!data) {
            failed = true;
            return;
          }
          // A newer frame without this session means the run this snapshot saw has ended.
          if (!wanted || !current() || localGeneration() !== generation || covered() || blocked()) return;
          failures = 0;
          // A frame that arrived meanwhile may report a run this snapshot predates.
          if (frames === framesBefore) wanted = false;
          attachStartedRunRef.current(sid, data, compactionGen);
        })
        .catch(() => {
          failed = true;
        })
        .finally(() => {
          checking = false;
          if (failed) {
            if (wanted && current() && failures < RUNNING_LOOKUP_RETRIES) retryTimer = setTimeout(checkRunning, 1000 * 2 ** failures++);
            return;
          }
          checkRunning();
        });
    };
    runningRecheckRef.current = checkRunning;
    source.onmessage = (e) => {
      try {
        const frame = JSON.parse(e.data) as { type?: string; runningSessionIds?: unknown };
        if (frame.type !== "running" || !Array.isArray(frame.runningSessionIds)) return;
        wanted = frame.runningSessionIds.includes(sid);
        frames += 1;
        failures = 0;
        checkRunning();
      } catch {
        // Ignore malformed running frames.
      }
    };
    return () => {
      active = false;
      clearTimeout(retryTimer);
      if (runningRecheckRef.current === checkRunning) runningRecheckRef.current = null;
      source.close();
    };
  }, [session?.id]);
  // A local operation releasing the session rechecks a running frame it held back.
  useEffect(() => {
    runningRecheckRef.current?.();
  }, [agentRunning, bashRunning, isCompacting, editingEntryId]);

  // Load session on mount
  // React StrictMode re-invokes this effect for the freshly mounted keyed
  // <ChatWindow> (setup → cleanup → setup), which made every session switch
  // fetch and commit the whole transcript twice — in dev, the doubled
  // transcript commit is the dominant cost of switching sessions. Latch on the
  // session id so one mounted instance loads its session exactly once; the
  // surviving first invocation still owns the async continuation (SSE attach,
  // roster hydration), which its cleanup does not tear down.
  const mountedSessionLoadRef = useRef<string | null>(null);
  useEffect(() => {
    if (session) {
      if (mountedSessionLoadRef.current === session.id) return;
      mountedSessionLoadRef.current = session.id;
      sessionIdRef.current = session.id;
      responseRunVersionRef.current += 1;
      runHadContentRef.current = false;
      lastQuotaErrorRef.current = null;
      lastRunErrorRef.current = null;
      runErrorAssistantRef.current = null;
      independentRunErrorRef.current = null;
      catchUp.select({ leafId: null, includePreCompaction: false });
      historySwitchSeqRef.current += 1;
      setHistoryViewLoad(null);
      const compactionGen = compactionGenRef.current;
      mountLoadingRef.current = session.id;
      // A saved record that cannot be shown must not fail the load: it then reads the whole session.
      hydrationRef.current = hydrateFromCache(session.id, session.hostId).catch((e) => console.warn("Saved view not shown:", e));
      loadSession(session.id, true, true).then((loaded) => {
        if (mountLoadingRef.current === session.id) mountLoadingRef.current = null;
        if (!hookAliveRef.current || sessionIdRef.current !== session.id) return;
        const agentState = loaded?.agentState;
        if (agentState?.exited) {
          const exitKey = `${agentState.exited.id}:${agentState.exited.at}`;
          if (lastShownExitRef.current !== exitKey) {
            lastShownExitRef.current = exitKey;
            addNotice({
              id: `process-exit-${exitKey}`,
              type: "error",
              message: formatExitedSessionNotice(agentState.exited),
            });
          }
        }
        if (agentState) attachLiveRun(session.id, agentState, compactionGen);
        setLiveStateKnown(true);
        if (agentState?.state) {
          // Model + thinking level are owned by loadSession (token-guarded);
          // re-applying this same snapshot here would mint a fresh token and
          // bypass the stale-response guard.
          if (agentState.state.isCompacting !== undefined) applyNativeCompacting(agentState.state.isCompacting, compactionGen);
          if (agentState.state.contextUsage !== undefined) setContextUsage(agentState.state.contextUsage ?? null);
          if (agentState.state.systemPrompt !== undefined) setSystemPrompt(agentState.state.systemPrompt || null);
          if (agentState.state.extensionStatuses !== undefined) setExtensionStatuses(agentState.state.extensionStatuses ?? []);
          if (agentState.state.extensionWidgets !== undefined) setExtensionWidgets(agentState.state.extensionWidgets ?? []);
        }
        void catchUp.request();
        runningRecheckRef.current?.();
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attachLiveRun]);

  // The chat showing a session lends the thinking delivery its confirming read and notice board ( ThinkingReader): a
  // command that settles after a chat switch is reported by the chat mounted now, not by the one that sent it.
  useEffect(() => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    const reader: ThinkingReader = { confirm: (id) => refreshLiveModelStateRef.current(id, true), notify: addNotice };
    thinkingReaders.set(sid, reader);
    return () => { if (thinkingReaders.get(sid) === reader) thinkingReaders.delete(sid); };
  });
  useEffect(() => {
    onSystemPromptChange?.(systemPrompt);
  }, [systemPrompt, onSystemPromptChange]);

  useEffect(() => {
    onSystemPromptLoaderChange?.(loadSystemPrompt);
    return () => onSystemPromptLoaderChange?.(null);
  }, [loadSystemPrompt, onSystemPromptLoaderChange]);

  useEffect(() => {
    if (!onBranchDataChange) return;
    // The saved view's tree never reaches the branch navigator: a branch picked there could not be loaded.
    onBranchDataChange(cacheState === "live" ? data?.tree ?? [] : [], activeLeafId, handleLeafChange);
  }, [data?.tree, cacheState, activeLeafId, handleLeafChange, onBranchDataChange]);

  useEffect(() => {
    // This lifetime cleanup must survive the mount-load latch's early return
    // on StrictMode replay. The observer may attach after that first cleanup.
    hookAliveRef.current = true;
    const pendingHostTools = pendingHostToolControllersRef.current;
    return () => {
      hookAliveRef.current = false;
      for (const controller of pendingHostTools.values()) controller.abort();
      clearTerminalReconcileTimer();
      bashRecoveryIdRef.current += 1;
      eventCoalescerRef.current?.reset();
      catchUp.disconnect();
      cancelEventConnectionRef.current?.();
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = undefined;
      if (rosterRefreshTimerRef.current) {
        clearTimeout(rosterRefreshTimerRef.current);
        rosterRefreshTimerRef.current = null;
      }
      if (subagentVersionFlushFrameRef.current !== null) {
        cancelAnimationFrame(subagentVersionFlushFrameRef.current);
        subagentVersionFlushFrameRef.current = null;
      }
      subagentVersionFlushRef.current = null;
      subagentActivityFlushRef.current = null;
    };
  }, [catchUp, clearTerminalReconcileTimer]);

  // Load model list
  useEffect(() => {
    const controller = new AbortController();
    loadModels(controller.signal).catch((e) => {
      if (e instanceof DOMException && e.name === "AbortError") return;
    });
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey]);

  useEffect(() => {
    if (modelsMissed === 0) return;
    const controller = new AbortController();
    const retry = () => void loadModels(controller.signal);
    const timer = setTimeout(retry, Math.min(2000 * 2 ** (modelsMissed - 1), 30_000));
    window.addEventListener("online", retry);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("online", retry);
    };
  }, [loadModels, modelsMissed]);

  // Compact error auto-dismiss
  useEffect(() => {
    if (!compactError) return;
    const t = setTimeout(() => setCompactError(null), 3000);
    return () => clearTimeout(t);
  }, [compactError]);

  useEffect(() => {
    if (!compactResult) return;
    const t = setTimeout(() => setCompactResult(null), 6000);
    return () => clearTimeout(t);
  }, [compactResult]);

  useEffect(() => {
    if (noticeState.visible.length === 0) return;
    const exiting = noticeState.visible.find((notice) => notice.exiting);
    if (exiting) {
      const t = setTimeout(() => {
        dispatchNotice({ type: "remove", id: exiting.id });
      }, NOTICE_EXIT_ANIMATION_MS);
      return () => clearTimeout(t);
    }
    const oldest = noticeState.visible[0];
    if (!oldest) return;
    const timeout = oldest.type === "error" ? NOTICE_ERROR_VISIBLE_MS : NOTICE_VISIBLE_MS;
    const t = setTimeout(() => {
      dispatchNotice({ type: "mark_oldest_exiting" });
    }, timeout);
    return () => clearTimeout(t);
  }, [noticeState.visible]);

  useEffect(() => {
    setSessionStatsOverride(null);
  }, [messages.length, contextUsage?.tokens, contextUsage?.percent, contextUsage?.contextWindow]);

  const hostStatus = hostFrame && hostFrame.sessionId === sessionIdRef.current ? hostFrame.status : null;

  return {
    // State
    data, loading, error, cacheState, cachedAt, activeLeafId, viewLeafId: confirmedViewRef.current.leafId, messages, entryIds, showPreCompactionHistory, historyViewLoad, streamState,
    agentRunning, modelNames, modelList, recentModels, modelsLoading, modelError, modelThinkingLevels, modelThinkingLevelMaps, newSessionModel, toolPreset, sessionToolPreset, thinkingLevel, fastModeEnabled, fastModeActive, slowModeSupported, slowModeEnabled, slowModeScope, usageLimit, scheduledPrompt, autoRetryEnabled, interruptMode, autoCompactionEnabled, steeringMode, followUpMode,
    // A chat in the making shows its own level; a live session the one the user picked until omp confirms it; an
    // earlier branch keeps its own.
    configuredThinkingLevel: isNew && !sessionIdRef.current ? thinkingLevel
      : catchUp.view().leafId === null ? thinkingWishes.get(sessionIdRef.current ?? "")?.level ?? configuredThinkingLevel : configuredThinkingLevel,
    observedThinkingLevel, thinkingLevelDisabled: branchConfirmPending || catchUp.view().leafId !== null,
    liveModelMeta,
    retryInfo, contextUsage, systemPrompt, forkingEntryId, editingEntryId,
    isCompacting, compactError, compactResult, tokensPerSecond, currentModel, displayModel, isAutoModelSelection: !displayModel, sessionStats, agentPhase,
    slashCommands, slashCommandsLoading, queuedMessages, hostStatus,
    notices: noticeState.visible, dismissNotice, extensionDialog, extensionCustomUi, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput,
    advisorActive: advisorActiveAt > 0, advisorEnabled, handleAdvisorChange,
    subagents, subagentEvents, subagentTranscriptVersions, activeSubagentCount, currentTodoPhase, todoPhases,
    goalControls, activePlan,
    isNew,
    // Refs
    sessionIdRef, scrollContainerRef, historyScrollDistanceRef, follow, liveStateKnown, runAttached,
    // Actions
    handleSend, handleAbort, handleFork, handleEdit, handleModelChange, handleFastModeChange, handleSlowModeChange, handleAutoRetryChange, handleInterruptModeChange, handleAutoCompactionChange, handleSteeringModeChange, handleFollowUpModeChange, handleCycleModel, handleCycleThinkingLevel, handleAbortRetry, handleInterruptAndReply,
    cancelScheduledPrompt, sendScheduledPromptNow,
    retrySession: () => { const sid = sessionIdRef.current; if (sid) void loadSession(sid, true, true); },
    handleCompact, handleHandoff, handleSteer, handleFollowUp, handleAbortCompaction,
    heldMessages, deleteHeldMessage, retryHeldMessage,
    handleBuiltinSlashCommand, togglePreCompactionHistory,
    handleToolPresetChange, handleThinkingLevelChange: changeThinking, loadSlashCommands, removeQueuedMessage, promoteQueuedToSteer, setActiveLeafId, setData, setMessages,
    dispatch, setAgentRunning, setForkingEntryId,
    resolveUploadHost,
    btw, askBtw,
    bashRunning, pendingBash, deferredBash,
    // True while a run this UI does not own looks active from the transcript
    // tail; drives the live-tail rendering and the bounded sync poll.
    externalRunActive,
    liveToolResults,
    // Subscriptions
    handleAgentEventRef,
  };
}
