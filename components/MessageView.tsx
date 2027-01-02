"use client";

import { memo, useState, useId, useRef, useEffect, useLayoutEffect, useMemo, useCallback, useContext, type ComponentProps, type ReactNode, type RefObject } from "react";
import { AlarmClock, CalendarClock, Copy, Check, GitFork, CornerUpLeft, ChevronRight, ChevronDown, Brain, EyeOff, CircleAlert, CircleSlash, Clock, LoaderCircle, FileText, Search, FileEdit, Terminal, CheckSquare, Bot, Code2, Globe, MessagesSquare, Wrench, Volume2, Square, Trash2, Paperclip, RotateCcw, ImageUp, ListOrdered, WifiOff, Lock, Hourglass, TimerOff, TriangleAlert, CircleQuestionMark, RefreshCw } from "lucide-react";
import { MarkdownBody } from "./MarkdownBody";
import { WorkspaceFileContext } from "@/lib/workspace-file-context";
import { AgentLinkContext, agentLinkIds } from "../lib/agent-links";
import { MessageCopyActions } from "./MessageCopyActions";
import { useSpeechContext } from "@/hooks/useSpeechSynthesis";
import { ClickableImage } from "./ImageLightbox";
import { translate, useI18n, type Locale } from "@/lib/i18n";
import { parseCompactionSummary } from "@/lib/compaction-summary";
import { isEmptyThinkingBlock, isReplyBlock } from "@/lib/message-display";
import { isMountNotice, isPassiveToolContext } from "@/lib/chat-transcript-plan";
import { USAGE_RESET_CONTINUATION } from "@/lib/prompt-timeline";
import { isShownImageCall } from "@/lib/shown-images";
import { isRecord } from "@/lib/type-guards";
import { ShownImage } from "./ShownImage";
import { Tooltip, Collapsible, CollapsibleTrigger } from "./ui/primitives";
import { ConfirmDialog } from "./ui/field";
import { useCopyFeedback } from "@/hooks/useCopyFeedback";
import { formatCompactNumber } from "@/lib/format";
import { stripLineSuffix } from "@/lib/file-links";
import { TaskResultPanel } from "./MessageView-task-panel";
import { HubResultPanel } from "./MessageView-hub-panel";
import { imageBlockSrc, MessageImageBlock } from "./MessageImageBlock";
import { OriginMessageView } from "./OriginMessageView";
import { SessionLink } from "./SessionLink";
import { resolveSessionRef } from "@/lib/session-names";
import { splitOriginHeader, type SessionOriginRef } from "@/lib/message-origin";
import { formatWakeupWhen } from "@/lib/work-summary";
import { isMessageOverflowing } from "@/lib/message-overflow";
import { getResultDiff, PairedDiffResult, PairedResult } from "./MessageView-diff-view";
import {
  getToolPreview,
  formatToolCommand,
  formatToolOutput,
  getToolResultMeta,
  getToolCategory,
  getTodoSummary,
  getHubJobs,
  getHubJobsHeader,
  getHubSendSummary,
  getSemanticToolLabel,
  type ToolCategory,
} from "./MessageView-tool-format";
export { TaskResultPanel } from "./MessageView-task-panel";
import {
  TOOL_BODY_DEFER_PREFIX_CHARS,
  type AgentMessage,
  type UserMessage,
  type AssistantMessage,
  type CustomMessage,
  type ToolResultMessage,
  type BashExecutionMessage,
  type AssistantContentBlock,
  type TextContent,
  type ImageContent,
  type ToolCallContent,
  type ThinkingContent,
} from "@/lib/types";
import type { HeldMessage } from "@/hooks/useAgentSession-queue";
import type { OutboxTryReason } from "@/lib/event-stream";

function ToolCategoryIcon({
  category,
  size = 12,
  className,
  style,
}: {
  category: ToolCategory;
  size?: number;
  className?: string;
  style?: React.CSSProperties;
}) {
  switch (category) {
    case "read":
      return <FileText size={size} strokeWidth={1.8} className={className} style={{ color: "var(--status-renamed, #7CA8FF)", ...style }} />;
    case "search":
      return <Search size={size} strokeWidth={1.8} className={className} style={{ color: "var(--accent, #EC5BAB)", ...style }} />;
    case "edit":
      return <FileEdit size={size} strokeWidth={1.8} className={className} style={{ color: "var(--status-modified, #E0B24D)", ...style }} />;
    case "terminal":
      return <Terminal size={size} strokeWidth={1.8} className={className} style={{ color: "var(--status-success, #7DD8A8)", ...style }} />;
    case "todo":
      return <CheckSquare size={size} strokeWidth={1.8} className={className} style={{ color: "var(--accent, #EC5BAB)", ...style }} />;
    case "task":
      return <Bot size={size} strokeWidth={1.8} className={className} style={{ color: "var(--accent-2, #7DD7E8)", ...style }} />;
    case "hub":
      return <MessagesSquare size={size} strokeWidth={1.8} className={className} style={{ color: "var(--accent-2, #7DD7E8)", ...style }} />;
    case "code":
      return <Code2 size={size} strokeWidth={1.8} className={className} style={{ color: "var(--accent, #EC5BAB)", ...style }} />;
    case "web":
      return <Globe size={size} strokeWidth={1.8} className={className} style={{ color: "var(--accent-2, #7DD7E8)", ...style }} />;
    default:
      return <Wrench size={size} strokeWidth={1.8} className={className} style={{ color: "var(--text-muted)", ...style }} />;
  }
}

const MAX_THINKING_CACHE_ENTRIES = 100;
const thinkingContentCache = new Map<string, Promise<string>>();
const MAX_MARKDOWN_CHARS = 100_000;

const MAX_TOOL_BODY_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_TOOL_BODY_CACHE_ENTRIES = 200;
interface ToolResultPayload {
  result: { content: ToolResultMessage["content"]; details?: unknown };
}
interface ToolInputPayload {
  input: Record<string, unknown>;
}
const toolBodyCache = new Map<string, Promise<unknown>>();
const toolBodyCacheBytes = new Map<string, number>();
let toolBodyCacheTotal = 0;

function toolResultCacheKey(sessionId: string, toolCallId: string): string {
  return `result\0${sessionId}\0${toolCallId}`;
}

function toolInputCacheKey(sessionId: string, entryId: string, toolCallId: string): string {
  return `input\0${sessionId}\0${entryId}\0${toolCallId}`;
}

function cacheToolBodyFetch<T>(key: string, url: string, parse: (data: Record<string, unknown>) => T): Promise<T> {
  const cached = toolBodyCache.get(key);
  if (cached) {
    toolBodyCache.delete(key);
    toolBodyCache.set(key, cached);
    return cached as Promise<T>;
  }
  const request = fetch(url).then(async (response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data: unknown = await response.json();
    if (!isRecord(data)) throw new Error(translate("messageView.bodyLoadFailed"));
    return parse(data);
  }).catch((error) => {
    if (toolBodyCache.get(key) === request) toolBodyCache.delete(key);
    throw error;
  });
  toolBodyCache.set(key, request);
  void request.then((payload) => {
    if (toolBodyCache.get(key) !== request) return;
    const json = JSON.stringify(payload);
    const size = typeof TextEncoder !== "undefined" ? new TextEncoder().encode(json).length : json.length * 2;
    if (size > MAX_TOOL_BODY_CACHE_BYTES) {
      toolBodyCache.delete(key);
      toolBodyCacheBytes.delete(key);
      return;
    }
    toolBodyCacheBytes.set(key, size);
    toolBodyCacheTotal += size;
    while ((toolBodyCacheTotal > MAX_TOOL_BODY_CACHE_BYTES || toolBodyCache.size > MAX_TOOL_BODY_CACHE_ENTRIES) && toolBodyCache.size > 1) {
      const oldest = toolBodyCache.keys().next().value;
      if (oldest === undefined || oldest === key) break;
      toolBodyCache.delete(oldest);
      toolBodyCacheTotal -= toolBodyCacheBytes.get(oldest) ?? 0;
      toolBodyCacheBytes.delete(oldest);
    }
  }, () => {});
  return request;
}

function loadToolResult(sessionId: string, toolCallId: string): Promise<ToolResultPayload> {
  return cacheToolBodyFetch(
    toolResultCacheKey(sessionId, toolCallId),
    `/api/sessions/${encodeURIComponent(sessionId)}/tool-results/${encodeURIComponent(toolCallId)}`,
    (data) => {
      const result = data.result;
      if (!isRecord(result) || (!Array.isArray(result.content) && typeof result.content !== "string")) {
        throw new Error(translate("messageView.bodyLoadFailed"));
      }
      return {
        result: {
          content: result.content as ToolResultMessage["content"],
          ...(result.details !== undefined ? { details: result.details } : {}),
        },
      };
    },
  );
}

function loadToolInput(sessionId: string, entryId: string, toolCallId: string): Promise<ToolInputPayload> {
  return cacheToolBodyFetch(
    toolInputCacheKey(sessionId, entryId, toolCallId),
    `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/tool-body?toolCallId=${encodeURIComponent(toolCallId)}`,
    (data) => {
      if (!isRecord(data.input)) throw new Error(translate("messageView.bodyLoadFailed"));
      return { input: data.input };
    },
  );
}

function resultNeedsFullBody(result: ToolResultMessage | undefined): boolean {
  if (!result) return false;
  if (result.deferredDetails === true) return true;
  if (!Array.isArray(result.content)) return false;
  return result.content.some((block) => isRecord(block) && block.type === "text" && block.deferred === true);
}

/** Whether the always-visible command line would render a cut string before the full input loads. */
function commandNeedsFullInput(block: ToolCallContent): boolean {
  if (!block.deferredInput) return false;
  const input = block.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const long = (value: unknown) => typeof value === "string" && value.length >= TOOL_BODY_DEFER_PREFIX_CHARS;
  if (typeof input.command === "string") return long(input.command);
  if (typeof input.path === "string") return long(input.path);
  if (typeof input.file_path === "string") return long(input.file_path);
  if (typeof input.query === "string") return long(input.query);
  return getToolCategory(block.toolName) !== "hub";
}

function mergeFullResult(
  base: ToolResultMessage | undefined,
  body: { content: ToolResultMessage["content"]; details?: unknown },
  toolCallId: string,
  toolName: string,
): ToolResultMessage {
  const merged: ToolResultMessage = {
    ...(base ?? {}),
    role: "toolResult",
    toolCallId,
    toolName,
    content: body.content,
  };
  const baseDetails = isRecord(base?.details) ? base.details : undefined;
  const details = body.details !== undefined
    ? (isRecord(body.details) && baseDetails ? { ...baseDetails, ...body.details } : body.details)
    : baseDetails;
  delete merged.deferredDetails;
  if (details !== undefined) merged.details = details;
  else delete merged.details;
  return merged;
}

function ToolBodyStatus({ loading, onRetry }: { loading: boolean; onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <div
      className={`tool-call-body-status${loading ? "" : " tool-call-body-error"}`}
      role={loading ? "status" : "alert"}
      style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 10px", color: "var(--text-dim)", fontSize: 12 }}
    >
      {loading ? (
        <>
          <LoaderCircle size={12} strokeWidth={1.8} className="activity-row-spinner" aria-hidden="true" />
          <span>{t("messageView.loadingBody")}</span>
        </>
      ) : (
        <>
          <CircleAlert size={12} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>{t("messageView.bodyLoadFailed")}</span>
          <button
            type="button"
            onClick={onRetry}
            style={{ marginLeft: "auto", padding: "2px 6px", border: "none", background: "none", color: "var(--accent)", cursor: "pointer", fontSize: 12, fontFamily: "inherit" }}
          >
            {t("chatWindow.retry")}
          </button>
        </>
      )}
    </div>
  );
}

// Cap the user "sent" bubble's height so an abnormally long message does not
// push the conversation off screen; overflow scrolls inside the bubble.
const USER_BUBBLE_MAX_HEIGHT = 300;
// A text-only user message folds to five lines by default (`.chat-user-bubble-fold`; the
// existing "Show full input" toggle unfolds it). Messages with pictures or a header keep the
// taller cap so their thumbnails and source stay visible while collapsed.
const USER_BUBBLE_FOLDED_LINES = 5;

/** A longer text most likely does not fit the five folded lines on a phone. */
const FOLDED_LINE_CHARS = 40;

/** The lines a text takes at a phone's width: each of its own lines, wrapped. */
function estimatedLines(text: string): number {
  return text.split("\n").reduce((lines, line) => lines + Math.max(1, Math.ceil(line.length / FOLDED_LINE_CHARS)), 0);
}

/** The text position at a point of the screen: what a jump landed on. */
function textRangeAt(x: number, y: number): Range | null {
  if (typeof document.caretRangeFromPoint === "function") return document.caretRangeFromPoint(x, y);
  if (!("caretPositionFromPoint" in document)) return null;
  const position = document.caretPositionFromPoint(x, y);
  if (!position) return null;
  const range = document.createRange();
  range.setStart(position.offsetNode, position.offset);
  return range;
}

function formatMessageSize(chars: number): string {
  return chars >= 1_000_000 ? `${(chars / 1_000_000).toFixed(1)} MB` : `${Math.round(chars / 1_000)} KB`;
}

export const SafeMarkdownBody = memo(function SafeMarkdownBody({ children, className, ...props }: ComponentProps<typeof MarkdownBody>) {
  const { t } = useI18n();
  const [showRaw, setShowRaw] = useState(false);

  if (children.length <= MAX_MARKDOWN_CHARS) {
    return <MarkdownBody className={className} {...props}>{children}</MarkdownBody>;
  }

  if (!showRaw) {
    return (
      <button
        type="button"
        onClick={() => setShowRaw(true)}
        style={{ display: "block", width: "100%", margin: "4px 0", padding: "7px 10px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text-muted)", cursor: "pointer", fontSize: 12, textAlign: "left" }}
      >
        {t("messageView.largeMessageReveal", { size: formatMessageSize(children.length) })}
      </button>
    );
  }

  return (
    <div className={className} style={{ maxHeight: 420, overflow: "auto", fontSize: 12, lineHeight: 1.5 }}>
      <pre style={{ margin: 0, padding: "8px 10px", whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "var(--font-mono)", color: "var(--text-muted)" }}>
        {children}
      </pre>
    </div>
  );
});

function loadThinkingContent(sessionId: string, entryId: string, blockIndex: number): Promise<string> {
  const key = `${sessionId}:${entryId}:${blockIndex}`;
  const cached = thinkingContentCache.get(key);
  if (cached) {
    thinkingContentCache.delete(key);
    thinkingContentCache.set(key, cached);
    return cached;
  }

  const request = fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/thinking?blockIndex=${blockIndex}`,
  ).then(async (response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json() as { thinking?: unknown };
    if (typeof data.thinking !== "string") throw new Error(translate("messageView.invalidThinkingResponse"));
    return data.thinking;
  }).catch((error) => {
    thinkingContentCache.delete(key);
    throw error;
  });

  thinkingContentCache.set(key, request);
  if (thinkingContentCache.size > MAX_THINKING_CACHE_ENTRIES) {
    const oldestKey = thinkingContentCache.keys().next().value;
    if (oldestKey) thinkingContentCache.delete(oldestKey);
  }
  return request;
}

// A tap on a comment's own controls (or on its action bar) does a control's job; it must never also toggle the
// bar. `[tabindex='0']` covers the custom click rows (tool calls, notices) that carry no native role.
const CONTROL_TARGETS = [
  "a[href]", "button", "input", "select", "textarea", "option", "summary", "details", "label", "audio", "video",
  "[contenteditable='true']", "[tabindex='0']", ".message-assistant-footer",
].join(", ");
const CONTROL_ROLES: Record<string, true> = {
  button: true, link: true, checkbox: true, radio: true, switch: true, tab: true, menuitem: true,
  menuitemcheckbox: true, menuitemradio: true, option: true, textbox: true, searchbox: true, combobox: true,
  listbox: true, slider: true, spinbutton: true, treeitem: true,
};

/** True when a tap at `target` belongs to a control inside `message` (or to its action bar): such a tap never
 *  toggles the bar. */
export function isControlTap(target: EventTarget | null, message: Element): boolean {
  if (!(target instanceof Element)) return false;
  for (let el: Element | null = target; el !== null && el !== message; el = el.parentElement) {
    if (el.matches(CONTROL_TARGETS)) return true;
    const role = el.getAttribute("role");
    if (role !== null && CONTROL_ROLES[role] === true) return true;
  }
  return false;
}

/** A non-collapsed text selection anywhere: a tap that clears one is not a request for the bar. */
function hasTextSelection(): boolean {
  const selection = window.getSelection();
  return selection !== null && !selection.isCollapsed && selection.rangeCount > 0;
}

interface Props {
  message: AgentMessage;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  entryId?: string;
  /** Branch point omp's `branch` command accepts for this message (a user entry; see lib/chat-fork.ts). */
  forkEntryId?: string;
  /** Forking puts the branched prompt back into the composer (edit-and-resend). */
  forkEditsPrompt?: boolean;
  /** Forking clones the whole session (the newest reply; see lib/chat-fork.ts). */
  forkClonesSession?: boolean;
  onFork?: (entryId: string, editPrompt: boolean, clone?: boolean) => void;
  forking?: boolean;
  forkDisabled?: boolean;
  onEdit?: (entryId: string, content: string) => Promise<boolean>;
  editing?: boolean;
  editDisabled?: boolean;
  showTimestamp?: boolean;
  prevTimestamp?: number;
  /** An earlier reply of the same turn already named this model. Unset, a message of activity alone shows no label. */
  hideModelLabel?: boolean;
  /** Not its turn's last reply: the action bar waits for hover, keyboard focus or a tap instead of staying on show. */
  revealActions?: boolean;
  /** Part of the run that is on: an assistant message gets no action bar. */
  noActions?: boolean;
  sessionId?: string;
  toolCallsDefaultCollapsed?: boolean;
  /** Open thinking blocks on mount ("Expand thinking blocks by default" in Settings). */
  expandThinkingByDefault?: boolean;
  /** omp `hideThinkingBlock`: omit thinking blocks. */
  hideThinking?: boolean;
  /** Source `content` index of each block when `message` carries a subset of an entry's blocks, so deferred thinking loads the right block. */
  sourceBlockIndices?: number[];
  /** omp-reported output throughput (get_state.tokensPerSecond), live while streaming. */
  liveTokensPerSecond?: number | null;
}

/** Formatters per locale: `toLocaleTimeString` builds a new one on every call, which a long transcript pays per message. */
const timeFormats = new Map<Locale, { time: Intl.DateTimeFormat; day: Intl.DateTimeFormat; dayAndYear: Intl.DateTimeFormat }>();

function formatTime(ts: number | undefined, locale: Locale): string | null {
  if (!ts) return null;
  let formats = timeFormats.get(locale);
  if (!formats) {
    formats = {
      time: new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }),
      day: new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }),
      dayAndYear: new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", year: "numeric" }),
    };
    timeFormats.set(locale, formats);
  }
  const d = new Date(ts);
  // As toLocaleTimeString: a broken timestamp is shown, never thrown.
  if (Number.isNaN(d.getTime())) return "Invalid Date";
  const now = new Date();
  const time = formats.time.format(d);
  if (d.toDateString() === now.toDateString()) return time;
  return `${(d.getFullYear() === now.getFullYear() ? formats.day : formats.dayAndYear).format(d)} ${time}`;
}

export function haveSameRelevantToolResults(
  message: AgentMessage,
  previous: Map<string, ToolResultMessage> | undefined,
  next: Map<string, ToolResultMessage> | undefined,
): boolean {
  if (previous === next) return true;
  if (message.role !== "assistant") return true;
  const content = (message as AssistantMessage).content;
  if (!Array.isArray(content)) return true;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "toolCall") {
      if (previous?.get(block.toolCallId) !== next?.get(block.toolCallId)) {
        return false;
      }
    }
  }
  return true;
}

export function areMessageViewPropsEqual(prev: Props, next: Props): boolean {
  return Object.is(prev.message, next.message)
    && Object.is(prev.isStreaming, next.isStreaming)
    && haveSameRelevantToolResults(prev.message, prev.toolResults, next.toolResults)
    && Object.is(prev.modelNames, next.modelNames)
    && Object.is(prev.cwd, next.cwd)
    && Object.is(prev.onOpenFile, next.onOpenFile)
    && Object.is(prev.entryId, next.entryId)
    && Object.is(prev.forkEntryId, next.forkEntryId)
    && Object.is(prev.forkEditsPrompt, next.forkEditsPrompt)
    && Object.is(prev.forkClonesSession, next.forkClonesSession)
    && Object.is(prev.onFork, next.onFork)
    && Object.is(prev.forking, next.forking)
    && Object.is(prev.forkDisabled, next.forkDisabled)
    && Object.is(prev.onEdit, next.onEdit)
    && Object.is(prev.editing, next.editing)
    && Object.is(prev.editDisabled, next.editDisabled)
    && Object.is(prev.showTimestamp, next.showTimestamp)
    && Object.is(prev.prevTimestamp, next.prevTimestamp)
    && Object.is(prev.hideModelLabel, next.hideModelLabel)
    && Object.is(prev.revealActions, next.revealActions)
    && Object.is(prev.noActions, next.noActions)
    && Object.is(prev.sessionId, next.sessionId)
    && Object.is(prev.toolCallsDefaultCollapsed, next.toolCallsDefaultCollapsed)
    && Object.is(prev.expandThinkingByDefault, next.expandThinkingByDefault)
    && Object.is(prev.hideThinking, next.hideThinking)
    && prev.sourceBlockIndices?.join() === next.sourceBlockIndices?.join()
    && (!prev.isStreaming || Object.is(prev.liveTokensPerSecond, next.liveTokensPerSecond));
}

export const MessageView = memo(function MessageView({ message, isStreaming, toolResults, modelNames, cwd, onOpenFile, entryId, forkEntryId, forkEditsPrompt, forkClonesSession, onFork, forking, forkDisabled, onEdit, editing, editDisabled, showTimestamp, prevTimestamp, hideModelLabel, revealActions, noActions, sessionId, toolCallsDefaultCollapsed = true, expandThinkingByDefault = false, hideThinking = false, sourceBlockIndices, liveTokensPerSecond }: Props) {
  if (message.role === "user") {
    const user = message as UserMessage;
    if (user.origin) return <OriginMessageView message={user} cwd={cwd} onOpenFile={onOpenFile} sessionId={sessionId} entryId={entryId} onFork={onFork} forking={forking} forkDisabled={forkDisabled} onEdit={onEdit} editing={editing} editDisabled={editDisabled} />;
    if (getMessageText(user.content) === USAGE_RESET_CONTINUATION && getMessageImages(user.content).length === 0) return <UsageResetDivider />;
    return <UserMessageView message={user} cwd={cwd} onOpenFile={onOpenFile} sessionId={sessionId} entryId={entryId} onFork={onFork} forking={forking} forkDisabled={forkDisabled} onEdit={onEdit} editing={editing} editDisabled={editDisabled} />;
  }
  if (message.role === "assistant") {
    return <AssistantMessageView message={message as AssistantMessage} isStreaming={isStreaming} toolResults={toolResults} modelNames={modelNames} cwd={cwd} onOpenFile={onOpenFile} showTimestamp={showTimestamp} prevTimestamp={prevTimestamp} hideModelLabel={hideModelLabel} revealActions={revealActions} noActions={noActions} sessionId={sessionId} entryId={entryId} forkEntryId={forkEntryId} forkEditsPrompt={forkEditsPrompt} forkClonesSession={forkClonesSession} onFork={onFork} forking={forking} forkDisabled={forkDisabled} toolCallsDefaultCollapsed={toolCallsDefaultCollapsed} expandThinkingByDefault={expandThinkingByDefault} hideThinking={hideThinking} sourceBlockIndices={sourceBlockIndices} liveTokensPerSecond={liveTokensPerSecond} />;
  }
  if (message.role === "toolResult") {
    // Rendered inline under its toolCall — skip standalone rendering if paired
    return null;
  }
  if (message.role === "custom") {
    const custom = message as CustomMessage;
    if (isMountNotice(custom) || isPassiveToolContext(custom)) {
      return null;
    }
    if (custom.customType === "compaction") {
      return <CompactionMessageView message={custom} sessionId={sessionId} />;
    }
    if (custom.display === false) {
      return <HiddenExtensionView message={custom} cwd={cwd} onOpenFile={onOpenFile} sessionId={sessionId} />;
    }
    return <CustomMessageView message={custom} cwd={cwd} onOpenFile={onOpenFile} sessionId={sessionId} />;
  }
  if (message.role === "bashExecution") {
    return <BashExecutionView message={message as BashExecutionMessage} sessionId={sessionId} entryId={entryId} />;
  }
  return null;
}, areMessageViewPropsEqual);

/**
 * "New session" (fork) action, shared by user and assistant messages.
 *
 * omp's `branch` command accepts a user-message entry only (an assistant entry
 * answers "Invalid entry ID for branching"), so `entryId` is the branch point
 * resolved by `resolveForkTargets` — for an assistant reply, the next user
 * prompt, so the reply stays in the fork's history. The newest reply has no
 * next prompt, so it clones the whole session instead (`clone`, #365).
 */
function ForkSessionButton({ entryId, editPrompt, clone, onFork, forking, forkDisabled }: {
  entryId: string;
  editPrompt: boolean;
  clone?: boolean;
  onFork: (entryId: string, editPrompt: boolean, clone?: boolean) => void;
  forking?: boolean;
  forkDisabled?: boolean;
}) {
  const { t } = useI18n();
  // Rows are keyed by index, so bind the dialog to the entry it was opened for.
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  if (confirmingId !== null && confirmingId !== entryId) setConfirmingId(null);
  const confirming = confirmingId === entryId;
  const blocked = forkDisabled || forking;
  return (
    <>
    <ConfirmDialog
      open={confirming}
      onOpenChange={(open) => { setConfirmingId(open ? entryId : null); }}
      title={t("messageView.forkConfirmTitle")}
      description={t(editPrompt ? "messageView.forkConfirmEditBody" : "messageView.forkConfirmBody")}
      confirmLabel={t("messageView.newSession")}
      cancelLabel={t("chatInput.cancel")}
      onConfirm={() => { setConfirmingId(null); if (!blocked) onFork(entryId, editPrompt, clone); }}
    />
    <Tooltip content={forking ? t("messageView.creatingSession") : t("messageView.newSessionTitle")}>
      <button
        onClick={() => { setConfirmingId(entryId); }}
        disabled={blocked}
        aria-label={forking ? t("messageView.creatingSession") : t("messageView.newSessionTitle")}
        style={{
          display: "flex", alignItems: "center", gap: 4,
          padding: "3px 8px", height: 24, minHeight: 24,
          background: "none", border: "none",
          borderRadius: 5,
          color: forking ? "var(--accent)" : "var(--text-dim)",
          cursor: blocked ? "not-allowed" : "pointer",
          fontSize: 11, fontWeight: 400,
          whiteSpace: "nowrap",
          transition: "color var(--dur-fast) var(--ease-out-warm)",
        }}
        onMouseEnter={(e) => { if (!blocked) e.currentTarget.style.color = "var(--accent)"; }}
        onMouseLeave={(e) => { if (!blocked) e.currentTarget.style.color = "var(--text-dim)"; }}
      >
        <GitFork size={11} strokeWidth={1.8} />
        {forking ? t("messageView.creating") : t("messageView.newSession")}
      </button>
    </Tooltip>
    </>
  );
}
function UsageResetDivider() {
  const { t } = useI18n();
  const line = <span aria-hidden="true" style={{ flex: 1, height: 1, background: "var(--border)" }} />;
  return (
    <div role="note" style={{ display: "flex", alignItems: "center", gap: 10, margin: "10px 0", color: "var(--text-dim)", fontSize: 11.5 }}>
      {line}
      <span style={{ whiteSpace: "nowrap" }}>{t("messageView.usageResetContinued")}</span>
      {line}
    </div>
  );
}

/** The bubble of a user message with its "Show full input" toggle. The saved message and the one still on its way share
 * it: both have to be equally tall, or the chat jumps when one takes the other's place. */
function UserBubble({ bodyRef, content, images, files = 0, fold, held = false, children }: {
  bodyRef: RefObject<HTMLDivElement | null>;
  /** The text shown; a change measures the overflow again. */
  content: string;
  /** How many pictures are inside. */
  images: number;
  /** How many attached files a line below the text counts. */
  files?: number;
  /** Text only: folds to five lines; a bubble with pictures or a header keeps the taller cap. */
  fold: boolean;
  /** Not with omp yet: dimmed, and not part of the transcript's text selection. */
  held?: boolean;
  children: (remeasure: () => void) => ReactNode;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const foldRef = useRef<HTMLDivElement>(null);
  // Expected from the text until it is measured: with the toggle added only then, the chat would be one line short while
  // measuring, the browser would move its scroll position to fit, and nothing would move it back.
  const [hasOverflow, setHasOverflow] = useState(() => fold && content !== "" && estimatedLines(content) + (files > 0 ? 1 : 0) > USER_BUBBLE_FOLDED_LINES);
  // A search jump landed on the folded text: the fold opens, and the text it landed on is centred again (null where
  // the browser cannot say which text that was).
  const jumpedRef = useRef<{ range: Range | null } | null>(null);
  // Passed down so bubble images can re-trigger it on load: image loading grows
  // the bubble's scrollHeight without resizing the capped box, so the
  // ResizeObserver below never fires for late-loading images.
  const updateOverflow = useCallback(() => {
    const element = fold ? foldRef.current : bodyRef.current;
    if (element) setHasOverflow(isMessageOverflowing(element));
  }, [bodyRef, fold]);
  useLayoutEffect(() => {
    const bubble = bodyRef.current;
    const measured = fold ? foldRef.current : bubble;
    if (!bubble || !measured) return;
    const onScroll = () => {
      // A search jump or the browser's find scrolls the folded text to a hidden line (an overflow: hidden box still
      // scrolls programmatically): show the message whole instead of a line the reader cannot reach.
      if (fold && !expanded && measured.scrollTop > 0) {
        const rect = measured.getBoundingClientRect();
        // What was jumped to sits in the middle of the box: the jump centred its line there.
        jumpedRef.current = { range: textRangeAt(rect.left + rect.width / 2, rect.top + rect.height / 2) };
        setExpanded(true);
        return;
      }
      updateOverflow();
    };
    measured.addEventListener("scroll", onScroll, { passive: true });
    // Measured before the first paint: React renders what an observer's report sets only after it, and the toggles of every
    // long message would then come in a frame late and push the chat up.
    updateOverflow();
    // The bubble: a folded box keeps its five lines however the text rewraps, but the bubble's width still changes.
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateOverflow) : null;
    observer?.observe(bubble);
    return () => {
      measured.removeEventListener("scroll", onScroll);
      observer?.disconnect();
    };
  }, [bodyRef, content, images, fold, expanded, updateOverflow]);
  // Opened by a jump: the line it landed on is centred in the chat again, as the search had centred it, instead of
  // sliding down with the lines the fold had hidden above it.
  useLayoutEffect(() => {
    const jump = jumpedRef.current;
    const element = foldRef.current;
    if (!jump || !element) return;
    jumpedRef.current = null;
    element.scrollTop = 0;
    const { range } = jump;
    if (!range) return;
    const scroller = element.closest('[role="log"]');
    const rect = range.getBoundingClientRect();
    const view = scroller?.getBoundingClientRect();
    if (scroller && view) {
      scroller.scrollTo({ top: scroller.scrollTop + rect.top + rect.height / 2 - (view.top + view.height / 2), behavior: "instant" });
    }
  }, [expanded]);
  return (
    <>
      <div
        className="chat-message-card chat-user-bubble"
        ref={bodyRef}
        data-selection-scope={held ? undefined : "message"}
        data-overflow={hasOverflow && !expanded ? "true" : undefined}
        tabIndex={held ? undefined : -1}
        style={{
          maxWidth: "100%",
          minWidth: 0,
          background: "var(--user-bg)",
          border: "none",
          borderLeft: "3px solid var(--accent)",
          borderRadius: "var(--radius-card)",
          boxShadow: "none",
          padding: "8px 12px",
          fontSize: "var(--chat-user-font-size)",
          lineHeight: "var(--chat-line-height)",
          color: held ? "var(--text-muted)" : "var(--text)",
          opacity: held ? 0.7 : undefined,
          wordBreak: "break-word",
          // Folded text clamps inside (class chat-user-bubble-fold); only pictures or a header use the cap and its scroll.
          maxHeight: expanded || fold ? "none" : USER_BUBBLE_MAX_HEIGHT,
          overflowY: fold ? "visible" : "auto",
        }}
      >
        <div ref={foldRef} className={fold && !expanded ? "chat-user-bubble-fold" : undefined}>{children(updateOverflow)}</div>
      </div>
      {/* Expanding removes the cap, so the bubble stops overflowing; keep the toggle to collapse it again.
          Collapsing restores the cap: assume overflow until the next measurement so the focused toggle stays mounted. */}
      {(hasOverflow || expanded) && (
        <button
          type="button"
          className="message-overflow-toggle ui-focus-ring"
          aria-expanded={expanded}
          aria-label={expanded ? t("messageView.collapseInput") : t("messageView.showFullInput")}
          onClick={() => {
            if (expanded) setHasOverflow(true);
            setExpanded(!expanded);
          }}
        >
          <span>{expanded ? t("messageView.collapseInput") : t("messageView.showFullInput")}</span>
          <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" style={{ transform: expanded ? "rotate(180deg)" : "none" }} />
        </button>
      )}
    </>
  );
}

function UserMessageView({ message, cwd, onOpenFile, sessionId, entryId, onFork, forking, forkDisabled, onEdit, editing, editDisabled }: {
  message: UserMessage;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  sessionId?: string;
  entryId?: string;
  onFork?: (entryId: string, editPrompt: boolean, clone?: boolean) => void;
  forking?: boolean;
  forkDisabled?: boolean;
  onEdit?: (entryId: string, content: string) => Promise<boolean>;
  editing?: boolean;
  editDisabled?: boolean;
}) {
  const { t, locale } = useI18n();
  const bodyRef = useRef<HTMLDivElement>(null);
  // Rows are keyed by index, so bind the dialog to the entry it was opened for.
  const [confirmingEditId, setConfirmingEditId] = useState<string | null>(null);

  const content =
    typeof message.content === "string"
      ? message.content
      : message.content
          .filter((b): b is TextContent => b.type === "text")
          .map((b) => b.text)
          .join("\n");

  const imageBlocks: ImageContent[] =
    typeof message.content === "string"
      ? []
      : message.content.filter((b): b is ImageContent => b.type === "image");

  const time = formatTime(message.timestamp, locale);
  const canFork = !!entryId && !!onFork;
  const canEdit = !!entryId && !!onEdit && !message.branchSummary;
  if (confirmingEditId !== null && (!canEdit || confirmingEditId !== entryId)) setConfirmingEditId(null);
  const confirmingEdit = canEdit && confirmingEditId === entryId;
  const editBlocked = editing || editDisabled || forking || forkDisabled;

  return (
    <div
      style={{ marginBottom: 18, display: "flex", flexDirection: "column", alignItems: "flex-end", paddingRight: 6 }}
    >
      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", maxWidth: "85%", minWidth: 0 }}>
        <UserBubble bodyRef={bodyRef} content={content} images={imageBlocks.length} fold={imageBlocks.length === 0}>
          {(remeasure) => <>
            {imageBlocks.length > 0 && (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: content ? 8 : 0 }}>
                {imageBlocks.map((img, i) => (
                  <MessageImageBlock
                    key={i}
                    img={img}
                    onLoad={remeasure}
                    border="1px solid color-mix(in srgb, var(--accent) 18%, transparent)"
                  />
                ))}
              </div>
            )}
            {content && <div data-message-text data-entry-id={entryId}><SafeMarkdownBody className="markdown-user-message" cwd={cwd} onOpenFile={onOpenFile} sourceSessionId={sessionId}>{content}</SafeMarkdownBody></div>}
          </>}
        </UserBubble>

        {/* Bottom row: action buttons + timestamp — inside the bubble's column,
            spanning its width, so the timestamp aligns with its right edge. */}
          <div className="message-user-footer" style={{
            display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end",
            gap: 6, marginTop: 3, width: "100%",
          }}>
          <MessageCopyActions texts={[content]} bodyRef={bodyRef} />
          {(canEdit || canFork) && (
            <div
              style={{
                display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 3,
              }}
            >
              {canEdit && <>
              <ConfirmDialog
                open={confirmingEdit}
                onOpenChange={(open) => { setConfirmingEditId(open ? entryId! : null); }}
                title={t("messageView.editConfirmTitle")}
                description={t("messageView.editConfirmBody")}
                confirmLabel={t("messageView.editFromHere")}
                cancelLabel={t("chatInput.cancel")}
                onConfirm={() => { setConfirmingEditId(null); if (!editBlocked) void onEdit!(entryId!, content); }}
              />
              <Tooltip content={t("messageView.editFromHereTitle")}>
                <button
                  onClick={() => { setConfirmingEditId(entryId!); }}
                  disabled={editBlocked}
                  aria-busy={editing || undefined}
                  aria-label={t("messageView.editFromHereTitle")}
                  style={{
                    display: "flex", alignItems: "center", gap: 4,
                    padding: "3px 8px", height: 24, minHeight: 24,
                    background: "none", border: "none",
                    borderRadius: 5,
                    color: "var(--text-dim)",
                    cursor: editBlocked ? "not-allowed" : "pointer",
                    opacity: editBlocked ? 0.4 : 1,
                    fontSize: 11, fontWeight: 400,
                    whiteSpace: "nowrap",
                    transition: "color var(--dur-fast) var(--ease-out-warm)",
                  }}
                  onMouseEnter={(e) => { if (!editBlocked) e.currentTarget.style.color = "var(--accent)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; }}
                >
                  <CornerUpLeft size={11} strokeWidth={1.8} />
                  {t("messageView.editFromHere")}
                </button>
              </Tooltip>
              </>}
              {canFork && <ForkSessionButton entryId={entryId!} editPrompt onFork={onFork!} forking={forking} forkDisabled={forkDisabled || editing || editDisabled} />}
            </div>
          )}
          {time && <span style={{ fontSize: 10, color: "var(--text-dim)" }}>{time}</span>}
          </div>
      </div>
    </div>
  );
}

const heldActionStyle = {
  display: "flex", alignItems: "center", gap: 4, padding: "3px 8px", height: 24, minHeight: 24,
  background: "none", border: "none", borderRadius: 5, color: "var(--text-dim)", cursor: "pointer",
  fontSize: 12, whiteSpace: "nowrap", flexShrink: 0,
} as const;

/** A stage shows how long it has lasted from this long on. */
const HELD_STAGE_CLOCK_MS = 5000;

type HeldTone = "muted" | "warning" | "error";
type HeldTranslate = (key: string, vars?: Record<string, string | number>) => string;
type HeldTranslatePlural = (key: string, count: number, vars?: Record<string, string | number>) => string;

interface HeldStatusLine {
  text: string;
  /** What a screen reader hears: the same, without the changing countdown or elapsed time. */
  announced: string;
  tone: HeldTone;
  icon: typeof Clock;
  spin: boolean;
  /** When this phase began (epoch ms), for the elapsed time after 5 s; null while a countdown is shown instead. */
  since: number | null;
  /** When the next try goes (epoch ms), while it waits to try again. */
  retryAt: number | null;
  /** Try now wakes the worker to try at once: while it waits to try again, or has no connection at all. */
  retry: boolean;
}

const HELD_REASON_ICONS: Record<OutboxTryReason, typeof Clock> = {
  offline: WifiOff, signedOut: Lock, busy: Hourglass, timeout: TimerOff, unconfirmed: CircleQuestionMark, storage: TriangleAlert,
};

/** The decoded size of the pictures the message carries (base64 text), for showing how much is on its way. */
function heldImageBytes(images: HeldMessage["images"]): number {
  let bytes = 0;
  for (const { data } of images ?? []) {
    bytes += Math.floor(data.length * 3 / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
  }
  return bytes;
}

function heldSize(bytes: number): string {
  return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1_000))} KB`;
}

/** How long a stage has lasted, once it has lasted a while. */
function heldElapsed(ms: number, t: HeldTranslate): string | null {
  if (ms < HELD_STAGE_CLOCK_MS) return null;
  const seconds = Math.floor(ms / 1000);
  return seconds < 60
    ? t("heldMessage.elapsedSeconds", { seconds })
    : t("heldMessage.elapsedMinutes", { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
}

/** What a held message is doing right now, from the server's state or the worker's stage of this browser's entry. */
function heldStatus(held: HeldMessage, now: number, t: HeldTranslate, tn: HeldTranslatePlural, hostLabel?: string): HeldStatusLine {
  const stage = held.local ? held.stage : undefined;
  const muted: HeldTone = "muted";
  if (held.state === "failed") {
    const text = held.mayHaveBeenSent ? t("heldMessage.mayHaveBeenSent") : held.error ? t("heldMessage.notSentReason", { reason: held.error }) : t("heldMessage.notSent");
    const reason = stage?.reason ? t(`heldMessage.reason.${stage.reason}`) : "";
    const earlier = stage && stage.tries > 0 && reason ? tn("heldMessage.earlierTry", stage.tries, { reason }) : null;
    const line = earlier ? `${text} · ${earlier}` : text;
    return { text: line, announced: line, tone: "error", icon: CircleAlert, spin: false, since: null, retryAt: null, retry: false };
  }
  if (held.state === "waiting_host") {
    const text = t("heldMessage.waitingForHost", { host: hostLabel || t("heldMessage.theHost") });
    return { text, announced: text, tone: muted, icon: Clock, spin: false, since: null, retryAt: null, retry: false };
  }
  if (held.state === "held") {
    // Stored by the server, not yet taken by omp: a steer behind an open ask and a busy session wait here too.
    const text = t("heldMessage.serverHasIt");
    return { text, announced: text, tone: muted, icon: Clock, spin: false, since: null, retryAt: null, retry: false };
  }
  if (held.state === "delivering") {
    const text = t("heldMessage.waitingAgent");
    return { text, announced: text, tone: muted, icon: Clock, spin: false, since: null, retryAt: null, retry: false };
  }
  // Sending: the first leg in this browser.
  if (stage?.phase === "waiting" && stage.retryAt !== undefined) {
    const reason = t(`heldMessage.reason.${stage.reason ?? "offline"}`);
    const seconds = Math.max(1, Math.ceil((stage.retryAt - now) / 1000));
    return {
      text: t("heldMessage.tryingAgain", { reason, seconds, n: stage.tries + 1 }),
      announced: t("heldMessage.tryingAgainAnnounce", { reason }),
      tone: "warning", icon: HELD_REASON_ICONS[stage.reason ?? "offline"], spin: false, since: null, retryAt: stage.retryAt, retry: true,
    };
  }
  if (stage?.phase === "queued") {
    const text = t("heldMessage.queued");
    return { text, announced: text, tone: muted, icon: ListOrdered, spin: false, since: stage.since, retryAt: null, retry: false };
  }
  if (stage?.phase === "connecting") {
    const text = stage.tries > 0 ? t("heldMessage.connectingTry", { n: stage.tries + 1 }) : t("heldMessage.connecting");
    return {
      text, announced: text, tone: stage.tries > 0 ? "warning" : muted,
      icon: stage.tries > 0 && stage.reason ? HELD_REASON_ICONS[stage.reason] : LoaderCircle, spin: stage.tries === 0,
      since: stage.since, retryAt: null, retry: true,
    };
  }
  // Sending, or an old worker that tells no stage: "Sending…" as before, with picture sizes when the message has them.
  const since = stage?.since ?? held.createdAt;
  const images = held.images?.length ?? 0;
  if (images === 0) {
    const text = t("heldMessage.sending");
    return { text, announced: text, tone: muted, icon: LoaderCircle, spin: true, since, retryAt: null, retry: false };
  }
  const total = heldImageBytes(held.images);
  const size = heldSize(total);
  const uploading = tn("heldMessage.uploading", images, { size });
  const done = stage?.acked !== undefined && stage.bytes ? (stage.acked >= stage.bytes ? size : heldSize(total * stage.acked / stage.bytes)) : null;
  // The screen reader hears the count and the size; how much is done changes with every ack and stays out of it.
  return {
    text: done === null ? uploading : tn("heldMessage.uploadingProgress", images, { done, size }),
    announced: uploading, tone: muted, icon: ImageUp, spin: false, since, retryAt: null, retry: false,
  };
}

/** A held message's live status: its stage line, its clock after 5 s, and Try now or Retry where they apply. Shared by
 * the held bubble and the composer's queued strip. `announce`: the bubble owns the live region; a second showing must
 * not announce the same change again. */
export function HeldStatus({ held, hostLabel, onRetry, onRetryNow, announce = true }: {
  held: HeldMessage;
  hostLabel?: string;
  onRetry?: (id: string) => void;
  /** Try now: wakes the worker's retry at once, with no connection or while it waits to try again. */
  onRetryNow?: () => void;
  announce?: boolean;
}) {
  const { t, tn } = useI18n();
  const [confirmingRetry, setConfirmingRetry] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const status = heldStatus(held, now, t, tn, hostLabel);
  // The server's states carry no start time: this view notes when it was first told of the phase. An entry waiting for
  // its next try shows the countdown instead; a failed one is final.
  const phaseKey = `${held.state}:${held.local ? held.stage?.phase ?? "" : ""}`;
  const [phaseStart, setPhaseStart] = useState<{ key: string; since: number } | null>(null);
  useEffect(() => {
    if (phaseStart?.key !== phaseKey) setPhaseStart({ key: phaseKey, since: Date.now() });
  }, [phaseKey, phaseStart]);
  const since = status.retryAt !== null || held.state === "failed"
    ? null
    : status.since ?? (phaseStart?.key === phaseKey ? phaseStart.since : null);
  // A countdown ticks every second; otherwise the clock starts only once the stage has lasted 5 s. Never in `announced`:
  // the screen reader hears the stage, not each second. A hidden tab keeps no timer: the clock resumes when shown.
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState === "visible");
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  useEffect(() => {
    if (!visible) return;
    const first = status.retryAt !== null ? 0 : since === null ? null : Math.max(0, HELD_STAGE_CLOCK_MS - (Date.now() - since));
    if (first === null) return;
    let interval: ReturnType<typeof setInterval> | undefined;
    const start = setTimeout(() => {
      setNow(Date.now());
      interval = setInterval(() => setNow(Date.now()), 1000);
    }, first);
    return () => {
      clearTimeout(start);
      clearInterval(interval);
    };
  }, [status.retryAt, since, visible]);
  const elapsed = since === null ? null : heldElapsed(now - since, t);
  const statusColor = status.tone === "error" ? "var(--status-error)" : status.tone === "warning" ? "var(--status-warning)" : "var(--text-muted)";
  const StatusIcon = status.icon;
  const failed = held.state === "failed";
  return (
    <>
      {announce && <span role="status" className="sr-only">{status.announced}</span>}
      <span aria-hidden={announce ? true : undefined} style={{ display: "inline-flex", alignItems: "center", gap: 4, color: statusColor, minWidth: 0 }}>
        <StatusIcon size={12} strokeWidth={1.8} className={status.spin ? "activity-row-spinner" : undefined} style={{ flexShrink: 0 }} />
        <span className="held-message-status" title={status.text}>{status.text}{elapsed ? ` · ${elapsed}` : ""}</span>
      </span>
      {status.retry && onRetryNow && (
        <button type="button" className="ui-focus-ring" style={{ ...heldActionStyle, color: "var(--accent)" }} onClick={onRetryNow}>
          <RefreshCw size={11} strokeWidth={1.8} aria-hidden />
          {t("heldMessage.tryNow")}
        </button>
      )}
      {failed && onRetry && <>
        <button
          type="button"
          className="ui-focus-ring"
          style={heldActionStyle}
          onClick={() => held.mayHaveBeenSent ? setConfirmingRetry(true) : onRetry(held.id)}
          aria-label={t("heldMessage.retryTitle")}
        >
          <RotateCcw size={11} strokeWidth={1.8} aria-hidden />
          {t("heldMessage.retry")}
        </button>
        <ConfirmDialog
          open={confirmingRetry}
          onOpenChange={setConfirmingRetry}
          title={t("heldMessage.retryTitle")}
          description={t("heldMessage.retryConfirmMayHaveBeenSent")}
          confirmLabel={t("heldMessage.retry")}
          cancelLabel={t("chatInput.cancel")}
          onConfirm={() => { setConfirmingRetry(false); onRetry(held.id); }}
        />
      </>}
    </>
  );
}

/** A message omp-web holds until omp has it (docs/specs/2026-11-04-message-outbox-design.md O1): dimmed, after the
 * live turn, naming the leg it waits on. Delete only while nothing of it can have reached omp; Retry a failed one. */
export function HeldMessageView({ held, hostLabel, onDelete, onRetry, onRetryNow }: {
  held: HeldMessage;
  hostLabel?: string;
  onDelete?: (id: string) => void;
  onRetry?: (id: string) => void;
  /** Try now: wakes the worker's retry at once, with no connection or while it waits to try again. */
  onRetryNow?: () => void;
}) {
  const { t, locale } = useI18n();
  const wakeupOrigin = held.origin?.kind === "wakeup" ? held.origin : null;
  const jobOrigin = held.origin?.kind === "job" ? held.origin : null;
  const originBody = wakeupOrigin || jobOrigin ? splitOriginHeader(held.message)?.body ?? held.message : held.message;
  const bodyRef = useRef<HTMLDivElement>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const failed = held.state === "failed";
  const canDelete = !!onDelete && (failed || held.state === "waiting_host" || held.state === "held");
  const mode = held.mode === "steer" ? t("heldMessage.modeSteer") : t("heldMessage.modeFollowUp");
  const time = formatTime(held.createdAt, locale);
  return (
    <div data-held-message={held.state} data-held-id={held.id} style={{ marginBottom: 18, display: "flex", flexDirection: "column", alignItems: "flex-end", paddingRight: 6 }}>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", maxWidth: "85%", minWidth: 0 }}>
        <UserBubble bodyRef={bodyRef} content={held.message} images={held.images?.length ?? 0} files={held.uploads?.length} fold={!held.images?.length && !held.origin} held>
          {(remeasure) => <>
          {wakeupOrigin ? (
            <div style={{ marginBottom: 6, color: "var(--text-dim)", fontSize: 11 }}>
              <AlarmClock size={11} strokeWidth={1.8} aria-hidden style={{ display: "inline", verticalAlign: "-1.5px", marginRight: 4 }} />
              <strong>{t("originMessage.wakeup")}</strong>
              {wakeupOrigin.wakeup ? <> · {t("originMessage.wakeupSetAt", { time: formatWakeupWhen(Date.parse(wakeupOrigin.wakeup.setAt), Date.parse(wakeupOrigin.sentAt), locale, "") })}</> : null}
            </div>
          ) : jobOrigin ? (
            <div style={{ marginBottom: 6, color: "var(--text-dim)", fontSize: 11 }}>
              <CalendarClock size={11} strokeWidth={1.8} aria-hidden style={{ display: "inline", verticalAlign: "-1.5px", marginRight: 4 }} />
              <strong>{t("originMessage.job")}</strong>
              {jobOrigin.job ? <> · {jobOrigin.job.name}{jobOrigin.job.late ? ` · ${t("originMessage.jobLate")}` : ""}{jobOrigin.job.manual ? ` · ${t("originMessage.jobManual")}` : ""}</> : null}
            </div>
          ) : held.origin?.kind === "session" && held.origin.session ? (
            <div style={{ marginBottom: 6, color: "var(--text-dim)", fontSize: 11 }}>
              From <SessionLink session={held.origin.session} />
            </div>
          ) : held.origin?.kind === "github" && held.origin.github ? (
            <div style={{ marginBottom: 6, color: "var(--text-dim)", fontSize: 11 }}>
              From <a href={held.origin.github.url} target="_blank" rel="noopener noreferrer" style={{ color: "var(--accent)" }}>{held.origin.github.repo}#{held.origin.github.number}</a>
            </div>
          ) : null}
          {held.images?.length ? (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: held.message ? 8 : 0 }}>
              {held.images.map((image, i) => (
                <MessageImageBlock key={i} img={image} onLoad={remeasure} border="1px solid color-mix(in srgb, var(--accent) 18%, transparent)" />
              ))}
            </div>
          ) : null}
          {held.message && (wakeupOrigin || jobOrigin
            ? <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{originBody}</div>
            : <SafeMarkdownBody className="markdown-user-message">{held.message}</SafeMarkdownBody>)}
          {held.uploads?.length ? (
            <div style={{ display: "flex", alignItems: "center", gap: 4, marginTop: 4, fontSize: 11 }}>
              <Paperclip size={11} strokeWidth={1.8} aria-hidden />
              {t("heldMessage.files", { count: held.uploads.length })}
            </div>
          ) : null}
          </>}
        </UserBubble>
        {/* One line, as tall as the saved message's buttons, whatever the state says: only a failed message may wrap, its reason has to be readable. */}
        <div className={`message-user-footer held-message-footer${failed ? " is-failed" : ""}`}>
          {held.mode !== "prompt" && <span style={{ flexShrink: 0, padding: "1px 6px", border: "1px solid var(--border)", borderRadius: 999, color: "var(--text-dim)" }}>{mode}</span>}
          <HeldStatus held={held} hostLabel={hostLabel} onRetry={onRetry} onRetryNow={onRetryNow} />
          {canDelete && <>
            <button type="button" className="ui-focus-ring" style={heldActionStyle} onClick={() => setConfirmingDelete(true)} aria-label={t("heldMessage.deleteTitle")}>
              <Trash2 size={11} strokeWidth={1.8} aria-hidden />
              {t("heldMessage.delete")}
            </button>
            <ConfirmDialog
              open={confirmingDelete}
              onOpenChange={setConfirmingDelete}
              title={t("heldMessage.deleteTitle")}
              description={t(failed && held.mayHaveBeenSent ? "heldMessage.deleteConfirmMayHaveBeenSent" : "heldMessage.deleteConfirmBody")}
              confirmLabel={t("heldMessage.delete")}
              cancelLabel={t("chatInput.cancel")}
              onConfirm={() => { setConfirmingDelete(false); onDelete!(held.id); }}
            />
          </>}
          {time && <span style={{ flexShrink: 0, fontSize: 10, color: "var(--text-dim)" }}>{time}</span>}
        </div>
      </div>
    </div>
  );
}
export function isInterruptedMessage(errorMessage?: string | null, stopReason?: string): boolean {
  if (stopReason === "aborted") return true;
  if (!errorMessage) return false;
  const lower = errorMessage.toLowerCase().trim();
  return (
    lower === "interrupted by user" ||
    lower === "interrupted" ||
    lower === "generation stopped by user" ||
    lower.startsWith("interrupted by user") ||
    lower.startsWith("interrupted:") ||
    lower === "aborted" ||
    lower === "request aborted"
  );
}

function AssistantMessageView({
  message,
  isStreaming,
  toolResults,
  modelNames,
  cwd,
  onOpenFile,
  showTimestamp,
  prevTimestamp,
  hideModelLabel,
  revealActions = false,
  noActions = false,
  sessionId,
  entryId,
  forkEntryId,
  forkEditsPrompt = false,
  forkClonesSession = false,
  onFork,
  forking,
  forkDisabled,
  toolCallsDefaultCollapsed,
  expandThinkingByDefault,
  hideThinking,
  sourceBlockIndices,
  liveTokensPerSecond,
}: {
  message: AssistantMessage;
  isStreaming?: boolean;
  toolResults?: Map<string, ToolResultMessage>;
  modelNames?: Record<string, string>;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  showTimestamp?: boolean;
  prevTimestamp?: number;
  hideModelLabel?: boolean;
  /** Not its turn's last reply: the action bar waits for hover, keyboard focus or a tap instead of staying on show. */
  revealActions?: boolean;
  noActions?: boolean;
  sessionId?: string;
  entryId?: string;
  /** User entry omp's `branch` command accepts for this reply (see lib/chat-fork.ts). */
  forkEntryId?: string;
  forkEditsPrompt?: boolean;
  forkClonesSession?: boolean;
  onFork?: (entryId: string, editPrompt: boolean, clone?: boolean) => void;
  forking?: boolean;
  forkDisabled?: boolean;
  toolCallsDefaultCollapsed: boolean;
  expandThinkingByDefault: boolean;
  hideThinking: boolean;
  sourceBlockIndices?: number[];
  liveTokensPerSecond?: number | null;
}) {
  const { t, locale } = useI18n();
  const { isSupported: ttsSupported, isSpeaking: ttsSpeaking, speakingId: ttsSpeakingId, toggle: ttsToggle } = useSpeechContext();
  const speakableText = useMemo(() => {
    return (message.content ?? [])
      .filter((b): b is TextContent => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n\n");
  }, [message.content]);
  const messageSpeechId = entryId ?? (message.timestamp ? String(message.timestamp) : "msg");
  const isThisSpeaking = ttsSpeaking && ttsSpeakingId === messageSpeechId;
  const time = showTimestamp ? formatTime(message.timestamp, locale) : null;
  const bodyRef = useRef<HTMLDivElement>(null);
  // A tap opens the waiting action bar where there is no hover to (touch). Only a tap on the comment's own text
  // does: controls (links, buttons, form fields, disclosure rows) do their own job, a press on the bar leaves it,
  // and a tap that dismisses or ends a text selection is not a request for it.
  const [actionsOpen, setActionsOpen] = useState(false);
  // What the selection looked like when the press began: clearing it is that tap's first effect, before `click`.
  const selectionBeforePressRef = useRef(false);
  const texts = (message.content ?? []).filter((block): block is TextContent => block.type === "text").map((block) => block.text);
  const canFork = !!forkEntryId && !!onFork;
  const blockItems = (message.content ?? [])
    .map((block, index) => ({ block, originalIndex: sourceBlockIndices?.[index] ?? index }))
    .filter(({ block }) => !(hideThinking && block.type === "thinking") && !isEmptyThinkingBlock(block, { isStreaming }));
  const blocks = blockItems.map(({ block }) => block);
  // Activity rows stay compact; a row that also carries reply text keeps its model label.
  const hideHeader = blocks.some((block) => block.type === "thinking" || block.type === "toolCall") && !blocks.some(isReplyBlock);
  const errorMessage = message.errorMessage?.trim() || null;
  const isInterrupted = isInterruptedMessage(errorMessage, message.stopReason);
  const blockItemsRef = useRef(blockItems);
  blockItemsRef.current = blockItems;


  // Streaming-based timing for thinking blocks
  const blockStartTimesRef = useRef<Map<number, number>>(new Map());
  const [streamingDurations, setStreamingDurations] = useState<Map<number, number>>(new Map());

  // Thinking duration derived from file timestamps: time from prev message end to this message end
  // This is the total generation time (thinking + any text before first tool call)
  const thinkingDurationFromFile = useMemo<number | undefined>(() => {
    if (!message.timestamp || !prevTimestamp) return undefined;
    const secs = Math.round((message.timestamp - prevTimestamp) / 1000);
    return secs > 0 ? secs : undefined;
  }, [message.timestamp, prevTimestamp]);

  // Tool call durations derived from session file timestamps (accurate for completed messages)
  // assistant message timestamp = when generation ended = when tools started running
  // toolResult timestamp = when tool execution finished
  const toolCallDurations = useMemo<Map<string, number>>(() => {
    const map = new Map<string, number>();
    if (!toolResults || !message.timestamp || !Array.isArray(message.content)) return map;
    for (const block of message.content) {
      if (block.type === "toolCall") {
        const tc = block as ToolCallContent;
        const result = toolResults.get(tc.toolCallId);
        if (result?.timestamp && message.timestamp) {
          const secs = Math.round((result.timestamp - message.timestamp) / 1000);
          if (secs > 0) map.set(tc.toolCallId, secs);
        }
      }
    }
    return map;
  }, [toolResults, message.content, message.timestamp]);
  useEffect(() => {
    if (!isStreaming) {
      // Finalise any un-finished thinking block durations on stream end
      const now = new Date().getTime();
      setStreamingDurations((prev: Map<number, number>) => {
        const next = new Map(prev);
        for (const [idx, start] of blockStartTimesRef.current) {
          if (!next.has(idx)) next.set(idx, Math.round((now - start) / 1000));
        }
        return next;
      });
      return;
    }
    const tick = () => {
      const items = blockItemsRef.current;
      const now = Date.now();

      // Record start time for each block the first time we see it
      items.forEach(({ originalIndex }) => {
        if (!blockStartTimesRef.current.has(originalIndex)) blockStartTimesRef.current.set(originalIndex, now);
      });

      // When a non-last block has a successor already started, finalise its duration
      setStreamingDurations((prev: Map<number, number>) => {
        let changed = false;
        const next = new Map(prev);
        for (let i = 0; i < items.length - 1; i++) {
          const originalIndex = items[i].originalIndex;
          const nextOriginalIndex = items[i + 1].originalIndex;
          if (!next.has(originalIndex) && blockStartTimesRef.current.has(originalIndex)) {
            const start = blockStartTimesRef.current.get(originalIndex)!;
            const nextStart = blockStartTimesRef.current.get(nextOriginalIndex) ?? now;
            next.set(originalIndex, Math.round((nextStart - start) / 1000));
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };
    const id = setInterval(tick, 300);
    tick();
    return () => clearInterval(id);
  }, [isStreaming]);

  if (blocks.length === 0 && !isStreaming && !errorMessage) return null;

  return (
    <div
      className="chat-message"
      data-live={isStreaming ? "true" : undefined}
      data-actions={revealActions ? (actionsOpen ? "open" : "demand") : undefined}
      onPointerDown={revealActions ? () => { selectionBeforePressRef.current = hasTextSelection(); } : undefined}
      onClick={revealActions ? (event) => {
        if (!window.matchMedia("(hover: none), (pointer: coarse)").matches) return;
        if (isControlTap(event.target, event.currentTarget)) return;
        const selectedBefore = selectionBeforePressRef.current;
        selectionBeforePressRef.current = false;
        if (selectedBefore || hasTextSelection()) return;
        setActionsOpen((open) => !open);
      } : undefined}
      style={{ marginBottom: 6 }}
    >
      {/* Model label */}
      <div
        className="message-model-label"
        style={{
          fontSize: 11,
          // Fixed, so the streaming token badge does not grow the line.
          lineHeight: "18px",
          color: "var(--text-dim)",
          marginBottom: 4,
          display: (hideModelLabel ?? hideHeader) ? "none" : "flex",
          alignItems: "center",
          gap: 6,
        }}
      >
        {message.provider && (
          <span>{modelNames?.[`${message.provider}:${message.model}`] ?? modelNames?.[message.model] ?? message.model}</span>
        )}
        {isStreaming && (() => {
          let chars = 0;
          for (const b of blocks) {
            if (b.type === "text") chars += (b as TextContent).text?.length ?? 0;
            else if (b.type === "thinking") chars += (b as ThinkingContent).thinking?.length ?? 0;
          }
          const est = Math.round(chars / 4);
          return (
            <>

              {est > 0 && (
                <span style={{ display: "flex", alignItems: "center", gap: 4, color: "var(--text)" }} title={t("messageView.estimatedTokens")}>
                  <span style={{ display: "flex", alignItems: "center", gap: 2, fontSize: 11, fontWeight: 400 }}>
                    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="5" y1="1.5" x2="5" y2="8.5" /><polyline points="2 6 5 8.5 8 6" />
                    </svg>
                    {est}
                  </span>
                  {liveTokensPerSecond != null && (() => {
                    // Speed tiers use the semantic status tokens as TEXT color
                    // (theme-adaptive, AA-verified) over a subtle tint — the
                    // old hardcoded palette failed AA for white-on-fill.
                    const tier = liveTokensPerSecond >= 50 ? "success" : liveTokensPerSecond >= 30 ? "renamed" : liveTokensPerSecond >= 15 ? "warning" : "error";
                    const tone = `var(--status-${tier})`;
                    return (
                      <span style={{ marginLeft: 6, padding: "1px 6px", lineHeight: "16px", borderRadius: 4, background: `color-mix(in srgb, ${tone} 14%, var(--bg-panel))`, color: tone, fontSize: 11, fontWeight: 400 }}>
                        {t("messageView.tokensPerSecond", { tps: liveTokensPerSecond.toFixed(1) })}
                      </span>
                    );
                  })()}
                </span>
              )}
            </>
          );
        })()}
      </div>

      <div ref={bodyRef} data-selection-scope="message" tabIndex={-1} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
        {blockItems.map(({ block, originalIndex }) => (
          <BlockView
            key={originalIndex}
            block={block}
            toolResults={toolResults}
            isStreaming={isStreaming}
            streamingDuration={streamingDurations.get(originalIndex) ?? (block.type === "thinking" ? thinkingDurationFromFile : undefined)}
            toolCallDurations={toolCallDurations}
            cwd={cwd}
            onOpenFile={onOpenFile}
            sessionId={sessionId}
            entryId={entryId}
            blockIndex={originalIndex}
            toolCallsDefaultCollapsed={toolCallsDefaultCollapsed}
            expandThinkingByDefault={expandThinkingByDefault}
          />
        ))}
        {errorMessage && (
          isInterrupted ? (
            <div
              role="status"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                padding: "6px 9px",
                border: "1px solid color-mix(in srgb, var(--text-muted) 25%, var(--border))",
                borderRadius: "var(--radius-control)",
                background: "color-mix(in srgb, var(--text-muted) 6%, var(--bg-panel))",
                color: "var(--text-muted)",
                fontSize: 12,
                lineHeight: 1.45,
              }}
            >
              <CircleSlash size={14} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0 }} />
              <span>{t("messageView.interruptedByUser")}</span>
            </div>
          ) : (
            <div
              role="alert"
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 6,
                padding: "7px 9px",
                border: "1px solid color-mix(in srgb, var(--status-error) 35%, var(--border))",
                borderRadius: "var(--radius-control)",
                background: "color-mix(in srgb, var(--status-error) 7%, var(--bg-panel))",
                color: "var(--status-error)",
                fontSize: 12,
                lineHeight: 1.45,
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
              }}
            >
              <CircleAlert size={14} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{t(errorMessage)}</span>
            </div>
          )
        )}
      </div>

      {!isStreaming && !noActions && (texts.some((text) => text.trim()) || time || canFork || (ttsSupported && speakableText.trim().length > 0)) && (
        <div className="message-assistant-footer">
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 3 }}>
            <MessageCopyActions texts={texts} bodyRef={bodyRef} />
            {ttsSupported && speakableText.trim().length > 0 && (
              <Tooltip content={isThisSpeaking ? t("messageView.stopSpeech") : t("messageView.readAloud")}>
                <button
                  type="button"
                  className="message-copy-action"
                  onClick={() => ttsToggle(messageSpeechId, speakableText)}
                  aria-label={isThisSpeaking ? t("messageView.stopSpeech") : t("messageView.readAloud")}
                  style={isThisSpeaking ? { color: "var(--accent)", background: "var(--bg-hover)" } : undefined}
                >
                  {isThisSpeaking ? <Square size={13} aria-hidden="true" /> : <Volume2 size={13} aria-hidden="true" />}
                  <span>{isThisSpeaking ? t("messageView.stopSpeech") : t("messageView.read")}</span>
                </button>
              </Tooltip>
            )}
            {canFork && <ForkSessionButton entryId={forkEntryId!} editPrompt={forkEditsPrompt} clone={forkClonesSession} onFork={onFork!} forking={forking} forkDisabled={forkDisabled} />}
          </div>
          {time && <span style={{ fontSize: 10, color: "var(--text-dim)", marginLeft: "auto" }}>{time}</span>}
        </div>
      )}
    </div>
  );
}

function BlockView({ block, toolResults, isStreaming, streamingDuration, toolCallDurations, cwd, onOpenFile, sessionId, entryId, blockIndex, toolCallsDefaultCollapsed, expandThinkingByDefault }: { block: AssistantContentBlock; toolResults?: Map<string, ToolResultMessage>; isStreaming?: boolean; streamingDuration?: number; toolCallDurations?: Map<string, number>; cwd?: string; onOpenFile?: (filePath: string) => void; sessionId?: string; entryId?: string; blockIndex: number; toolCallsDefaultCollapsed: boolean; expandThinkingByDefault: boolean }) {
  if (block.type === "text") {
    return <TextBlock block={block as TextContent} isStreaming={isStreaming} cwd={cwd} onOpenFile={onOpenFile} sessionId={sessionId} entryId={entryId} />;
  }
  if (block.type === "thinking") {
    return <ThinkingBlock block={block as ThinkingContent} duration={streamingDuration} sessionId={sessionId} entryId={entryId} blockIndex={blockIndex} expandByDefault={expandThinkingByDefault} />;
  }
  if (block.type === "toolCall") {
    const tc = block as ToolCallContent;
    const result = toolResults?.get(tc.toolCallId);
    if (isShownImageCall(block)) return <ShownImage block={tc} result={result} />;
    const duration = toolCallDurations?.get(tc.toolCallId);
    return <ToolCallBlock block={tc} result={result} duration={duration} isStreaming={isStreaming} defaultCollapsed={toolCallsDefaultCollapsed} cwd={cwd} onOpenFile={onOpenFile} sessionId={sessionId} entryId={entryId} />;
  }
  return null;
}

// Every message_update frame delivers freshly parsed block objects, so the
// block memos below compare content (text/thinking strings, tool call ids)
// instead of object identity: finished blocks of the streaming message then
// skip their ReactMarkdown re-parse and only the actively growing block
// re-renders per frame.
const TextBlock = memo(function TextBlock({ block, isStreaming, cwd, onOpenFile, sessionId, entryId }: { block: TextContent; isStreaming?: boolean; cwd?: string; onOpenFile?: (filePath: string) => void; sessionId?: string; entryId?: string }) {
  // data-entry-id: search hits are located per message (useChatSearchHighlights).
  return <div data-message-text data-entry-id={entryId}><SafeMarkdownBody autoCharts isStreaming={isStreaming} cwd={cwd} onOpenFile={onOpenFile} sourceSessionId={sessionId}>{block.text}</SafeMarkdownBody></div>;
}, (prev, next) => (
  prev.block.text === next.block.text
  && prev.isStreaming === next.isStreaming
  && prev.cwd === next.cwd
  && prev.onOpenFile === next.onOpenFile
  && prev.sessionId === next.sessionId
  && prev.entryId === next.entryId
));

const ThinkingBlock = memo(function ThinkingBlock({ block, duration, sessionId, entryId, blockIndex, expandByDefault }: {
  block: ThinkingContent;
  duration?: number;
  sessionId?: string;
  entryId?: string;
  blockIndex: number;
  expandByDefault: boolean;
}) {
  const { t } = useI18n();
  // The preference only seeds the state: expanding/collapsing by hand keeps
  // working per block. It deliberately applies to a streaming block too — the
  // reasoning the user follows closely is exactly the one being written, a
  // "completed only" rule would have to flip the state mid-stream (fighting a
  // manual collapse), and remounts (reload, session switch) start from the
  // preference again either way, so streaming and completed blocks stay
  // consistent.
  const [expanded, setExpanded] = useState(expandByDefault);
  const [content, setContent] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadingRef = useRef(false);

  const loadDeferredContent = useCallback(() => {
    if (!block.deferred || content !== null || loadingRef.current) return;
    if (!sessionId || !entryId) {
      setError(t("messageView.thinkingUnavailable"));
      return;
    }

    loadingRef.current = true;
    setLoading(true);
    setError(null);
    void loadThinkingContent(sessionId, entryId, blockIndex)
      .then((text) => setContent(text))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => {
        loadingRef.current = false;
        setLoading(false);
      });
  }, [block.deferred, blockIndex, content, entryId, sessionId, t]);

  const handleOpenChange = (nextOpen: boolean) => {
    setExpanded(nextOpen);
    if (nextOpen) loadDeferredContent();
  };

  // A deferred block auto-expanded by the preference must fetch its text
  // without a click; expanding by hand runs the same loader.
  useEffect(() => {
    if (expanded) loadDeferredContent();
  }, [expanded, loadDeferredContent]);

  return (
    <div className="activity-row" data-activity-operation="true">
      <Collapsible open={expanded} onOpenChange={handleOpenChange}>
        <CollapsibleTrigger className="activity-row-trigger">
          <span className="activity-row-indicator" aria-hidden>
            <Brain size={12} strokeWidth={1.8} />
          </span>
          <span className="activity-row-tool">{t("messageView.thinking")}</span>
          <span className="activity-row-preview" />
          {duration !== undefined && (
            <span className="activity-row-duration">{t("messageView.durationSeconds", { seconds: duration })}</span>
          )}
          <ChevronDown
            size={12}
            strokeWidth={1.8}
            aria-hidden
            style={{
              flexShrink: 0,
              transform: expanded ? "none" : "rotate(-90deg)",
              transition: "transform var(--dur-fast) var(--ease-out-warm)",
            }}
          />
        </CollapsibleTrigger>
        {expanded && (
          <div className="thinking-details">
            <div
              className={`thinking-output${error ? " thinking-output-error" : ""}`}
            >
              {loading ? t("messageView.loadingThinking") : error ?? (block.deferred ? content : block.thinking)}
            </div>
          </div>
        )}
      </Collapsible>
    </div>
  );
}, (prev, next) => (
  prev.block.thinking === next.block.thinking
  && prev.block.deferred === next.block.deferred
  && prev.duration === next.duration
  && prev.sessionId === next.sessionId
  && prev.entryId === next.entryId
  && prev.blockIndex === next.blockIndex
  && prev.expandByDefault === next.expandByDefault
));


// message_update frames re-parse toolCall blocks each frame, so input objects
// are never reference-equal; shallow-compare the small input objects instead.
function inputsShallowEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => (a as Record<string, unknown>)[k] === (b as Record<string, unknown>)[k]);
}

/** The page a `read` of an http(s) URL fetched, without read selectors such as `:raw` or `:10-20`. */
function readTargetWebUrl(target: string): string | null {
  try {
    const url = new URL(target);
    url.pathname = url.pathname.replace(/(?::(?:raw|-?\d[\d,+-]*))+$/, "");
    return url.href;
  } catch {
    return null;
  }
}

const ToolCallBlock = memo(function ToolCallBlock({
  block,
  result,
  duration,
  isStreaming,
  defaultCollapsed = true,
  cwd,
  sessionId,
  entryId,
  onOpenFile,
}: {
  block: ToolCallContent;
  result?: ToolResultMessage;
  duration?: number;
  isStreaming?: boolean;
  defaultCollapsed?: boolean;
  cwd?: string;
  onOpenFile?: (filePath: string) => void;
  sessionId?: string;
  entryId?: string;
}) {
  const { t } = useI18n();
  const openAgentLink = useContext(AgentLinkContext);
  // `partial` results are omp's live snapshots for a tool that is still
  // executing (see lib/types.ts); the committed toolResult replaces them.
  const isRunning = result?.partial === true;
  // A running tool opens its row when the interface keeps tool calls expanded
  // ("Keep tool calls collapsed" off) so its output is watchable live.
  const [expanded, setExpanded] = useState(Boolean(isStreaming || isRunning) && !defaultCollapsed);
  const [inputExpanded, setInputExpanded] = useState(false);
  const inputId = useId();
  // The row can also mount while the tool is idle and start running later (the
  // assistant message commits before `tool_execution_start`). It is never
  // auto-collapsed: the output stays where the user was reading it.
  const wasRunningRef = useRef(false);
  useEffect(() => {
    if (isRunning && !wasRunningRef.current && !defaultCollapsed) setExpanded(true);
    wasRunningRef.current = isRunning;
  }, [isRunning, defaultCollapsed]);

  // A deferred body loads on demand; a live result/input is already full and
  // stays on screen when its saved deferred copy replaces it.
  const resultDeferred = resultNeedsFullBody(result);
  const [resultBody, setResultBody] = useState<{ key: string; result: ToolResultPayload["result"] } | null>(null);
  const [inputBody, setInputBody] = useState<{ key: string; input: Record<string, unknown> } | null>(null);
  const [resultError, setResultError] = useState<{ key: string; message: string } | null>(null);
  const [inputError, setInputError] = useState<{ key: string; message: string } | null>(null);
  const lastFullResultRef = useRef<{ toolCallId: string; result: ToolResultMessage } | null>(null);
  const lastFullInputRef = useRef<{ toolCallId: string; input: Record<string, unknown> } | null>(null);
  if (result && !resultDeferred) {
    lastFullResultRef.current = { toolCallId: block.toolCallId, result };
  }
  if (!block.deferredInput && isRecord(block.input) && (!isStreaming || !!result)) {
    lastFullInputRef.current = { toolCallId: block.toolCallId, input: block.input };
  }
  const resultKey = sessionId ? toolResultCacheKey(sessionId, block.toolCallId) : "";
  const inputKey = sessionId && entryId ? toolInputCacheKey(sessionId, entryId, block.toolCallId) : "";
  const cachedResult = resultBody && resultKey && resultBody.key === resultKey ? resultBody.result : null;
  const cachedInput = inputBody && inputKey && inputBody.key === inputKey ? inputBody.input : null;
  const liveResult = result && !resultDeferred
    ? result
    : lastFullResultRef.current?.toolCallId === block.toolCallId ? lastFullResultRef.current.result : null;
  const liveFullResult = liveResult && liveResult.partial !== true ? liveResult : null;
  const liveFallbackResult = liveResult;
  const liveFullInput = !block.deferredInput
    ? block.input
    : lastFullInputRef.current?.toolCallId === block.toolCallId ? lastFullInputRef.current.input : null;
  let viewResult = result;
  let fullResultLoaded = !resultDeferred;
  let showingLiveFallback = false;
  if (result && resultDeferred) {
    if (cachedResult) {
      viewResult = mergeFullResult(result, cachedResult, block.toolCallId, block.toolName);
      fullResultLoaded = true;
    } else if (liveFullResult) {
      viewResult = mergeFullResult(result, {
        content: liveFullResult.content,
        ...(liveFullResult.details !== undefined ? { details: liveFullResult.details } : {}),
      }, block.toolCallId, block.toolName);
      fullResultLoaded = true;
    } else if (liveFallbackResult) {
      viewResult = mergeFullResult(result, {
        content: liveFallbackResult.content,
        ...(liveFallbackResult.details !== undefined ? { details: liveFallbackResult.details } : {}),
      }, block.toolCallId, block.toolName);
      showingLiveFallback = true;
    }
  }
  const viewInput = block.deferredInput ? (cachedInput ?? liveFullInput ?? block.input) : block.input;
  const viewBlock: ToolCallContent = viewInput === block.input ? block : { ...block, input: viewInput };
  const needsResult = expanded && !!result && resultDeferred && !fullResultLoaded;
  const commandNeedsInput = expanded && !!block.deferredInput && commandNeedsFullInput(block)
    && cachedInput === null && liveFullInput === null;
  const inputPanelNeedsInput = expanded && inputExpanded && !!block.deferredInput
    && cachedInput === null && liveFullInput === null;
  const currentResultError = resultError && resultError.key === resultKey ? resultError.message : null;
  const resultFailed = currentResultError !== null;
  const currentInputError = inputError && inputError.key === inputKey ? inputError.message : null;
  const inputFailed = currentInputError !== null;
  const retryResult = () => setResultError(null);
  const retryInput = () => setInputError(null);
  useEffect(() => {
    if (!needsResult || resultFailed) return;
    if (!sessionId || !resultKey) {
      setResultError({ key: resultKey, message: translate("messageView.bodyLoadFailed") });
      return;
    }
    let cancelled = false;
    void loadToolResult(sessionId, block.toolCallId).then((payload) => {
      if (!cancelled) setResultBody({ key: resultKey, result: payload.result });
    }, () => {
      if (!cancelled) setResultError({ key: resultKey, message: translate("messageView.bodyLoadFailed") });
    });
    return () => { cancelled = true; };
  }, [needsResult, resultFailed, sessionId, resultKey, block.toolCallId]);
  const needsInput = commandNeedsInput || inputPanelNeedsInput;
  useEffect(() => {
    if (!needsInput || inputFailed) return;
    if (!sessionId || !entryId || !inputKey) {
      setInputError({ key: inputKey, message: translate("messageView.bodyLoadFailed") });
      return;
    }
    let cancelled = false;
    void loadToolInput(sessionId, entryId, block.toolCallId).then((payload) => {
      if (!cancelled) setInputBody({ key: inputKey, input: payload.input });
    }, () => {
      if (!cancelled) setInputError({ key: inputKey, message: translate("messageView.bodyLoadFailed") });
    });
    return () => { cancelled = true; };
  }, [needsInput, inputFailed, sessionId, entryId, inputKey, block.toolCallId]);
  const inputPanelPending = expanded && inputExpanded && !!block.deferredInput
    && cachedInput === null && liveFullInput === null;
  // A loading result shows its spinner alone; a failed result or a live fallback stays visible beside the Retry row.
  const renderResultBody = !!viewResult && (!needsResult || resultFailed || showingLiveFallback);

  const resultText = viewResult
    ? (typeof viewResult.content === "string"
        ? viewResult.content
        : (Array.isArray(viewResult.content) ? viewResult.content : [])
            .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
            .map((b) => b.text)
            .join("\n"))
    : null;
  const agentToolResult = (block.toolName === "send_to_session" || block.toolName === "new_session") && resultText
    ? (() => {
        try {
          const parsed: unknown = JSON.parse(resultText);
          return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
        } catch {
          return null;
        }
      })()
    : null;
  const resultSession = agentToolResult?.targetSession ?? agentToolResult?.session;
  const resultTarget: SessionOriginRef | null = resultSession && typeof resultSession === "object"
    && typeof (resultSession as Record<string, unknown>).id === "string"
    && typeof (resultSession as Record<string, unknown>).hostId === "string"
    && typeof (resultSession as Record<string, unknown>).hostLabel === "string"
    ? resultSession as SessionOriginRef : null;
  const targetId = block.toolName === "send_to_session" && typeof viewBlock.input.sessionId === "string"
    ? viewBlock.input.sessionId : null;
  const [resolvedTarget, setResolvedTarget] = useState<SessionOriginRef | null>(null);
  useEffect(() => {
    if (!targetId || resultTarget || result) return;
    let current = true;
    void resolveSessionRef(targetId).then((session) => { if (current) setResolvedTarget(session); }, () => {});
    return () => { current = false; };
  }, [targetId, resultTarget, result]);
  const agentTarget = resultTarget ?? resolvedTarget;
  const agentState = block.toolName === "send_to_session" || block.toolName === "new_session"
    ? !viewResult ? "Sending"
      : viewResult.isError === true ? "Failed"
      : agentToolResult?.declined === true ? "Declined"
      : agentToolResult?.waited === true ? "Response received" : "Accepted"
    : null;
  const agentTool = agentState
    ? `${agentState}${agentTarget ? ` · ${block.toolName === "send_to_session" ? "To" : "Started"} ${agentTarget.name?.trim() || "Untitled session"}` : ""}`
    : null;
  const agentPreview = agentTool
    ? typeof viewBlock.input.message === "string" ? viewBlock.input.message
      : typeof viewBlock.input.prompt === "string" ? viewBlock.input.prompt : ""
    : null;
  const passiveWrapper = viewResult?.passiveContext ? parseLeadingWrapper(viewResult.passiveContext) : null;
  const passiveContextText = viewResult?.passiveContext ? contextLine(viewResult.passiveContext, passiveWrapper, t) : null;
  const resultImages = viewResult && Array.isArray(viewResult.content)
    ? viewResult.content.filter((b): b is ImageContent => b.type === "image")
    : [];
  const resultIsEmpty = resultText === null ? false : (resultText.trim() === "(no output)" || resultText.trim() === "");
  const isError = viewResult?.isError ?? false;
  const resultDiff = expanded && viewResult && !isError && !needsResult ? getResultDiff(viewResult) : null;
  const resultMeta = getToolResultMeta(viewResult);
  const command = formatToolCommand(viewBlock);
  const category = getToolCategory(block.toolName);
  const semantic = getSemanticToolLabel(viewBlock);
  const todoSummary = category === "todo" ? getTodoSummary(viewBlock.input) : null;
  const preview = getToolPreview(viewBlock);
  // Outgoing steering (`hub` op send) and the job roster (`hub` op jobs) get
  // the TUI's row titles: `IRC → X injected` and `waiting on N jobs`.
  const hubSend = category === "hub" ? getHubSendSummary(viewBlock.input) : null;
  const hubJobs = category === "hub" ? getHubJobs(viewResult?.details) : null;
  const hubReceiptOutcome = (() => {
    const receipts = (viewResult?.details as { receipts?: Array<{ outcome?: unknown }> } | undefined)?.receipts;
    if (!Array.isArray(receipts) || receipts.length === 0) return null;
    const outcomes = receipts.map((receipt) => (typeof receipt?.outcome === "string" ? receipt.outcome : null));
    if (outcomes.some((outcome) => outcome === null || outcome !== outcomes[0])) return null;
    return outcomes[0];
  })();
  const hubTool = hubSend
    ? `IRC → ${hubSend.to.join(", ")}${hubReceiptOutcome ? ` ${hubReceiptOutcome}` : ""}`
    : hubJobs
      ? getHubJobsHeader(hubJobs)
      : null;
  const hubPreview = hubSend
    ? (hubSend.snippet || hubSend.to.join(", "))
    : hubJobs
      ? hubJobs.map((job) => job.label).join(" · ")
      : null;
  const rowPreview = agentPreview ?? hubPreview ?? preview;

  const rawFilePath = semantic.isFile && isRecord(viewBlock.input) && "path" in viewBlock.input
    ? String(viewBlock.input.path).trim()
    : null;
  const agentIds = agentLinkIds(rawFilePath ?? undefined);
  // `history://`, `proc://`, `local://`, ... are resolved by omp, not files the viewer can open.
  const hasUrlScheme = rawFilePath !== null && /^[a-z][a-z0-9+.-]*:\/\//i.test(rawFilePath);
  const webUrl = hasUrlScheme && /^https?:\/\//i.test(rawFilePath) ? readTargetWebUrl(rawFilePath) : null;
  // Strip only a trailing :<line>, :<line>:<col> or :<start>-<end> suffix —
  // and only for read rows. A read path can carry a line range
  // (`file.rs:290-300`); a write/edit path is the literal file the tool
  // wrote, so a colon filename such as `/tmp/report:2024-01` must reach
  // onOpenFile unchanged. Splitting on the first ":" broke every Windows
  // absolute path (C:\... -> "C") and POSIX filenames containing a colon; a
  // drive-letter colon is never a line suffix. A range suffix used to reach
  // this point verbatim and open a "Not found" file tab named
  // `file.rs:290-300` (#584).
  const cleanFilePath = rawFilePath && !hasUrlScheme
    ? (semantic.action === "Read" ? stripLineSuffix(rawFilePath) : rawFilePath)
    : null;

  return (
    <div className="activity-row" data-activity-operation="true">
      <Collapsible open={expanded} onOpenChange={setExpanded}>
        <CollapsibleTrigger className="activity-row-trigger">
          <span className={`activity-row-indicator${isError ? " activity-row-indicator-error" : ""}`} aria-hidden>
            {isError ? (
              <CircleAlert size={12} strokeWidth={1.8} />
            ) : result && !isRunning ? (
              <Check size={12} strokeWidth={2} />
            ) : isRunning || isStreaming ? (
              <LoaderCircle size={12} strokeWidth={1.8} className="activity-row-spinner" />
            ) : (
              <CircleSlash size={12} strokeWidth={1.8} style={{ opacity: 0.5 }} />
            )}
          </span>
          <span className="activity-tool-icon" aria-hidden>
            <ToolCategoryIcon category={category} size={12} />
          </span>
          <span className={`activity-row-tool${isError ? " activity-row-tool-error" : ""}`}>{agentTool ?? hubTool ?? block.toolName}</span>
          <span className="activity-row-preview">
            {agentIds.length > 0 && openAgentLink ? (
              <span
                role="link"
                tabIndex={0}
                className="activity-file-link"
                onClick={(e) => {
                  e.stopPropagation();
                  openAgentLink(agentIds);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.stopPropagation();
                    openAgentLink(agentIds);
                  }
                }}
                title={rowPreview}
              >
                {rowPreview}
              </span>
            ) : cleanFilePath && onOpenFile ? (
              <span
                role="button"
                tabIndex={0}
                className="activity-file-link"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenFile(cleanFilePath);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.stopPropagation();
                    onOpenFile(cleanFilePath);
                  }
                }}
                title={rowPreview}
              >
                {rowPreview}
              </span>
            ) : webUrl ? (
              <span
                role="link"
                tabIndex={0}
                className="activity-file-link"
                onClick={(e) => {
                  e.stopPropagation();
                  window.open(webUrl, "_blank", "noopener,noreferrer");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.stopPropagation();
                    window.open(webUrl, "_blank", "noopener,noreferrer");
                  }
                }}
                title={webUrl}
              >
                {rowPreview}
              </span>
            ) : (
              rowPreview
            )}
          </span>
          {duration !== undefined && (
            <span className="activity-row-duration">{t("messageView.durationSeconds", { seconds: duration })}</span>
          )}
          <ChevronDown
            size={12}
            strokeWidth={1.8}
            aria-hidden
            style={{
              flexShrink: 0,
              transform: expanded ? "none" : "rotate(-90deg)",
              transition: "transform var(--dur-fast) var(--ease-out-warm)",
            }}
          />
        </CollapsibleTrigger>
        {agentTarget && (
          <div style={{ padding: "2px 10px 4px 36px", color: "var(--text-dim)", fontSize: 11 }}>
            {block.toolName === "send_to_session" ? "Target " : "Session "}<SessionLink session={agentTarget} />
          </div>
        )}
        {resultMeta && <div className="activity-row-secondary">{resultMeta}</div>}
        {passiveContextText && !expanded && (
          <div className="activity-row-secondary" title={passiveContextText}>
            <span aria-hidden>↳ </span>{passiveContextText}
          </div>
        )}
        {expanded && (
          <div className={`tool-call-details${isError ? " tool-call-details-error" : ""}`}>
            <div className="tool-call-command">
              <span className="tool-call-command-prompt" aria-hidden>$</span>
              <code>{command}</code>
              <button
                type="button"
                className="tool-call-input-toggle"
                aria-expanded={inputExpanded}
                aria-controls={inputId}
                onClick={() => setInputExpanded((value) => !value)}
              >
                {t(inputExpanded ? "messageView.collapseInput" : "messageView.showFullInput")}
              </button>
            </div>
            {commandNeedsInput && <ToolBodyStatus loading={!inputFailed} onRetry={retryInput} />}
            <div id={inputId} hidden={!inputExpanded} className="tool-call-input">
              {inputExpanded && (
                <>
                  {inputPanelPending && !commandNeedsInput && (
                    <ToolBodyStatus loading={!inputFailed} onRetry={retryInput} />
                  )}
                  {viewBlock.input && typeof viewBlock.input === "object" && !Array.isArray(viewBlock.input) && Object.keys(viewBlock.input).length > 0 ? (
                    <dl>
                      {Object.entries(viewBlock.input).map(([key, value]) => (
                        <div key={key}>
                          <dt>{key === "i" ? "intent" : key}</dt>
                          <dd><pre>{typeof value === "string" ? value : safeJson(value)}</pre></dd>
                        </div>
                      ))}
                    </dl>
                  ) : <pre>{safeJson(viewBlock.input)}</pre>}
                </>
              )}
            </div>
            {todoSummary && (
              <div className="tool-call-todo-badge">
                <span className={`todo-op-tag todo-op-${todoSummary.op}`}>
                  {todoSummary.action}
                </span>
                <span className="todo-task-name">{todoSummary.task ?? todoSummary.label}</span>
              </div>
            )}
            <TaskResultPanel details={viewResult?.details} />
            <HubResultPanel input={viewBlock.input} result={viewResult} cwd={cwd} onOpenFile={onOpenFile} sourceSessionId={sessionId} />
            {isRunning && (resultText ?? "").trim() === "" ? (
              // No output yet: say so instead of the "(no output)" marker that
              // would claim the tool finished with nothing.
              <div data-tool-running="true" style={{ color: "var(--text-dim)", fontSize: 12 }}>
                {t("chatWindow.runningTool")}
              </div>
            ) : renderResultBody ? (
              resultDiff ? (
                <PairedDiffResult diff={resultDiff} />
              ) : (
                <>
                  {resultImages.length > 0 && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {resultImages.map((img, i) => (
                        <ClickableImage
                          key={i}
                          src={img.url ? `${img.url}?thumb=1` : imageBlockSrc(img)}
                          fullSrc={img.url}
                          alt=""
                          style={{ maxWidth: 240, maxHeight: 240, borderRadius: 6, objectFit: "contain", display: "block", border: "1px solid color-mix(in srgb, var(--accent) 18%, transparent)" }}
                        />
                      ))}
                    </div>
                  )}
                  {!(hubJobs || (hubSend && !isError)) && !(resultIsEmpty && resultImages.length > 0) && (
                    <PairedResult text={formatToolOutput(resultText ?? "", block.toolName)} isEmpty={resultIsEmpty} isError={isError} />
                  )}
                </>
              )
            ) : null}
            {needsResult && <ToolBodyStatus loading={!resultFailed} onRetry={retryResult} />}
            {passiveContextText && (
              <div className="tool-call-context">
                {passiveWrapper ? (
                  // Nested like a developer message: the wrapper as a header, its body below.
                  <div className="tool-call-context-card">
                    <div className="tool-call-context-title"><span aria-hidden>↳ </span>{wrapperTitle(passiveWrapper)}</div>
                    {passiveWrapper.body && <div className="tool-call-context-body">{passiveWrapper.body}</div>}
                  </div>
                ) : (
                  <><span aria-hidden>↳ </span>{passiveContextText}</>
                )}
              </div>
            )}
          </div>
        )}
      </Collapsible>
    </div>
  );
}, (prev, next) => (
  prev.block.toolCallId === next.block.toolCallId
  && prev.block.toolName === next.block.toolName
  && inputsShallowEqual(prev.block.input, next.block.input)
  && prev.result === next.result
  && prev.duration === next.duration
  && prev.defaultCollapsed === next.defaultCollapsed
  && prev.onOpenFile === next.onOpenFile
  && prev.cwd === next.cwd
  && prev.sessionId === next.sessionId
  && prev.entryId === next.entryId
  && prev.block.deferredInput === next.block.deferredInput
));

/** A compaction entry: one row (title, method, token change, time) until it is tapped. The summary's Markdown is
 * built only once opened, and nothing remembers an open one: it starts closed every time it renders. */
function CompactionMessageView({ message, sessionId }: { message: CustomMessage; sessionId?: string }) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const summary = getMessageText(message.content);
  const parsedSummary = useMemo(() => parseCompactionSummary(summary), [summary]);
  const time = formatTime(message.timestamp, locale);
  // omp ≥17.4 compaction entries carry the maintenance method and the real
  // post-compaction token count; older sessions only have tokensBefore.
  const details = (message.details ?? null) as { tokensBefore?: unknown; tokensAfter?: unknown; method?: unknown } | null;
  const tokensBefore = typeof details?.tokensBefore === "number" ? details.tokensBefore : null;
  const tokensAfter = typeof details?.tokensAfter === "number" ? details.tokensAfter : null;
  const method = typeof details?.method === "string" && details.method ? details.method : null;
  const hasMeta = method !== null || (tokensBefore !== null && tokensAfter !== null);

  return (
    <div className="compaction-card">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="compaction-row" aria-controls={open ? bodyId : undefined}>
          <ChevronDown size={12} strokeWidth={1.8} aria-hidden className="compaction-row-chevron" />
          <span className="compaction-row-title">{t("messageView.conversationCompacted")}</span>
          {time && <span className="compaction-row-time">{time}</span>}
          {hasMeta && (
            <span className="compaction-row-meta">
              {method && <span className="compaction-row-method">{method}</span>}
              {tokensBefore !== null && tokensAfter !== null && (
                <span>
                  {t("messageView.compactionTokenDelta", {
                    before: formatCompactNumber(tokensBefore, locale),
                    after: formatCompactNumber(tokensAfter, locale),
                  })}
                </span>
              )}
            </span>
          )}
        </CollapsibleTrigger>
        {open && (
          <div id={bodyId} className="compaction-body" data-selection-scope="message" tabIndex={-1}>
            <div className="compaction-description">{t("messageView.compactionDescription")}</div>
            {parsedSummary.body
              ? <MarkdownBody className="markdown-compaction-message" sourceSessionId={sessionId}>{parsedSummary.body}</MarkdownBody>
              : <span className="compaction-no-summary">{t("messageView.noSummary")}</span>}
            <CompactionFileMetadata readFiles={parsedSummary.readFiles} modifiedFiles={parsedSummary.modifiedFiles} />
          </div>
        )}
      </Collapsible>
    </div>
  );
}
function CompactionFileMetadata({ readFiles, modifiedFiles }: { readFiles: string[]; modifiedFiles: string[] }) {
  const { t } = useI18n();
  const total = readFiles.length + modifiedFiles.length;
  if (total === 0) return null;

  const parts = [];
  if (readFiles.length > 0) parts.push(t("messageView.filesReadCount", { count: readFiles.length }));
  if (modifiedFiles.length > 0) parts.push(t("messageView.filesModifiedCount", { count: modifiedFiles.length }));

  return (
    <details className="compaction-file-details">
      <summary>{t("messageView.fileContext", { parts: parts.join(", ") })}</summary>
      {modifiedFiles.length > 0 && <CompactionFileList title={t("messageView.modifiedFiles")} files={modifiedFiles} />}
      {readFiles.length > 0 && <CompactionFileList title={t("messageView.readFiles")} files={readFiles} />}
    </details>
  );
}

function CompactionFileList({ title, files }: { title: string; files: string[] }) {
  return (
    <div className="compaction-file-section">
      <div className="compaction-file-title">{title}</div>
      <ul className="compaction-file-list">
        {files.map((file) => (
          <li key={file}>{file}</li>
        ))}
      </ul>
    </div>
  );
}

function stripHiddenWrappers(text: string): string {
  let t = text.trim();
  t = t.replace(/^<!--[\s\S]*?-->\s*/, "").trim();
  // No `\s*` around the lazy body: that pair backtracks super-quadratically on
  // whitespace runs. Trim the capture instead.
  const outer = t.match(/^<([a-zA-Z0-9_-]+)(?:\s(?:[^>"]|"[^"]*")*)?>([\s\S]*)<\/\1>$/);
  if (outer) return outer[2].trim();
  return t;
}

/**
 * `<system-reminder reason="…" rule="…">body</system-reminder>` → tag, attributes
 * and body. The closing tag is optional: the passive-context length cap can cut it.
 */
function parseLeadingWrapper(text: string): { tag: string; attrs: [string, string][]; body: string } | null {
  const trimmed = text.trim();
  const match = trimmed.match(/^<([\w-]+)((?:\s+[\w-]+="[^"]*")*)\s*>/);
  if (!match) return null;
  const closing = `</${match[1]}>`;
  const body = trimmed.slice(match[0].length);
  return {
    tag: match[1],
    attrs: [...match[2].matchAll(/([\w-]+)="([^"]*)"/g)].map((attr) => [attr[1], attr[2]]),
    body: (body.endsWith(closing) ? body.slice(0, -closing.length) : body).trim(),
  };
}

/** `<system-reminder reason="…" rule="…">` → "system-reminder · reason=… · rule=…"; empty values are skipped. */
function wrapperTitle(wrapper: { tag: string; attrs: [string, string][] }): string {
  return [wrapper.tag, ...wrapper.attrs.filter(([, value]) => value).map(([key, value]) => `${key}=${value}`)].join(" · ");
}

/** "Context (system-reminder · rule=ts-set-map · …): body" for a wrapped passive context, plain otherwise. */
function contextLine(
  text: string,
  wrapper: { tag: string; attrs: [string, string][]; body: string } | null,
  t: (key: string, params?: Record<string, string>) => string,
): string {
  return wrapper
    ? t("messageView.passiveContextLabeled", { label: wrapperTitle(wrapper), text: wrapper.body })
    : t("messageView.passiveContext", { text });
}

function friendlyHiddenLabel(customType: string, t: (key: string) => string): string {
  const map: Record<string, string> = {
    "mid-run-todo-nudge": "Todo reminder",
    "todo-error-reminder": "Todo reminder",
    "resolve-reminder": "Pending preview",
    "interrupted-thinking": "Interrupted",
    "autoresearch-resume": "Resume hint",
    "plan-mode-context": "Plan context",
    "plan-mode-reference": "Plan reference",
    "goal-mode-context": "Goal context",
    "goal-continuation": "Goal continuation",
    "goal-budget-limit": "Budget limit",
    "thinking-loop-redirect": "Loop guard",
    "image-attachment-description": "Image note",
    "extension_debug": "Extension",
    "lsp-late-diagnostic": "Diagnostics",
  };
  if (map[customType]) return map[customType];
  if (!customType) return t("messageView.extensionType");
  return customType.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function HiddenExtensionView({ message, cwd, onOpenFile, sessionId }: { message: CustomMessage; cwd?: string; onOpenFile?: (filePath: string) => void; sessionId?: string }) {
  const { t, locale } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const { copied, copy: copyContent } = useCopyFeedback();
  const rawText = getMessageText(message.content);
  const images = getMessageImages(message.content);
  const cleanText = useMemo(() => stripHiddenWrappers(rawText), [rawText]);
  const preview = useMemo(() => {
    const normalized = cleanText.replace(/\s+/g, " ").trim();
    if (!normalized) return "";
    return normalized.length > 92 ? `${normalized.slice(0, 92)}…` : normalized;
  }, [cleanText]);
  const hasDetails = message.details !== undefined;
  const detailsText = hasDetails ? safeJson(message.details) : "";
  const label = friendlyHiddenLabel(message.customType, t);
  const time = formatTime(message.timestamp, locale);

  return (
    <div style={{ marginBottom: 8, display: "flex", justifyContent: "center" }}>
      <div data-selection-scope="message" tabIndex={-1} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 0, width: "100%", maxWidth: 640 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, width: "100%" }}>
          <div style={{ flex: 1, height: 1, background: "var(--border)", opacity: 0.55 }} />
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-label={expanded ? t("messageView.collapse") : t("messageView.expand")}
            style={{
              userSelect: expanded ? "none" : undefined,
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              maxWidth: "78%",
              padding: "4px 10px",
              border: "1px dashed color-mix(in srgb, var(--border) 88%, transparent)",
              borderRadius: 999,
              background: "color-mix(in srgb, var(--bg-subtle) 92%, var(--bg))",
              color: "var(--text-dim)",
              cursor: "pointer",
              fontSize: 11,
              lineHeight: 1.2,
              whiteSpace: "nowrap",
            }}
          >
            <EyeOff size={12} strokeWidth={1.8} style={{ flexShrink: 0, opacity: 0.85 }} />
            <span style={{ userSelect: "none", fontFamily: "var(--font-mono)", fontWeight: 650, letterSpacing: "0.01em", color: "var(--text-muted)", fontSize: 11 }}>
              {label}
            </span>
            {preview ? (
              <>
                <span style={{ width: 3, height: 3, borderRadius: 999, background: "var(--text-dim)", opacity: 0.5, flexShrink: 0 }} />
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0, fontSize: 11 }}>{preview}</span>
              </>
            ) : null}
            <ChevronRight size={11} strokeWidth={1.8} style={{ flexShrink: 0, opacity: 0.7, transform: expanded ? "rotate(90deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }} />
          </button>
          <div style={{ flex: 1, height: 1, background: "var(--border)", opacity: 0.55 }} />
        </div>
        {time ? <span style={{ userSelect: "none", marginTop: 2, color: "var(--text-dim)", fontSize: 10, fontVariantNumeric: "tabular-nums", opacity: 0.75 }}>{time}</span> : null}
        {expanded ? (
          <div
            style={{
              marginTop: 6,
              width: "100%",
              border: "1px solid var(--border)",
              borderRadius: 8,
              overflow: "hidden",
              background: "var(--bg-subtle)",
            }}
          >
            <div style={{ padding: "8px 10px" }}>
              {images.length > 0 && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: cleanText ? 8 : 0 }}>
                  {images.map((img, i) => (
                    <MessageImageBlock key={i} img={img} border="1px solid var(--border)" />
                  ))}
                </div>
              )}
              {cleanText ? (
                <MarkdownBody className="markdown-custom-message" cwd={cwd} onOpenFile={onOpenFile} sourceSessionId={sessionId}>
                  {cleanText}
                </MarkdownBody>
              ) : (
                <span style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("messageView.noMessage")}</span>
              )}
            </div>
            <div
              style={{
                userSelect: "none",
                display: "flex",
                alignItems: "center",
                gap: 8,
                padding: "4px 9px",
                borderTop: "1px solid var(--border)",
                background: "var(--bg-panel)",
              }}
            >
              {(cleanText || detailsText) ? (
                <button
                  onClick={() => copyContent(cleanText || detailsText)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    padding: "3px 7px",
                    border: "none",
                    background: "none",
                    color: copied ? "var(--accent)" : "var(--text-dim)",
                    cursor: "pointer",
                    fontSize: 11,
                  }}
                >
                  {copied ? <Check size={11} strokeWidth={1.8} /> : <Copy size={11} strokeWidth={1.8} />}
                  {copied ? t("messageView.copied") : t("messageView.copy")}
                </button>
              ) : null}
              {hasDetails ? (
                <button
                  onClick={() => setDetailsExpanded((v) => !v)}
                  style={{
                    marginLeft: "auto",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    padding: "3px 7px",
                    border: "none",
                    background: "none",
                    color: "var(--text-dim)",
                    cursor: "pointer",
                    fontSize: 11,
                  }}
                >
                  {detailsExpanded ? t("messageView.hideDetails") : t("messageView.showDetails")}
                  <ChevronDown size={11} strokeWidth={1.8} style={{ transform: detailsExpanded ? "rotate(180deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }} />
                </button>
              ) : (
                <button
                  onClick={() => setExpanded(false)}
                  style={{
                    marginLeft: "auto",
                    padding: "3px 7px",
                    border: "none",
                    background: "none",
                    color: "var(--text-dim)",
                    cursor: "pointer",
                    fontSize: 11,
                  }}
                >
                  {t("messageView.collapse")}
                </button>
              )}
            </div>
            {hasDetails && detailsExpanded ? (
              <pre
                style={{
                  margin: 0,
                  padding: "9px 10px",
                  borderTop: "1px solid var(--border)",
                  backgroundColor: "var(--bg)",
                  color: "var(--text-muted)",
                  fontSize: 12,
                  lineHeight: 1.5,
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                  maxHeight: 360,
                  overflow: "auto",
                  fontFamily: "var(--font-mono)",
                }}
              >
                {detailsText}
              </pre>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function CustomMessageView({ message, cwd, onOpenFile, sessionId }: { message: CustomMessage; cwd?: string; onOpenFile?: (filePath: string) => void; sessionId?: string }) {
  const { t, locale } = useI18n();
  // Reminders and job notices are activity, as in the TUI: start collapsed to
  // their first line; the header toggles them like a tool call.
  const isDeveloper = message.customType === "developer";
  const isNotice = isDeveloper || message.customType === "async-result" || message.customType === "lsp-late-diagnostic";
  const [contentExpanded, setContentExpanded] = useState(!isNotice);
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const { copied, copy: copyContent } = useCopyFeedback();
  const text = getMessageText(message.content);
  const images = getMessageImages(message.content);
  const hasDetails = message.details !== undefined;
  const detailsText = hasDetails ? safeJson(message.details) : "";
  const isIrc = IRC_CUSTOM_TYPES.has(message.customType);
  const ircEnvelope = isIrc ? parseIrcEnvelope(text) : null;
  // Async results (raw job output) and late LSP diagnostics are plain text wrapped
  // in <system-notice>. As markdown the wrapper turns the body into one raw HTML
  // block (newlines collapse) and `---` becomes a heading, so strip it and show
  // them verbatim.
  const isPlainText = message.customType === "async-result" || message.customType === "lsp-late-diagnostic";
  const displayText = ircEnvelope ? ircEnvelope.body : isPlainText || isDeveloper ? stripHiddenWrappers(text) : text;
  const wrapper = isDeveloper ? parseLeadingWrapper(text) : null;
  const firstLine = displayText.split("\n").find((line) => line.trim())?.trim() ?? "";
  const collapsedPreview = firstLine && firstLine !== displayText.trim() ? `${firstLine} …` : firstLine;
  const title = wrapper
    ? wrapperTitle(wrapper)
    : isIrc
    ? (ircEnvelope?.sender ?? formatCustomType(message.customType))
    : message.customType === "advisor"
      ? t("messageView.advisorLabel")
      : formatCustomType(message.customType);
  const time = formatTime(message.timestamp, locale);


  return (
    <div style={{ marginBottom: 16 }}>
      <div
        data-selection-scope="message"
        tabIndex={-1}
        style={{
          border: "1px solid var(--border)",
          borderRadius: 8,
          overflow: "hidden",
          background: "var(--bg)",
        }}
      >
        <div
          role={isNotice ? "button" : undefined}
          tabIndex={isNotice ? 0 : undefined}
          aria-expanded={isNotice ? contentExpanded : undefined}
          onClick={isNotice ? () => setContentExpanded((v) => !v) : undefined}
          onKeyDown={isNotice ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setContentExpanded((v) => !v); } } : undefined}
          style={{
            userSelect: "none",
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "7px 10px",
            borderBottom: "1px solid var(--border)",
            background: "var(--bg-panel)",
            color: "var(--text-muted)",
            fontSize: 12,
            cursor: isNotice ? "pointer" : undefined,
          }}
        >
          {isNotice && (
            <ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0, transform: contentExpanded ? "none" : "rotate(-90deg)" }} />
          )}
          <span
            style={{
              color: "var(--text-muted)",
              fontFamily: "var(--font-mono)",
              fontSize: 11,
              fontWeight: 650,
              minWidth: 0,
              // Collapsed notices keep the header to one line, like a tool call's arguments.
              ...(isNotice && !contentExpanded
                ? { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }
                : { overflowWrap: "anywhere" }),
            }}
          >
            {isIrc && message.customType === "irc:incoming" ? `← ${title}` : title}
          </span>
          {time && <span style={{ marginLeft: "auto", flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>{time}</span>}
        </div>

        {contentExpanded ? (
          <div style={{ padding: "6px 9px" }}>
            {images.length > 0 && (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: displayText ? 8 : 0 }}>
                {images.map((img, i) => (
                  <MessageImageBlock key={i} img={img} border="1px solid var(--border)" />
                ))}
              </div>
            )}
            {!displayText ? (
              <span style={{ color: "var(--text-dim)", fontSize: 12 }}>{t("messageView.noMessage")}</span>
            ) : isPlainText ? (
              <pre style={{ margin: 0, maxHeight: 420, overflow: "auto", whiteSpace: "pre", fontFamily: "var(--font-mono)", fontSize: 12, lineHeight: 1.5, color: "var(--text-muted)" }}>
                {displayText}
              </pre>
            ) : (
              <MarkdownBody className="markdown-custom-message" cwd={cwd} onOpenFile={onOpenFile} sourceSessionId={sessionId}>{displayText}</MarkdownBody>
            )}
          </div>
        ) : (
          <button
            onClick={() => setContentExpanded(true)}
            style={{
              display: "block",
              width: "100%",
              padding: "8px 10px",
              border: "none",
              background: "transparent",
              color: "var(--text-dim)",
              cursor: "pointer",
              fontSize: 12,
              textAlign: "left",
              ...(isNotice ? { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } : {}),
            }}
          >
            {isNotice && collapsedPreview ? collapsedPreview : displayText ? previewText(displayText) : t("messageView.showExtensionMessage")}
          </button>
        )}

        <div
          style={{
            userSelect: "none",
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "4px 9px",
            borderTop: "1px solid var(--border)",
            background: "var(--bg-subtle)",
          }}
        >
          {text || detailsText ? (
            <button
              onClick={() => copyContent(displayText || detailsText)}
              style={{
                padding: "3px 7px",
                border: "none",
                background: "none",
                color: copied ? "var(--accent)" : "var(--text-dim)",
                cursor: "pointer",
                fontSize: 11,
              }}
            >
              {copied ? t("messageView.copied") : t("messageView.copy")}
            </button>
          ) : null}
          {hasDetails && (
            <button
              onClick={() => {
                setDetailsExpanded((v) => !v);
              }}
              style={{
                marginLeft: "auto",
                padding: "3px 7px",
                border: "none",
                background: "none",
                color: "var(--text-dim)",
                cursor: "pointer",
                fontSize: 11,
              }}
            >
              {detailsExpanded ? t("messageView.hideDetails") : t("messageView.showDetails")}
            </button>
          )}
        </div>

        {hasDetails && detailsExpanded && (
          <pre
            style={{
              margin: 0,
              padding: "9px 10px",
              borderTop: "1px solid var(--border)",
              backgroundColor: "var(--bg)",
              color: "var(--text-muted)",
              fontSize: 12,
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              maxHeight: 360,
              overflow: "auto",
              fontFamily: "var(--font-mono)",
            }}
          >
            {detailsText}
          </pre>
        )}
      </div>
    </div>
  );
}

function getMessageText(content: CustomMessage["content"] | UserMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

function getMessageImages(content: CustomMessage["content"] | UserMessage["content"]): ImageContent[] {
  if (typeof content === "string") return [];
  return content.filter((b): b is ImageContent => b.type === "image");
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatCustomType(type: string): string {
  return type || translate("messageView.extensionType");
}

// Peer IRC messages are persisted as custom_message entries whose content is
// an envelope: "<irc>\nIncoming IRC message from agent `Name`:\n<body>". The
// card title must show the SENDER, not the raw customType.
const IRC_CUSTOM_TYPES = new Set(["irc:incoming", "irc:autoreply", "irc:relay"]);

function parseIrcEnvelope(content: string): { sender: string | null; body: string } {
  const lines = content.split("\n");
  let sender: string | null = null;
  let bodyStart = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/agent\s*`([^`]+)`/);
    if (match) {
      sender = match[1];
      bodyStart = i + 1;
      break;
    }
  }
  return { sender, body: lines.slice(bodyStart).join("\n").trim() };
}

function previewText(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return translate("messageView.showExtensionMessage");
  return normalized.length > 140 ? `${normalized.slice(0, 140)}...` : normalized;
}

function BashExecutionView({ message, sessionId, entryId }: { message: BashExecutionMessage; sessionId?: string; entryId?: string }) {
  const { t } = useI18n();
  const fileSource = useContext(WorkspaceFileContext);
  const hostQuery = fileSource ? `&hostId=${encodeURIComponent(fileSource.hostId)}` : "";
  const [fullOutput, setFullOutput] = useState<{ phase: "loading" } | { phase: "error"; message: string } | { phase: "ready"; output: string } | null>(null);
  // Bumped on every message change; an in-flight fetch from the previous
  // message must not write into the reused component instance.
  const fullOutputGenRef = useRef(0);
  // Branch navigation can swap a different bashExecution message into the same
  // index; the component instance is reused, so drop any loaded full output
  // (and its "ready" re-load guard) whenever the message identity changes.
  useEffect(() => {
    fullOutputGenRef.current += 1;
    setFullOutput(null);
  }, [message.command, message.fullOutputPath, message.output, message.timestamp, sessionId, hostQuery]);
  const isPending = !message.output && message.exitCode === undefined && !message.cancelled;
  const failed = message.cancelled || (message.exitCode !== undefined && message.exitCode !== 0);
  // Starts collapsed, as user-run bash always has; the header toggles it.
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    setExpanded(false);
  }, [message.command, message.timestamp, entryId]);

  // Large executions record their full output to a temp file (fullOutputPath);
  // fetch it through the guarded bash-output route instead of re-reading the
  // truncated session payload.
  const loadFullOutput = useCallback(async () => {
    if (!message.fullOutputPath || !sessionId || fullOutput?.phase === "ready") return;
    const gen = fullOutputGenRef.current;
    setFullOutput({ phase: "loading" });
    try {
      const res = await fetch(`/api/agent/${encodeURIComponent(sessionId)}/bash-output?path=${encodeURIComponent(message.fullOutputPath)}${hostQuery}`);
      const data = await res.json() as { success?: boolean; data?: { output?: string }; error?: string };
      if (fullOutputGenRef.current !== gen) return;
      if (!res.ok || !data.success) throw new Error(data.error ?? `HTTP ${res.status}`);
      setFullOutput({ phase: "ready", output: data.data?.output ?? "" });
    } catch (e) {
      if (fullOutputGenRef.current !== gen) return;
      setFullOutput({ phase: "error", message: e instanceof Error ? e.message : String(e) });
    }
  }, [message.fullOutputPath, sessionId, fullOutput?.phase, hostQuery]);

  const downloadUrl = message.fullOutputPath && sessionId
    ? `/api/agent/${encodeURIComponent(sessionId)}/bash-output?path=${encodeURIComponent(message.fullOutputPath)}&download=1${hostQuery}`
    : null;

  return (
    <div data-selection-scope="message" tabIndex={-1} className={`shell-run${failed ? " shell-run-failed" : ""}${expanded ? " shell-run-open" : ""}`}>
      <Collapsible open={expanded} onOpenChange={setExpanded}>
        <CollapsibleTrigger className="shell-run-header" disabled={isPending}>
          <span className="shell-run-prompt" aria-hidden>$</span>
          <code className="shell-run-command">{message.command}</code>
          {message.excludeFromContext && (
            <span className="shell-run-tag" title={t("messageView.shellLocalTitle")}>{t("messageView.shellLocal")}</span>
          )}
          <span className="shell-run-status">
            {isPending ? (
              <LoaderCircle size={13} strokeWidth={1.8} className="activity-row-spinner" aria-hidden />
            ) : failed ? (
              <>
                <CircleAlert size={13} strokeWidth={1.8} aria-hidden />
                {message.cancelled ? t("messageView.shellCancelled") : t("messageView.shellExit", { code: String(message.exitCode) })}
              </>
            ) : (
              <>
                <Check size={13} strokeWidth={2} aria-hidden />
                <span className="sr-only">{t("messageView.shellSucceeded")}</span>
              </>
            )}
          </span>
          <ChevronDown size={13} strokeWidth={1.8} aria-hidden className="shell-run-chevron" style={{ transform: expanded ? "rotate(180deg)" : undefined }} />
        </CollapsibleTrigger>
        {expanded && (
          <pre className="shell-run-output">{message.output || t("messageView.noOutput")}</pre>
        )}
      </Collapsible>
      {downloadUrl && (
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 6 }}>
          {fullOutput?.phase !== "ready" && (
            <button
              type="button"
              disabled={fullOutput?.phase === "loading"}
              onClick={() => void loadFullOutput()}
              style={{ padding: 0, border: "none", background: "none", color: "var(--accent)", cursor: fullOutput?.phase === "loading" ? "default" : "pointer", fontSize: 12, opacity: fullOutput?.phase === "loading" ? 0.6 : 1, fontFamily: "inherit" }}
            >
              {fullOutput?.phase === "loading" ? t("messageView.fullOutputLoading") : t("messageView.viewFullOutput")}
            </button>
          )}
          <a href={downloadUrl} download style={{ color: "var(--text-dim)", fontSize: 12, textDecoration: "none" }}>
            {t("messageView.fullOutputDownload")}
          </a>
        </div>
      )}
      {fullOutput?.phase === "ready" && (
        <div style={{ maxHeight: 420, overflow: "auto", marginTop: 6, border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)" }}>
          <pre style={{ margin: 0, padding: "8px 10px", whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "var(--font-mono)", fontSize: 12, color: "var(--text-muted)" }}>
            {fullOutput.output}
          </pre>
        </div>
      )}
      {fullOutput?.phase === "error" && (
        <div style={{ marginTop: 6, fontSize: 12, color: "var(--status-error)" }}>{fullOutput.message}</div>
      )}
    </div>
  );
}
