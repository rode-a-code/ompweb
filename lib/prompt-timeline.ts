// Shared (browser + server + daemon) rules and pure helpers for the chat's prompt timeline.
// No DOM, no React, no Bun/Next APIs: the daemon loads this through plain jiti; the route,
// session-reader and the browser import the same functions so the list, the chat and the
// saved transcript agree on what counts as one of the user's own prompts.

import { splitOriginHeader } from "./message-origin";

/** One row of the prompt timeline, as `components/PromptTimeline.tsx` renders it. */
export interface TimelinePrompt {
  /** entryId, else the client message id. Stable from queued to saved where the ids allow it. */
  key: string;
  /** promptPreview, at most 200 characters; "" for a message with only images. */
  text: string;
  /** ms since epoch, null when the source has no time. */
  at: number | null;
  images: boolean;
  /** Held in the outbox, not in the chat yet. */
  queued: boolean;
  /** In the chat the page holds; false: earlier history, loaded by the pick. */
  loaded: boolean;
  /** Index of a loaded prompt's message in the chat, also before it has an entryId; null when not loaded. */
  messageIndex: number | null;
}

/** One own prompt of a session file, as `GET /api/sessions/[id]/context?prompts=1` returns it. */
export interface SessionPromptRow {
  entryId: string;
  timestamp: number | null;
  preview: string;
  hasImages: boolean;
}

export const PROMPT_PREVIEW_MAX_CHARS = 200;

/** omp-web's own continuation prompt after a usage limit reset (sent by the runner, not typed). */
export const USAGE_RESET_CONTINUATION = "Your usage limit has reset. Continue the task from where you stopped.";

const SYNTHETIC_PROMPT_PREFIXES = ["<task-notification", "<system-reminder", "<system-notice"] as const;

/** Minimal structural shape of a message we classify; accepts UI messages, raw session entries' messages. */
export interface PromptCandidate {
  role?: unknown;
  content?: unknown;
  origin?: unknown;
  branchSummary?: unknown;
  attribution?: unknown;
  clientMessageId?: unknown;
  timestamp?: unknown;
  customType?: unknown;
  display?: unknown;
  details?: unknown;
}

/** Text blocks joined with newlines, as the chat shows a user message; "" for image-only / missing content. */
export function promptText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block && typeof block.text === "string") {
      texts.push(block.text);
    }
  }
  return texts.join("\n");
}

export function promptImageCount(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let count = 0;
  for (const block of content) {
    if (block && typeof block === "object" && "type" in block && block.type === "image") count += 1;
  }
  return count;
}

/** Whether the message has at least one image block (attachments-only prompts count as own prompts). */
export function messageHasImages(message: Pick<PromptCandidate, "content">): boolean {
  return promptImageCount(message.content) > 0;
}

/** Code-point-safe cut: never leaves a lone surrogate at the boundary. */
export function truncatePromptText(text: string, maxChars = PROMPT_PREVIEW_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  const last = text.charCodeAt(maxChars - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars;
  return text.slice(0, end).trimEnd();
}

/**
 * Preview of a prompt for the timeline, search and snippets: code fences, headings and markdown
 * markers dropped, whitespace collapsed, cut to 200 characters. Same function on both sides.
 */
export function promptPreview(content: unknown): string {
  const raw = promptText(content).trim();
  let clean = raw
    .replace(/```[\s\S]*?```/g, "")
    .replace(/^#+\s+/gm, "")
    .replace(/[*_`~[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) clean = raw.replace(/\s+/g, " ").trim();
  return truncatePromptText(clean);
}

/** The single rule for "the owner typed this": role user, no origin/branch summary/agent attribution,
 *  not the usage-reset continuation, not an injected system tag notice; typed steers, image-only
 *  messages and displayed skill prompts not attributed to the agent stay. */
export function isOwnPromptMessage(message: PromptCandidate): boolean {
  if (message.role === "custom") {
    return message.customType === "skill-prompt"
      && message.display !== false
      && message.attribution !== "agent"
      && (message.origin === undefined || message.origin === null)
      && message.branchSummary !== true;
  }
  if (message.role !== "user") return false;
  if (message.origin !== undefined && message.origin !== null) return false;
  if (message.branchSummary === true) return false;
  if (message.attribution === "agent") return false;
  const text = promptText(message.content);
  if (text === USAGE_RESET_CONTINUATION && promptImageCount(message.content) === 0) return false;
  // A wake-up or another session's message whose origin record is missing still carries its fixed first line.
  if (splitOriginHeader(text)) return false;
  const trimmed = text.trimStart();
  if (SYNTHETIC_PROMPT_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) return false;
  return true;
}

/** The prompt text as the reader typed it: user content as stored, or a typed skill invocation. */
export function ownPromptText(message: PromptCandidate): unknown {
  if (message.role !== "custom" || message.customType !== "skill-prompt") return message.content;
  const details = message.details !== null && typeof message.details === "object"
    ? message.details as Record<string, unknown>
    : {};
  const name = typeof details.name === "string" ? details.name.trim() : "";
  if (name) {
    const args = typeof details.args === "string" ? details.args.trim() : "";
    return `/skill:${name}${args ? ` ${args}` : ""}`;
  }
  return typeof details.prompt === "string" && details.prompt.trim() ? details.prompt : "";
}

/** A server prompt row from a parsed session message; `timestamp` is the normalized UI time. */
export function sessionPromptRow(entryId: string, message: PromptCandidate, timestamp: number | null): SessionPromptRow {
  return {
    entryId,
    timestamp,
    preview: promptPreview(ownPromptText(message)),
    hasImages: messageHasImages(message),
  };
}

/** A held outbox entry the timeline shows: own prompts only (wake-ups, GitHub batches and session
 *  sends carry an origin and are not the owner's typing). */
export interface HeldPromptSource {
  id: string;
  message: string;
  images?: readonly unknown[];
  createdAt: number;
  origin?: unknown;
}

export interface MergeTimelineInput {
  /** Server rows for the viewed branch, oldest first; empty when unavailable (fallback). */
  sessionRows: readonly SessionPromptRow[];
  /** Loaded messages (optimistic, echoed, correlated and confirmed) and their parallel entry ids. */
  messages: readonly PromptCandidate[];
  entryIds: readonly string[];
  /** Outbox entries in submission order. */
  held: readonly HeldPromptSource[];
  hasCompaction: boolean;
  showPreCompactionHistory: boolean;
}

function messageKey(message: PromptCandidate, entryId: string | null): string | null {
  if (entryId) return entryId;
  if (typeof message.clientMessageId === "string" && message.clientMessageId.length > 0) return message.clientMessageId;
  // An optimistic or echoed prompt before omp saves it has neither id; its stamp keeps the key stable
  // while it stays at the tail of the loaded messages.
  if (typeof message.timestamp === "number" && Number.isFinite(message.timestamp)) return `pending:${message.timestamp}`;
  return null;
}

/**
 * Merge server rows, loaded chat messages and held outbox prompts into the list the component
 * renders, oldest first.
 * - Server rows keep their order; a row no longer in `entryIds` is earlier history only while the
 *   chat is compacted (`hasCompaction && !showPreCompactionHistory`); otherwise it is stale
 *   (rewound/edited) and dropped until the next fetch.
 * - Loaded own prompts not in the server rows (sent since the fetch, or the server fallback) are
 *   appended in message order.
 * - Held own prompts are appended queued; a held row already represented by a message (same
 *   clientMessageId, or same preview + close time on older omp) is dropped.
 */
export function mergeTimelinePrompts({
  sessionRows,
  messages,
  entryIds,
  held,
  hasCompaction,
  showPreCompactionHistory,
}: MergeTimelineInput): TimelinePrompt[] {
  const prompts: TimelinePrompt[] = [];
  const loadedIndex = new Map<string, number>();
  for (let i = 0; i < entryIds.length; i += 1) {
    const id = entryIds[i];
    if (typeof id === "string" && id.length > 0) loadedIndex.set(id, i);
  }
  const seenKeys = new Set<string>();
  const seenClientIds = new Set<string>();
  const earlierHistoryAllowed = hasCompaction && !showPreCompactionHistory;

  for (const row of sessionRows) {
    if (typeof row.entryId !== "string" || row.entryId.length === 0) continue;
    const loaded = loadedIndex.has(row.entryId);
    if (!loaded && !earlierHistoryAllowed) continue;
    if (seenKeys.has(row.entryId)) continue;
    seenKeys.add(row.entryId);
    prompts.push({
      key: row.entryId,
      text: typeof row.preview === "string" ? row.preview : "",
      at: typeof row.timestamp === "number" && Number.isFinite(row.timestamp) ? row.timestamp : null,
      images: row.hasImages === true,
      queued: false,
      loaded,
      messageIndex: loaded ? loadedIndex.get(row.entryId) ?? null : null,
    });
  }

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!isOwnPromptMessage(message)) continue;
    const entryId = typeof entryIds[i] === "string" && entryIds[i].length > 0 ? entryIds[i] : null;
    const key = messageKey(message, entryId);
    if (key === null || seenKeys.has(key)) {
      if (typeof message.clientMessageId === "string") seenClientIds.add(message.clientMessageId);
      continue;
    }
    seenKeys.add(key);
    if (typeof message.clientMessageId === "string" && message.clientMessageId.length > 0) {
      seenClientIds.add(message.clientMessageId);
    }
    prompts.push({
      key,
      text: promptPreview(ownPromptText(message)),
      at: typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : null,
      images: messageHasImages(message),
      queued: false,
      loaded: true,
      messageIndex: i,
    });
  }

  for (const entry of held) {
    if (entry.origin !== undefined && entry.origin !== null) continue;
    if (seenKeys.has(entry.id) || seenClientIds.has(entry.id)) continue;
    const text = promptPreview(entry.message);
    const images = (entry.images?.length ?? 0) > 0;
    // Older omp saves no clientMessageId: the saved copy and the outbox row briefly overlap.
    let duplicate = false;
    for (let i = messages.length - 1; i >= Math.max(0, messages.length - 3); i -= 1) {
      const message = messages[i];
      if (!isOwnPromptMessage(message)) continue;
      if (typeof message.clientMessageId === "string" && message.clientMessageId.length > 0) continue;
      const at = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : null;
      if (at !== null && Math.abs(at - entry.createdAt) <= 60_000 && promptPreview(ownPromptText(message)) === text) {
        duplicate = true;
        break;
      }
    }
    if (duplicate) continue;
    seenKeys.add(entry.id);
    prompts.push({
      key: entry.id,
      text,
      at: Number.isFinite(entry.createdAt) ? entry.createdAt : null,
      images,
      queued: true,
      loaded: false,
      messageIndex: null,
    });
  }

  return prompts;
}

/** Index each loaded prompt key -> its message index in the chat's message list. */
export function loadedPromptIndex(prompts: readonly TimelinePrompt[]): Map<string, number> {
  const index = new Map<string, number>();
  for (const prompt of prompts) {
    if (!prompt.loaded || prompt.queued || prompt.messageIndex === null) continue;
    index.set(prompt.key, prompt.messageIndex);
  }
  return index;
}

/**
 * The prompt to mark current for a viewport whose first visible chat message is `messageIndex`
 * (null while unknown), or the list's last row at the bottom (queued rows included).
 */
export function activePromptKey(
  prompts: readonly TimelinePrompt[],
  indexByKey: ReadonlyMap<string, number>,
  messageIndex: number | null,
  atBottom: boolean,
): string | null {
  if (prompts.length === 0) return null;
  if (atBottom) return prompts[prompts.length - 1].key;
  if (messageIndex === null) return null;
  // Prompts are in thread order; loaded ones ascend, so the last loaded prompt at or above the
  // viewport is found from the end (queued/unloaded rows are skipped).
  for (let i = prompts.length - 1; i >= 0; i -= 1) {
    const index = indexByKey.get(prompts[i].key);
    if (index !== undefined && index <= messageIndex) return prompts[i].key;
  }
  return null;
}

/** Evenly sample prompts to at most `max` bars, always keeping both ends and the active/pending keys. */
export function sampleTimelinePrompts(
  prompts: readonly TimelinePrompt[],
  max: number,
  keepKeys: readonly (string | null | undefined)[] = [],
): TimelinePrompt[] {
  if (max <= 0 || prompts.length === 0) return [];
  if (max === 1) return [prompts[0]];
  if (prompts.length <= max) return [...prompts];
  const last = prompts.length - 1;
  const sampled = new Set<number>();
  for (let slot = 0; slot < max; slot += 1) sampled.add(Math.round((slot * last) / (max - 1)));
  const kept = new Set<number>([0, last]);
  for (const key of keepKeys) {
    if (key == null) continue;
    const index = prompts.findIndex((prompt) => prompt.key === key);
    if (index >= 0) kept.add(index);
  }
  for (const keep of kept) {
    if (sampled.has(keep)) continue;
    sampled.add(keep);
    let evict: number | null = null;
    let distance = Number.POSITIVE_INFINITY;
    for (const index of sampled) {
      if (kept.has(index)) continue;
      const gap = Math.abs(index - keep);
      if (gap < distance) {
        evict = index;
        distance = gap;
      }
    }
    if (evict !== null && sampled.size > max) sampled.delete(evict);
  }
  // Adding kept keys can exceed `max` only by the kept keys themselves (bounded by keepKeys).
  return Array.from(sampled).sort((a, b) => a - b).map((index) => prompts[index]);
}

export interface TimelineMatch {
  prompt: TimelinePrompt;
  /** Character offsets of the first match in `prompt.text`, or null when the query is empty. */
  match: { start: number; end: number } | null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Case-insensitive substring filter over the (<= 200 char) previews, in thread order. Each result
 * carries the first match's offsets in the original text for highlighting.
 */
export function filterTimelinePrompts(prompts: readonly TimelinePrompt[], rawQuery: string): TimelineMatch[] {
  const query = rawQuery.trim();
  if (!query) return prompts.map((prompt) => ({ prompt, match: null }));
  const pattern = new RegExp(escapeRegExp(query), "iu");
  const results: TimelineMatch[] = [];
  for (const prompt of prompts) {
    const found = pattern.exec(prompt.text);
    if (!found) continue;
    results.push({ prompt, match: { start: found.index, end: found.index + found[0].length } });
  }
  return results;
}

/** A date younger than this is clear without its year. */
const YEARLESS_MS = 330 * 24 * 60 * 60 * 1000;

/** Absolute label and full `title` for a prompt's time: the time today, day and time within the last months, else the date. */
export function formatPromptTime(
  at: number | null,
  now = Date.now(),
  locale?: string,
): { label: string; title: string } {
  if (at === null || !Number.isFinite(at)) return { label: "", title: "" };
  const date = new Date(at);
  const current = new Date(now);
  const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(date);
  const full = new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(date);
  const sameDay = date.getFullYear() === current.getFullYear() && date.getMonth() === current.getMonth() && date.getDate() === current.getDate();
  if (sameDay) return { label: time, title: full };
  const label = new Intl.DateTimeFormat(locale, now - at < YEARLESS_MS
    ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }
    : { year: "numeric", month: "short", day: "numeric" }).format(date);
  return { label, title: full };
}
