import { stripAnsi } from "./ansi";
import { getDisplayableAssistantBlocks, isReplyBlock } from "./message-display";
import { isShownImageCall } from "./shown-images";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, CustomMessage, ToolResultMessage } from "./types";

/**
 * Lightweight transcript planner for ChatWindow. The O(n) passes only inspect roles and blocks and produce plain
 * descriptors; element creation happens later, for the visible window only.
 *
 * The transcript is a list of turns: a user prompt or compaction summary and what follows it, or a continuation the
 * agent started by itself (goal turn, background result). A turn splits into `segments` in order: agent text, images
 * it showed, the user's `!command` output, and runs of activity (thinking, tool calls, notices).
 */

/** A folded activity entry: the listed blocks of an assistant message, or a whole non-assistant message. */
export type ActivityPiece = { index: number; blocks?: AssistantContentBlock[] };

export type ActivitySegment = { kind: "activity"; pieces: ActivityPiece[]; stepCount: number };
export type TextSegment =
  /** Visible agent text from one assistant message. `last` marks text that ends its message; only that segment
   *  carries usage and the error. */
  { kind: "text"; index: number; blocks: AssistantContentBlock[]; last: boolean };

export type TranscriptSegment =
  | TextSegment
  /** Images the agent showed with `show_image`: always visible, never part of the reply text. */
  | { kind: "image"; index: number; blocks: AssistantContentBlock[] }
  /** A `!command` the user ran: its output stays visible. */
  | { kind: "bash"; index: number }
  | ActivitySegment;

export interface Turn {
  /** First message of the turn. */
  start: number;
  /** One past its last message. */
  end: number;
  /** `start` is a user prompt or compaction summary, shown above the turn's segments. */
  anchored: boolean;
}

export interface PlanOptions {
  /** Mirrors omp's `hideThinkingBlock`: drop thinking blocks entirely. */
  hideThinking?: boolean;
  /** "Expand thinking blocks by default": thinking stays visible like text instead of folding. */
  showThinking?: boolean;
  /** "Show tool calls outside activity rows": tool call rows stay visible like text. */
  showToolCalls?: boolean;
}

// A user message normally anchors a turn. When compaction fires mid-turn, pi
// drops the original user prompt and inserts a compaction summary (role
// "custom", customType "compaction") in its place; the agent then keeps
// producing tool calls and answers with no user message left to anchor them.
// Treat a compaction summary as an anchor too, otherwise every
// post-compaction message renders standalone and never folds.
export function isGroupAnchor(message: AgentMessage): boolean {
  if (message.role === "user") return true;
  return message.role === "custom" && (message as CustomMessage).customType === "compaction";
}

/** A message that is never a transcript row: mount notices render nothing, passive context rides on a tool card. */
function isUnlisted(message: AgentMessage): boolean {
  return message.role === "toolResult"
    || (message.role === "custom" && (isMountNotice(message) || isPassiveToolContext(message)));
}

/** An assistant message that ends its turn: a reply (or error) with no tool call left to run. */
function isFinalReply(message: AgentMessage): boolean {
  if (message.role !== "assistant" || message.stopReason === "toolUse") return false;
  const blocks = getDisplayableAssistantBlocks(message as AssistantMessage);
  if (blocks.some((block) => block.type === "toolCall")) return false;
  return Boolean(message.errorMessage?.trim()) || blocks.some(isReplyBlock);
}

/**
 * Split the transcript into turns. A turn starts at a user prompt or compaction summary, and at a custom message
 * (goal continuation, background result) that resumes the agent after a finished reply. Messages before the first
 * anchor form a turn of their own with `anchored` false and `start` 0.
 */
export function splitTurns(messages: readonly AgentMessage[]): Turn[] {
  if (messages.length === 0) return [];
  const turns: Turn[] = [];
  let start = 0;
  let replied = false;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (index > start && (isGroupAnchor(message) || (replied && message.role === "custom" && !isUnlisted(message)))) {
      turns.push({ start, end: index, anchored: isGroupAnchor(messages[start]) });
      start = index;
      replied = false;
    }
    if (message.role === "assistant") replied = isFinalReply(message);
    else if (message.role === "user") replied = false;
  }
  turns.push({ start, end: messages.length, anchored: isGroupAnchor(messages[start]) });
  return turns;
}

/** The messages before the first prompt: shown as they are, never folded. */
export function isPrelude(turn: Turn): boolean {
  return !turn.anchored && turn.start === 0;
}

/** Split one turn into text, image, bash and folded-activity segments. */
export function planTurnSegments(
  messages: readonly AgentMessage[],
  turn: Turn,
  options: PlanOptions = {},
): TranscriptSegment[] {
  const segments: TranscriptSegment[] = [];
  let activity: ActivitySegment | null = null;
  const addActivity = (piece: ActivityPiece, toolCalls: number) => {
    if (!activity) {
      activity = { kind: "activity", pieces: [], stepCount: 0 };
      segments.push(activity);
    }
    activity.pieces.push(piece);
    activity.stepCount += Math.max(1, toolCalls);
  };
  const push = (segment: TranscriptSegment) => {
    segments.push(segment);
    activity = null;
  };

  for (let idx = turn.anchored ? turn.start + 1 : turn.start; idx < turn.end; idx++) {
    const msg = messages[idx];
    // Tool results render inline under their tool call inside the fold.
    if (isUnlisted(msg)) continue;
    if (msg.role === "bashExecution") {
      push({ kind: "bash", index: idx });
      continue;
    }
    if (msg.role !== "assistant") {
      // Job results, reminders, and other notices are activity, as in the TUI.
      addActivity({ index: idx }, 0);
      continue;
    }
    const assistant = msg as AssistantMessage;
    let blocks = getDisplayableAssistantBlocks(assistant);
    if (options.hideThinking) blocks = blocks.filter((block) => block.type !== "thinking");
    let lastText: TextSegment | null = null;
    let run: AssistantContentBlock[] = [];
    let runKind: "text" | "image" | "activity" = "text";
    const flush = () => {
      if (run.length === 0) return;
      if (runKind === "text") {
        lastText = { kind: "text", index: idx, blocks: run, last: false };
        push(lastText);
      } else if (runKind === "image") {
        push({ kind: "image", index: idx, blocks: run });
      } else {
        addActivity({ index: idx, blocks: run }, run.filter((block) => block.type === "toolCall").length);
      }
      run = [];
    };
    for (const block of blocks) {
      const kind = isShownImageCall(block) ? "image"
        : isReplyBlock(block) || (block.type === "thinking" && options.showThinking) || (block.type === "toolCall" && options.showToolCalls) ? "text"
        : "activity";
      // Blank text neither shows nor splits the activity around it.
      if (kind === "activity" && block.type === "text") continue;
      if (kind !== runKind) flush();
      runKind = kind;
      run.push(block);
    }
    flush();
    // A provider error must stay visible: when the message ended in activity,
    // it gets its own (empty) text segment to carry the error.
    if (assistant.errorMessage?.trim() && segments.at(-1) !== lastText) {
      lastText = { kind: "text", index: idx, blocks: [], last: false };
      push(lastText);
    }
    // Text that ends its message carries the message's usage and error.
    if (lastText && segments.at(-1) === lastText) (lastText as TextSegment).last = true;
  }
  return segments;
}

export interface TurnFold {
  /** Aligned with the turn's segments: what each shows while the header is closed, null when it hides. */
  closed: (TranscriptSegment | null)[];
  /** Whether the closed turn hides anything; a turn that hides nothing gets no header. */
  foldable: boolean;
  steps: number;
  /** Pieces of agent text the closed turn hides. */
  comments: number;
}

const isCommentText = (segment: TranscriptSegment) => segment.kind === "text" && segment.blocks.some(isReplyBlock);

/**
 * What a finished turn shows behind its header: its final reply, errors, shown images and `!command` output. The
 * final reply is the text after the last activity; a turn that ends in activity keeps its last text. Blocks the
 * settings pin outside the fold (thinking, tool calls) stay where they are. A turn without an assistant message
 * (a lone notice) has no header: its activity row is all there is.
 */
export function planTurnFold(messages: readonly AgentMessage[], segments: TranscriptSegment[]): TurnFold {
  const lastActivity = segments.findLastIndex((segment) => segment.kind === "activity");
  const lastReply = segments.some((segment, i) => i > lastActivity && isCommentText(segment))
    ? -1
    : segments.findLastIndex(isCommentText);
  let steps = 0;
  let comments = 0;
  let hasActivity = false;
  let hasAssistant = false;
  const closed = segments.map((segment, i): TranscriptSegment | null => {
    if (segment.kind === "activity") {
      steps += segment.stepCount;
      hasActivity = true;
      hasAssistant ||= segment.pieces.some((piece) => piece.blocks !== undefined);
      return null;
    }
    if (segment.kind === "bash") return segment;
    hasAssistant = true;
    if (segment.kind !== "text" || i > lastActivity || i === lastReply
      || (segment.last && (messages[segment.index] as AssistantMessage).errorMessage?.trim())) return segment;
    const pinned = segment.blocks.filter((block) => !isReplyBlock(block));
    if (pinned.length === segment.blocks.length) return segment;
    comments += 1;
    return pinned.length > 0 ? { ...segment, blocks: pinned, last: false } : null;
  });
  return { closed, foldable: hasAssistant && (hasActivity || comments > 0), steps, comments };
}

/** What a jump to a message still needs before it is on screen. */
export type MessageReveal =
  /** The message is rendered as the turn is. */
  { kind: "shown" }
  /** The closed turn hides the message, or part of its text: open it, then ask again. */
  | { kind: "turn" }
  /** The message sits in the turn's activity segment `segment`: open that row. */
  | { kind: "row"; segment: number };

/**
 * What a jump to message `index` needs before that message is visible in the turn planned as `segments`: a closed
 * turn opened (a finished one behind its header, a running one behind its status row), or the activity row that holds
 * the message. One step at a time: a row is not rendered until the turn is open.
 */
export function planMessageReveal(
  messages: readonly AgentMessage[],
  segments: TranscriptSegment[],
  index: number,
  state: {
    /** Part of the run that is on. */
    live: boolean;
    /** The turn's process is open. */
    open: boolean;
    /** The reader opened the turn themselves. */
    opened: boolean;
    /** A running turn whose activity the setting shows as full cards, not rows. */
    flat: boolean;
    /** Whether the activity row of segment `i` is open. */
    rowOpen: (segment: number) => boolean;
  },
): MessageReveal {
  if (state.flat && state.open) return { kind: "shown" };
  let at = segments.findIndex((segment) => segment.kind !== "activity" && segment.index === index);
  if (at < 0) at = segments.findIndex((segment) => segment.kind === "activity" && segment.pieces.some((piece) => piece.index === index));
  // Not a row of its own (a tool result under its call): the turn shows it where it is.
  if (at < 0) return { kind: "shown" };
  const fold = planTurnFold(messages, segments);
  // As the turn renders closed: a finished turn only where it has a header, a running one whenever it is not open.
  if (!state.open && (state.live || fold.foldable) && fold.closed[at] !== segments[at]) return { kind: "turn" };
  if (segments[at].kind !== "activity") return { kind: "shown" };
  // An opened header without comments shows its one run of steps as it is.
  if (!state.live && fold.foldable && state.opened && fold.comments === 0 && segments.filter((segment) => segment.kind === "activity").length === 1) return { kind: "shown" };
  return state.rowOpen(at) ? { kind: "shown" } : { kind: "row", segment: at };
}

/** Whether a turn has no finished reply yet: a run that starts or attaches now is still working on it. */
export function isUnfinishedTurn(messages: readonly AgentMessage[], turn: Turn): boolean {
  for (let idx = turn.end - 1; idx >= turn.start; idx -= 1) {
    const message = messages[idx];
    if (message.role === "assistant") return !isFinalReply(message);
  }
  return true;
}

/** A key for each message of a turn that saving it does not change: omp's timestamp or kind, never the entry id. */
export function turnMessageKeys(messages: readonly AgentMessage[], start: number, end: number): string[] {
  const seen = new Map<string, number>();
  const keys: string[] = [];
  for (let idx = start; idx < end; idx += 1) {
    const message = messages[idx];
    // A custom message's saved copy is stamped when written, so only its type identifies it.
    const base = message.role === "assistant" ? `a${message.timestamp ?? ""}`
      : message.role === "custom" ? `c:${(message as CustomMessage).customType}` : message.role;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    keys.push(count === 0 ? base : `${base}#${count}`);
  }
  return keys;
}

/** What identifies a turn across reloads of the same transcript. */
export interface TurnKey {
  key: string;
  entryId?: string;
  text: string;
  timestamp?: number;
}

function turnText(message: AgentMessage): string {
  const content = "content" in message ? message.content : undefined;
  const text = typeof content === "string" ? content
    : Array.isArray(content) ? content.map((block) => (block?.type === "text" ? block.text : "")).join("") : "";
  return `${message.role}:${text.slice(0, 200)}`;
}

/**
 * A stable key per turn: its anchor's entry id. A turn first seen unsaved (the prompt just sent) keeps the key it was
 * given when the saved copy, with its entry id and omp's own timestamp, replaces it.
 */
export function assignTurnKeys(
  previous: readonly TurnKey[],
  turns: readonly Turn[],
  messages: readonly AgentMessage[],
  entryIds: readonly string[],
  mint: () => string,
): TurnKey[] {
  const byEntry = new Map(previous.flatMap((entry) => (entry.entryId ? [[entry.entryId, entry] as const] : [])));
  const taken = new Set<string>();
  const next: (TurnKey | null)[] = turns.map((turn) => {
    const match = entryIds[turn.start] ? byEntry.get(entryIds[turn.start]) : undefined;
    if (!match) return null;
    taken.add(match.key);
    return match;
  });
  return turns.map((turn, i) => {
    const message = messages[turn.start];
    const entryId = entryIds[turn.start] || undefined;
    const text = turnText(message);
    const timestamp = message.timestamp;
    let match = next[i];
    if (!match) {
      const free = previous.filter((entry) => !taken.has(entry.key) && entry.text === text && !(entry.entryId && entryId));
      match = free.find((entry) => entry.timestamp === timestamp) ?? free.at(-1) ?? null;
      if (match) taken.add(match.key);
    }
    return { key: match?.key ?? entryId ?? mint(), entryId: entryId ?? match?.entryId, text, timestamp };
  });
}

/**
 * True when the tail of the transcript looks mid-run, without asking the owning
 * process. omp-web receives SSE frames only for runs it spawned itself, so a
 * session driven by a separate `omp` process had no signal at all and its
 * in-progress turn was always folded into "Process details" (#136).
 *
 * Mid-run has exactly two shapes: a tool result just landed and the agent is
 * about to continue, or an assistant message ends with a tool call whose result
 * has not arrived yet. A finished turn ends in text, so it stops counting.
 */
export function looksLikeRunningTurn(messages: AgentMessage[]): boolean {
  // Passive tool context lands between a tool batch and the next assistant
  // message, so it never ends a turn.
  let end = messages.length - 1;
  while (end >= 0 && isPassiveToolContext(messages[end])) end -= 1;
  const last = messages[end];
  if (!last) return false;
  if (last.role === "toolResult") return true;
  if (last.role !== "assistant") return false;
  // A failed or cancelled turn is finished however its blocks are shaped.
  if (last.errorMessage || last.stopReason === "aborted" || last.stopReason === "error") return false;
  const blocks = getDisplayableAssistantBlocks(last as AssistantMessage);
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    // Whitespace-only text does not close a turn; look past it.
    if (block.type === "text" && block.text.trim().length === 0) continue;
    return block.type === "toolCall";
  }
  return false;
}

/**
 * customType the session reader gives omp's passive tool context (developer
 * messages marked `passiveToolContext`). It is never a transcript row: its
 * text rides on the last tool card of the tool batch it follows.
 */
export const PASSIVE_TOOL_CONTEXT = "passive-tool-context";

/** omp's note to the model that its tool list changed (`xdev-mount-notice` before omp 19.8): nothing for the reader. */
export function isMountNotice(message: AgentMessage): boolean {
  if (message.role !== "custom") return false;
  const { customType } = message as CustomMessage;
  return customType === "tool-command-mount-notice" || customType === "xdev-mount-notice";
}

export function isPassiveToolContext(message: AgentMessage): boolean {
  return message.role === "custom" && (message as CustomMessage).customType === PASSIVE_TOOL_CONTEXT;
}

// Long enough for any real guidance; bounds what one hostile entry puts in the DOM.
const PASSIVE_TOOL_CONTEXT_MAX = 2000;

/**
 * Display text: no ANSI, control, zero-width or bidi-override characters.
 * Line breaks and indentation survive (rule reminders carry paragraphs and code
 * blocks); trailing spaces, blank-line runs and outer blank lines are dropped.
 * Tolerates malformed content from imported or hand-edited session files.
 */
export function sanitizePassiveToolContext(content: unknown): string {
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.flatMap((block) => (block?.type === "text" && typeof block.text === "string" ? [block.text] : [])).join("\n")
      : "";
  // split/trimEnd, not a `\s+$`-style regex: those backtrack quadratically on long
  // whitespace runs, and session files are untrusted input.
  return stripAnsi(text)
    .replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .trimEnd()
    .slice(0, PASSIVE_TOOL_CONTEXT_MAX)
    .trimEnd();
}

// Keeps an attached result's identity stable across recomputes so memoized
// tool cards do not re-render for every new message.
const resultsWithContext = new WeakMap<ToolResultMessage, ToolResultMessage>();

/**
 * Index committed tool results by tool call id and attach each passive tool
 * context to the last tool call (call order) of the batch it follows, as
 * omp's terminal does. A batch stays open through its tool results; any
 * other message closes it, so context after a non-tool message is dropped
 * instead of landing on an earlier, unrelated card.
 */
export function collectToolResults(messages: AgentMessage[]): Map<string, ToolResultMessage> {
  const results = new Map<string, ToolResultMessage>();
  let lastToolCallId: string | undefined;
  for (const message of messages) {
    if (message.role === "toolResult") {
      const result = message as ToolResultMessage;
      results.set(result.toolCallId, result);
      continue;
    }
    if (message.role === "assistant") {
      lastToolCallId = undefined;
      const content = (message as AssistantMessage).content;
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type === "toolCall") lastToolCallId = block.toolCallId;
      }
      continue;
    }
    const result = lastToolCallId === undefined ? undefined : results.get(lastToolCallId);
    lastToolCallId = undefined;
    if (!result || !isPassiveToolContext(message)) continue;
    const text = sanitizePassiveToolContext((message as CustomMessage).content);
    if (!text) continue;
    let attached = resultsWithContext.get(result);
    if (attached?.passiveContext !== text) {
      attached = { ...result, passiveContext: text };
      resultsWithContext.set(result, attached);
    }
    results.set(result.toolCallId, attached);
  }
  return results;
}

/** One row of the render window: a whole turn, or one message of a turn that never folds. */
export interface TranscriptRow {
  /** Index into the planned turns. */
  turn: number;
  start: number;
  end: number;
}

/**
 * Plan the render window's rows. A turn is one row, so folding does not change the window; the prelude, and every
 * turn under "never fold", gets a row per message so a long one never mounts at once.
 */
export function planTranscriptRows(messages: readonly AgentMessage[], turns: readonly Turn[], neverFold = false): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  turns.forEach((turn, i) => {
    if (!neverFold && !isPrelude(turn)) {
      rows.push({ turn: i, start: turn.start, end: turn.end });
      return;
    }
    // Tool results render under their tool call, so they get no row.
    for (let idx = turn.start; idx < turn.end; idx++) {
      if (messages[idx].role !== "toolResult") rows.push({ turn: i, start: idx, end: idx + 1 });
    }
  });
  return rows;
}
