import type { SessionData } from "@/hooks/useAgentSession-stream";
import { splitTurns } from "./chat-transcript-plan";
import { parseCategoryAssignments, parseCategoryList, type SessionCategories } from "./session-categories";
import type { SubagentInfo } from "./subagent-types";
import { isRecord } from "./type-guards";
import type { AgentMessage, ManagedProject, SessionInfo } from "./types";

/**
 * This browser's copy of what the server answered last: the session list, the
 * workspaces and the newest tip view of recently opened transcripts, in
 * IndexedDB (unencrypted, this device only). It only paints a screen before the
 * server answers; a live answer replaces it wholesale. No running state is
 * stored except the subagent roster beside a transcript, which only keeps the
 * composer's cards in place until omp confirms it. A cached validator is never
 * sent, so omp stays the only authority.
 *
 * Every call is a no-op when IndexedDB or storage is unavailable.
 */

export const SESSION_CACHE_NAME = "ompweb-session-cache";
export const SESSION_CACHE_VERSION = 1;
/** localStorage; "false" turns every read and write off until cleared. */
export const SESSION_CACHE_ENABLED_KEY = "ompweb.sessionCache.enabled";
export const DEFAULT_CAPS = { maxSessions: 12, maxBytes: 32 * 1024 * 1024, maxEntryBytes: 4 * 1024 * 1024 };

/** One object store: the session list under `list`, the workspaces under `projects`, the per-session index under `index`, each transcript under `session:<key>`. */
const STORE = "entries";
const LIST_KEY = "list";
const PROJECTS_KEY = "projects";
const INDEX_KEY = "index";
const SESSION_PREFIX = "session:";

export interface CachedSessionList {
  sessions: SessionInfo[];
  pinnedSessionIds: string[];
  categories: SessionCategories;
  savedAt: number;
}

/** The tip view the chat hook holds after a successful read: the session document with its reconciled context. */
export interface CachedSessionContext {
  sessionId: string;
  hostId: string;
  data: SessionData;
  /** The roster as the composer's card showed it, without outputs and assignments. Unconfirmed: a child may have ended since. */
  subagents: SubagentInfo[];
  savedAt: number;
  /** Display-only trimmed tip (newest whole turns; inline images placeholders): never a sync base or input. */
  partial?: boolean;
}

export interface SessionCacheEntryMeta {
  key: string;
  lastOpenedAt: number;
  bytes: number;
}

type StoredSession = Omit<SessionCacheEntryMeta, "key"> & {
  id: string;
  key: string;
  sessionId: string;
  hostId: string;
  savedAt: number;
  json: string;
  subagents: SubagentInfo[];
  partial?: true;
};

type StoredIndex = { id: typeof INDEX_KEY; sessions: SessionCacheEntryMeta[] };

interface ContextWrite {
  sessionId: string;
  hostId?: string;
  data: SessionData;
  subagents?: SubagentInfo[];
}

/** Session ids repeat across hosts, so a transcript belongs to a host and a session. */
export function sessionCacheKey(hostId: string | undefined, sessionId: string): string {
  return `${hostId ?? "local"}:${sessionId}`;
}

export function sessionCacheEnabled(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(SESSION_CACHE_ENABLED_KEY) !== "false";
  } catch {
    return true;
  }
}

export function setSessionCacheEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SESSION_CACHE_ENABLED_KEY, String(enabled));
  } catch {
    // Storage refused: the default stays on for this page load.
  }
}

/**
 * The transcripts to drop so `entries` fits `caps`: any one over the per-entry
 * cap, then the least recently opened until both the count and the byte cap
 * hold. `entries` already contains the entry about to be written.
 */
export function planEviction(entries: SessionCacheEntryMeta[], caps = DEFAULT_CAPS): string[] {
  const ordered = [...entries].sort((a, b) => a.lastOpenedAt - b.lastOpenedAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const evicted = new Set(ordered.filter((entry) => entry.bytes > caps.maxEntryBytes).map((entry) => entry.key));
  let count = ordered.length - evicted.size;
  let bytes = ordered.reduce((sum, entry) => sum + (evicted.has(entry.key) ? 0 : entry.bytes), 0);
  for (const entry of ordered) {
    if (count <= caps.maxSessions && bytes <= caps.maxBytes) break;
    if (evicted.has(entry.key)) continue;
    evicted.add(entry.key);
    count -= 1;
    bytes -= entry.bytes;
  }
  return [...evicted];
}

// ---------------------------------------------------------------- IndexedDB adapter

function openDb(): Promise<IDBDatabase> {
  const { promise, resolve, reject } = Promise.withResolvers<IDBDatabase>();
  const factory = globalThis.indexedDB;
  if (!factory) {
    reject(new Error("IndexedDB is unavailable"));
    return promise;
  }
  try {
    const request = factory.open(SESSION_CACHE_NAME, SESSION_CACHE_VERSION);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "id" });
    request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
    request.onsuccess = () => resolve(request.result);
  } catch (error) {
    reject(error);
  }
  return promise;
}

/**
 * Runs `run` in one transaction on the store and resolves with its request's
 * result once the transaction committed. `run` only queues requests: nothing
 * is awaited inside the transaction, so it never outlives its microtask.
 */
async function transact<T = undefined>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await openDb();
  try {
    const { promise, resolve, reject } = Promise.withResolvers<T | undefined>();
    const transaction = db.transaction(STORE, mode);
    const request = run(transaction.objectStore(STORE));
    transaction.oncomplete = () => resolve(request ? request.result : undefined);
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    return await promise;
  } finally {
    db.close();
  }
}

const sessionRecordId = (key: string) => `${SESSION_PREFIX}${key}`;

function parseIndex(raw: unknown): SessionCacheEntryMeta[] {
  return isRecord(raw) && Array.isArray(raw.sessions) ? raw.sessions.filter((entry): entry is SessionCacheEntryMeta => isRecord(entry) && typeof entry.key === "string") : [];
}

/**
 * Reads the index and writes what `plan` makes of it in ONE readwrite
 * transaction, so two tabs cannot interleave and drop each other's entries
 * (and with them the caps). `plan` queues its own requests on the store and
 * returns the new index; null leaves the index as it is.
 */
async function mutateIndex(plan: (index: SessionCacheEntryMeta[], store: IDBObjectStore) => SessionCacheEntryMeta[] | null): Promise<void> {
  const db = await openDb();
  try {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const transaction = db.transaction(STORE, "readwrite");
    const store = transaction.objectStore(STORE);
    const read = store.get(INDEX_KEY);
    read.onsuccess = () => {
      try {
        const sessions = plan(parseIndex(read.result), store);
        if (sessions) store.put({ id: INDEX_KEY, sessions } satisfies StoredIndex);
      } catch (error) {
        reject(error);
        transaction.abort();
      }
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    await promise;
  } finally {
    db.close();
  }
}

/** A hung or blocked IndexedDB must not hold a screen: reads give up after this and the caller carries on without a cache. */
const READ_TIMEOUT_MS = 3_000;
/** Signing out must not wait on a cache that cannot be emptied. */
const CLEAR_TIMEOUT_MS = 1_500;

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  const { promise: expired, resolve } = Promise.withResolvers<T>();
  const timer = setTimeout(resolve, ms, fallback);
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

/** Writes run one after another: each reads the index the previous one left. */
let writeChain: Promise<unknown> = Promise.resolve();
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = writeChain.then(task, task);
  writeChain = run.catch(() => undefined);
  return run;
}

function parseCachedList(raw: unknown): CachedSessionList | null {
  if (!isRecord(raw) || !Array.isArray(raw.sessions) || typeof raw.savedAt !== "number") return null;
  const sessions = raw.sessions.filter((session): session is SessionInfo => isRecord(session) && typeof session.id === "string");
  const pinnedSessionIds = Array.isArray(raw.pinnedSessionIds)
    ? raw.pinnedSessionIds.filter((id): id is string => typeof id === "string")
    : [];
  const cached = isRecord(raw.categories) ? raw.categories : {};
  const list = parseCategoryList(cached.categories) ?? [];
  return { sessions, pinnedSessionIds, categories: { categories: list, sessions: parseCategoryAssignments(cached.sessions, list) }, savedAt: raw.savedAt };
}

/** The session list this browser last received from the server, or null without one. */
export async function getCachedList(): Promise<CachedSessionList | null> {
  if (!sessionCacheEnabled()) return null;
  try {
    return parseCachedList(await withTimeout(transact<unknown>("readonly", (store) => store.get(LIST_KEY)), READ_TIMEOUT_MS, undefined));
  } catch {
    return null;
  }
}

export async function putCachedList(value: { sessions: SessionInfo[]; pinnedSessionIds: string[]; categories: SessionCategories }): Promise<void> {
  if (!sessionCacheEnabled()) return;
  try {
    await serialized(() => transact("readwrite", (store) => {
      store.put({ id: LIST_KEY, sessions: value.sessions, pinnedSessionIds: value.pinnedSessionIds, categories: value.categories, savedAt: Date.now() });
    }));
  } catch {
    // Quota or a missing store: the next live load paints without a cache.
  }
}

/** The workspaces this browser last received from the server, or null without any. Stored apart from the session list: the two come from separate requests. */
export async function getCachedProjects(): Promise<ManagedProject[] | null> {
  if (!sessionCacheEnabled()) return null;
  try {
    const raw = await withTimeout(transact<unknown>("readonly", (store) => store.get(PROJECTS_KEY)), READ_TIMEOUT_MS, undefined);
    if (!isRecord(raw) || !Array.isArray(raw.projects)) return null;
    return raw.projects.filter((project): project is ManagedProject => isRecord(project) && typeof project.path === "string");
  } catch {
    return null;
  }
}

export async function putCachedProjects(projects: ManagedProject[]): Promise<void> {
  if (!sessionCacheEnabled()) return;
  try {
    await serialized(() => transact("readwrite", (store) => {
      store.put({ id: PROJECTS_KEY, projects });
    }));
  } catch {
    // Quota or a missing store: the next live load paints without a cache.
  }
}

function parseCachedContext(sessionId: string, hostId: string | undefined, raw: unknown): CachedSessionContext | null {
  if (!isRecord(raw) || typeof raw.json !== "string" || typeof raw.savedAt !== "number") return null;
  try {
    const data: unknown = JSON.parse(raw.json);
    const context = isRecord(data) && isRecord(data.context) ? data.context : null;
    if (!context || !Array.isArray(context.messages) || !Array.isArray(context.entryIds)) return null;
    return {
      sessionId, hostId: hostId ?? "local", data: data as unknown as SessionData, savedAt: raw.savedAt,
      subagents: Array.isArray(raw.subagents) ? raw.subagents.filter((entry): entry is SubagentInfo => isRecord(entry) && typeof entry.id === "string") : [],
      ...(raw.partial === true ? { partial: true } : {}),
    };
  } catch {
    return null;
  }
}

/** The tip view this browser last showed for the session, or null without one. */
export async function getCachedContext(sessionId: string, hostId?: string): Promise<CachedSessionContext | null> {
  if (!sessionCacheEnabled()) return null;
  try {
    const raw = await withTimeout(transact<unknown>("readonly", (store) => store.get(sessionRecordId(sessionCacheKey(hostId, sessionId)))), READ_TIMEOUT_MS, undefined);
    return parseCachedContext(sessionId, hostId, raw);
  } catch {
    return null;
  }
}

/**
 * Writes still waiting for the queue, by key. A newer view for the same
 * session replaces the waiting one, so a burst of commits serializes (and
 * stores) the last view once; a drop or clear voids it.
 */
const queuedContexts = new Map<string, { value: ContextWrite | null; done: Promise<void> }>();

/**
 * True once the strings in `value` alone pass `limit`. Each UTF-16 unit is at least one byte of JSON, so this is a
 * lower bound that stops early: a transcript far too large to store is never stringified on every history commit.
 */
function exceedsBytes(value: unknown, limit: number): boolean {
  let total = 0;
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === "string") {
      total += item.length;
    } else if (typeof item === "object" && item !== null && !seen.has(item)) {
      seen.add(item);
      for (const [key, child] of Object.entries(item)) {
        total += key.length;
        stack.push(child);
      }
    }
    if (total > limit) return true;
  }
  return false;
}

const utf8 = new TextEncoder();
const PLACEHOLDER_IMAGE_WIDTH = 240;
const PLACEHOLDER_IMAGE_HEIGHT = 160;

function readUint24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

/** Pixel dimensions from the first bytes of an inline image, so its placeholder keeps the displayed box. */
function imageDimensions(base64: string): { width: number; height: number } | null {
  if (typeof atob !== "function") return null;
  let bytes: Uint8Array;
  try {
    const head = base64.length > 131072 ? base64.slice(0, 131072) : base64;
    const binary = atob(head);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  } catch {
    return null;
  }
  const valid = (width: number, height: number) => width > 0 && height > 0 && width <= 65535 && height <= 65535
    ? { width, height } : null;
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    const width = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
    const height = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
    return valid(width, height);
  }
  if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return valid(bytes[6] | (bytes[7] << 8), bytes[8] | (bytes[9] << 8));
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) { i += 1; continue; }
      const marker = bytes[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      if (marker === 0xda || marker === 0xd9) break;
      const length = (bytes[i + 2] << 8) | bytes[i + 3];
      if (length < 2) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return valid((bytes[i + 7] << 8) | bytes[i + 8], (bytes[i + 5] << 8) | bytes[i + 6]);
      }
      i += 2 + length;
    }
    return null;
  }
  if (bytes.length >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    if (bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38 && bytes[15] === 0x58) {
      return valid(readUint24LE(bytes, 24) + 1, readUint24LE(bytes, 27) + 1);
    }
    if (bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38 && bytes[15] === 0x20) {
      return valid((bytes[26] | (bytes[27] << 8)) & 0x3fff, (bytes[28] | (bytes[29] << 8)) & 0x3fff);
    }
  }
  return null;
}

/** A data-URL placeholder with the original image's aspect ratio, small enough to keep in the cache. */
function imagePlaceholderUrl(base64: string): string {
  const size = imageDimensions(base64) ?? { width: PLACEHOLDER_IMAGE_WIDTH, height: PLACEHOLDER_IMAGE_HEIGHT };
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size.width}" height="${size.height}" viewBox="0 0 ${size.width} ${size.height}"><rect width="100%" height="100%" fill="#888" fill-opacity="0.16"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** Inline base64 image blocks become a size-matched placeholder; URL and blob references stay. */
function sanitizeImageBlock(block: unknown): unknown {
  if (!isRecord(block) || block.type !== "image") return block;
  if (typeof block.url === "string" && block.url) return block;
  const source = isRecord(block.source) ? block.source : null;
  let data: string | null = null;
  if (typeof block.data === "string" && !block.data.startsWith("blob:")) data = block.data;
  else if (source && source.type === "base64" && typeof source.data === "string" && !source.data.startsWith("blob:")) data = source.data;
  if (!data) return block;
  return { type: "image", mimeType: "image/svg+xml", source: { type: "url", url: imagePlaceholderUrl(data) } };
}

function sanitizeMessage(message: AgentMessage): AgentMessage {
  if (!("content" in message) || !Array.isArray(message.content)) return message;
  const content: unknown[] = message.content;
  if (!content.some((block) => isRecord(block) && block.type === "image")) return message;
  return { ...message, content: content.map(sanitizeImageBlock) } as AgentMessage;
}

/**
 * The newest whole turns that fit `maxBytes`, as a display-only tip view: inline images are
 * placeholders, correctness-only records and the full tree are dropped. Null when not even
 * the newest turn fits.
 */
function trimTipView(data: SessionData, maxBytes: number): SessionData | null {
  const messages = data.context?.messages;
  const entryIds = data.context?.entryIds;
  if (!Array.isArray(messages) || !Array.isArray(entryIds) || messages.length === 0) return null;
  const turns = splitTurns(messages);
  if (turns.length === 0) return null;
  const contextBase = { ...data.context, messages: [], entryIds: [] };
  delete contextBase.persistedClientMessageIds;
  delete contextBase.resolvedClientMessageIds;
  const baseData = { ...data, tree: [], context: contextBase };
  let totalBytes = utf8.encode(JSON.stringify(baseData)).length;
  if (totalBytes > maxBytes) return null;
  const keptMessages: AgentMessage[] = [];
  const keptIds: string[] = [];
  for (let turnIndex = turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const turn = turns[turnIndex];
    const turnMessages: AgentMessage[] = [];
    const turnIds: string[] = [];
    let fits = true;
    for (let index = turn.start; index < turn.end; index += 1) {
      const message = sanitizeMessage(messages[index]);
      if (exceedsBytes(message, Math.max(0, maxBytes - totalBytes))) { fits = false; break; }
      const messageBytes = utf8.encode(JSON.stringify(message)).length;
      const idBytes = utf8.encode(JSON.stringify(entryIds[index] ?? "")).length;
      const messageOverhead = keptMessages.length === 0 && turnMessages.length === 0 ? 0 : 1;
      const idOverhead = keptIds.length === 0 && turnIds.length === 0 ? 0 : 1;
      if (totalBytes + messageOverhead + messageBytes + idOverhead + idBytes > maxBytes) { fits = false; break; }
      totalBytes += messageOverhead + messageBytes + idOverhead + idBytes;
      turnMessages.push(message);
      turnIds.push(entryIds[index] ?? "");
    }
    if (!fits) {
      if (keptMessages.length === 0) return null;
      break;
    }
    keptMessages.unshift(...turnMessages);
    keptIds.unshift(...turnIds);
  }
  if (keptMessages.length === 0) return null;
  return { ...baseData, context: { ...contextBase, messages: keptMessages, entryIds: keptIds } };
}

const ROSTER_TEXT_LENGTH = 200;

/** What the work row and the panel draw of a subagent; the server's answer brings the rest. */
function rosterForCache(subagents: SubagentInfo[]): SubagentInfo[] {
  const short = (text: string | undefined) => text?.slice(0, ROSTER_TEXT_LENGTH);
  return subagents.map(({ id, agent, agentSource, description, status, task, parentToolCallId, index, detached, source, batchSeq, progress }) => ({
    id, agent, agentSource, description: short(description), status, task: short(task), parentToolCallId, index, detached, source, batchSeq,
    ...(progress ? {
      progress: {
        currentTool: progress.currentTool, lastIntent: short(progress.lastIntent), tokens: progress.tokens, cost: progress.cost,
        contextTokens: progress.contextTokens, contextWindow: progress.contextWindow, resolvedModel: progress.resolvedModel, durationMs: progress.durationMs,
      },
    } : {}),
  }));
}

async function storeContext(value: ContextWrite): Promise<void> {
  const subagents = rosterForCache(value.subagents ?? []);
  const rosterBytes = subagents.length > 0 ? new Blob([JSON.stringify(subagents)]).size : 0;
  const maxBytes = DEFAULT_CAPS.maxEntryBytes - rosterBytes;
  let json = "";
  let bytes = maxBytes + 1;
  let partial = false;
  // Anything over the per-entry cap is certainly over it in bytes; skip the exact count.
  if (!exceedsBytes(value.data, maxBytes)) {
    const candidate = JSON.stringify(value.data);
    const candidateBytes = new Blob([candidate]).size;
    if (candidateBytes <= maxBytes) {
      json = candidate;
      bytes = candidateBytes;
    }
  }
  if (json === "") {
    const trimmed = trimTipView(value.data, maxBytes);
    if (trimmed) {
      const candidate = JSON.stringify(trimmed);
      const candidateBytes = new Blob([candidate]).size;
      if (candidateBytes <= maxBytes) {
        json = candidate;
        bytes = candidateBytes;
        partial = true;
      }
    }
  }
  bytes += rosterBytes;
  const key = sessionCacheKey(value.hostId, value.sessionId);
  const now = Date.now();
  await mutateIndex((current, store) => {
    const others = current.filter((entry) => entry.key !== key);
    const self: SessionCacheEntryMeta = { key, lastOpenedAt: now, bytes };
    const evicted = new Set(planEviction([...others, self]));
    store.delete(sessionRecordId(key));
    if (!evicted.has(key) && json !== "") {
      const record: StoredSession = {
        id: sessionRecordId(key), key, sessionId: value.sessionId, hostId: value.hostId ?? "local",
        lastOpenedAt: now, bytes, savedAt: now, ...(partial ? { partial: true as const } : {}), json, subagents,
      };
      store.put(record);
    }
    for (const entry of others) {
      if (evicted.has(entry.key)) store.delete(sessionRecordId(entry.key));
    }
    return [...others, self].filter((entry) => !evicted.has(entry.key));
  });
}

/** Stores the view, evicting the least recently opened transcripts to stay within the caps; one over the per-entry cap is not stored. */
export function putCachedContext(value: ContextWrite): Promise<void> {
  if (!sessionCacheEnabled()) return Promise.resolve();
  const key = sessionCacheKey(value.hostId, value.sessionId);
  const queued = queuedContexts.get(key);
  if (queued) {
    queued.value = value;
    return queued.done;
  }
  const entry: { value: ContextWrite | null; done: Promise<void> } = { value, done: Promise.resolve() };
  entry.done = serialized(async () => {
    if (queuedContexts.get(key) === entry) queuedContexts.delete(key);
    if (!entry.value || !sessionCacheEnabled()) return;
    try {
      await storeContext(entry.value);
    } catch {
      // Quota or an unserializable view: the live load shows it.
    }
  });
  queuedContexts.set(key, entry);
  return entry.done;
}

/** Delay before a view handed to `scheduleCachedContext` is written; bursts of history commits inside it store one view. */
export const CONTEXT_WRITE_DELAY_MS = 1_000;
const scheduledContexts = new Map<string, ContextWrite>();
let scheduleTimer: ReturnType<typeof setTimeout> | undefined;
let listeningForPageHide = false;

/** Writes every scheduled view now. */
export function flushScheduledContexts(): Promise<void> {
  clearTimeout(scheduleTimer);
  scheduleTimer = undefined;
  const writes = [...scheduledContexts.values()];
  scheduledContexts.clear();
  return Promise.all(writes.map((value) => putCachedContext(value))).then(() => undefined);
}

function listenForPageHide(): void {
  if (listeningForPageHide || typeof window === "undefined") return;
  listeningForPageHide = true;
  // The page may not come back: whatever is waiting goes now.
  window.addEventListener("pagehide", () => void flushScheduledContexts());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void flushScheduledContexts();
  });
}

/**
 * `putCachedContext` for the hot path (every history commit while a run
 * streams): the latest view per session is stored once the burst has been
 * quiet for a second, in an idle callback, so measuring and serializing the
 * whole transcript never competes with rendering. A hidden or closing page
 * flushes at once.
 */
export function scheduleCachedContext(value: ContextWrite): void {
  if (!sessionCacheEnabled()) return;
  listenForPageHide();
  scheduledContexts.set(sessionCacheKey(value.hostId, value.sessionId), value);
  clearTimeout(scheduleTimer);
  scheduleTimer = setTimeout(() => {
    scheduleTimer = undefined;
    if (typeof requestIdleCallback === "function") requestIdleCallback(() => void flushScheduledContexts(), { timeout: 2_000 });
    else void flushScheduledContexts();
  }, CONTEXT_WRITE_DELAY_MS);
}

function voidQueuedContexts(key?: string): void {
  for (const [queuedKey, queued] of queuedContexts) {
    if (key !== undefined && queuedKey !== key) continue;
    queued.value = null;
    queuedContexts.delete(queuedKey);
  }
  if (key === undefined) scheduledContexts.clear();
  else scheduledContexts.delete(key);
  if (scheduledContexts.size === 0) {
    clearTimeout(scheduleTimer);
    scheduleTimer = undefined;
  }
}

/** Forgets the session's cached view (it is gone, or the server no longer knows it). */
export async function dropCachedContext(sessionId: string, hostId?: string): Promise<void> {
  const key = sessionCacheKey(hostId, sessionId);
  voidQueuedContexts(key);
  try {
    await serialized(() => mutateIndex((current, store) => {
      store.delete(sessionRecordId(key));
      return current.filter((entry) => entry.key !== key);
    }));
  } catch {
    // Nothing to drop without a store.
  }
}

/** Empties the cache; resolves to the number of cached transcripts it held. */
export async function clearSessionCache(): Promise<number> {
  voidQueuedContexts();
  try {
    let count = 0;
    await serialized(() => mutateIndex((current, store) => {
      count = current.length;
      store.clear();
      return null;
    }));
    return count;
  } catch {
    return 0;
  }
}

/** True when `res` is the proxy's answer to an API call without a valid sign-in. */
export function isPasswordRequired(res: Response): Promise<boolean> {
  if (res.status !== 401) return Promise.resolve(false);
  // A clone, so a caller that goes on to read the body still can.
  try {
    return res.clone().json()
      .then((body: unknown) => isRecord(body) && body.code === "password_required")
      .catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

/** Where a signed-out browser goes: the login page, carrying the open session so sign-in comes back to it. */
export function loginUrl(location: Pick<Location, "pathname" | "search"> = window.location): string {
  // The login page only follows a `next` that points back into the app root.
  return location.pathname === "/" && location.search ? `/login?${new URLSearchParams({ next: `/${location.search}` })}` : "/login";
}

/**
 * A `password_required` 401 on the session list or a transcript read means this
 * device is signed out: its cached copy goes before the login page loads (but
 * the page loads even when the cache cannot be emptied).
 * Resolves to false for any other response.
 */
export async function handlePasswordRequired(res: Response, navigate: (url: string) => void = (url) => window.location.assign(url)): Promise<boolean> {
  if (!(await isPasswordRequired(res))) return false;
  try {
    await withTimeout(clearSessionCache(), CLEAR_TIMEOUT_MS, 0);
  } finally {
    navigate(loginUrl());
  }
  return true;
}
